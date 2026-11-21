/**
 * 终端清屏辅助工具：清理历史滚动缓冲的同时保留光标所在的完整逻辑行（含折行前缀与 SGR 样式）。
 * 解决 xterm.js 原生 clear() 仅保留光标所在物理行、导致折行提示符前缀被抹掉的问题。
 *
 * @author ding.shichen
 */
import type { IBuffer, IBufferCell, IBufferLine, Terminal } from "@xterm/xterm";

function buildSgrParams(cell: IBufferCell): string {
  const params = ["0"];
  if (cell.isBold()) params.push("1");
  if (cell.isDim()) params.push("2");
  if (cell.isItalic()) params.push("3");
  if (cell.isUnderline()) params.push("4");
  if (cell.isBlink()) params.push("5");
  if (cell.isInverse()) params.push("7");
  if (cell.isInvisible()) params.push("8");
  if (cell.isStrikethrough()) params.push("9");
  if (cell.isOverline()) params.push("53");

  if (cell.isFgPalette()) {
    const fg = cell.getFgColor();
    if (fg < 8) params.push(String(30 + fg));
    else if (fg < 16) params.push(String(90 + fg - 8));
    else params.push(`38;5;${fg}`);
  } else if (cell.isFgRGB()) {
    const fg = cell.getFgColor();
    params.push(`38;2;${(fg >> 16) & 0xff};${(fg >> 8) & 0xff};${fg & 0xff}`);
  }

  if (cell.isBgPalette()) {
    const bg = cell.getBgColor();
    if (bg < 8) params.push(String(40 + bg));
    else if (bg < 16) params.push(String(100 + bg - 8));
    else params.push(`48;5;${bg}`);
  } else if (cell.isBgRGB()) {
    const bg = cell.getBgColor();
    params.push(`48;2;${(bg >> 16) & 0xff};${(bg >> 8) & 0xff};${bg & 0xff}`);
  }

  return params.join(";");
}

function getRowContentEnd(line: IBufferLine, cols: number, reusableCell: IBufferCell): number {
  const limit = Math.min(line.length, cols);
  let end = 0;
  for (let x = 0; x < limit; x += 1) {
    const cell = line.getCell(x, reusableCell);
    if (cell && (cell.getCode() !== 0 || cell.getChars() !== "")) {
      end = Math.min(limit, x + (cell.getWidth() === 2 ? 2 : 1));
    }
  }
  return end;
}

function hasTrailingContent(
  buffer: IBuffer,
  endY: number,
  cols: number,
  reusableCell: IBufferCell
): boolean {
  for (let y = endY + 1; y < buffer.length; y += 1) {
    const line = buffer.getLine(y);
    if (line && getRowContentEnd(line, cols, reusableCell) > 0) {
      return true;
    }
  }
  return false;
}

function serializeLogicalLine(
  buffer: IBuffer,
  startY: number,
  endY: number,
  cursorAbsY: number,
  cursorX: number,
  cols: number,
  reusableCell: IBufferCell
): string {
  const endLine = buffer.getLine(endY);
  const lastEndCol = endLine ? getRowContentEnd(endLine, cols, reusableCell) : 0;
  const cursorAtNaturalEnd = cursorAbsY === endY && cursorX >= lastEndCol;

  let out = "\x1b[0m\x1b[H\x1b[0J";
  let currentSgr = "0";
  let cursorSaved = false;

  const resetSgr = () => {
    if (currentSgr !== "0") {
      out += "\x1b[0m";
      currentSgr = "0";
    }
  };

  for (let y = startY; y <= endY; y += 1) {
    const line = buffer.getLine(y);
    if (!line) continue;
    const rowEnd = y === endY ? lastEndCol : getRowContentEnd(line, cols, reusableCell);

    if (y === endY && y > startY && rowEnd === 0 && cursorAbsY === y && cursorX === 0) {
      resetSgr();
      out += " \b\x1b[1X";
      continue;
    }

    for (let x = 0; x < rowEnd; x += 1) {
      const cell = line.getCell(x, reusableCell);
      if (!cell) continue;
      const width = cell.getWidth();
      if (width === 0) continue;

      // 处于续行首列时需先输出首字符触发物理折行，再回到首列保存真实光标坐标。
      const isWrappedLineStart = x === 0 && y > startY;
      if (!cursorAtNaturalEnd && !cursorSaved && y === cursorAbsY && x >= cursorX && !isWrappedLineStart) {
        resetSgr();
        out += "\x1b7";
        cursorSaved = true;
      }

      const nextSgr = cell.isAttributeDefault() ? "0" : buildSgrParams(cell);
      if (nextSgr !== currentSgr) {
        out += `\x1b[${nextSgr}m`;
        currentSgr = nextSgr;
      }
      const chars = cell.getChars();
      out += chars === "" ? " " : chars;

      if (!cursorAtNaturalEnd && !cursorSaved && y === cursorAbsY && isWrappedLineStart && cursorX === 0) {
        resetSgr();
        out += `\x1b[1G\x1b7\x1b[${width}C`;
        cursorSaved = true;
      }
    }

    if (!cursorAtNaturalEnd && !cursorSaved && y === cursorAbsY && cursorX >= rowEnd) {
      resetSgr();
      if (cursorX > rowEnd) {
        out += `\x1b[${cursorX - rowEnd}C`;
      }
      out += "\x1b7";
      cursorSaved = true;
    }
  }

  resetSgr();
  if (cursorAtNaturalEnd && cursorX > lastEndCol) {
    out += `\x1b[${cursorX - lastEndCol}C`;
  } else if (!cursorAtNaturalEnd && cursorSaved) {
    out += "\x1b8\x1b[0m";
  }

  return out;
}

/**
 * 清理终端历史缓冲并保留当前光标所在完整逻辑行（包括所有前置折行及样式）。
 */
export async function clearTerminal(term: Terminal | null | undefined): Promise<void> {
  if (!term) return;
  const activeBuffer = term.buffer?.active;
  if (!activeBuffer || activeBuffer.type !== "normal") {
    term.clear();
    return;
  }

  const cursorAbsY = activeBuffer.baseY + activeBuffer.cursorY;
  const cursorX = activeBuffer.cursorX;

  let startY = cursorAbsY;
  while (startY > 0 && activeBuffer.getLine(startY)?.isWrapped) {
    startY -= 1;
  }

  let endY = cursorAbsY;
  while (endY + 1 < activeBuffer.length && activeBuffer.getLine(endY + 1)?.isWrapped) {
    endY += 1;
  }

  const reusableCell = activeBuffer.getNullCell();
  const trailing = hasTrailingContent(activeBuffer, endY, term.cols, reusableCell);

  if (startY === cursorAbsY && endY === cursorAbsY) {
    if (cursorAbsY > 0) {
      term.clear();
      return;
    }
    if (!trailing) {
      term.scrollToBottom();
      return;
    }
  }

  if (startY === 0 && !trailing) {
    term.scrollToBottom();
    return;
  }

  const restorePayload = serializeLogicalLine(
    activeBuffer,
    startY,
    endY,
    cursorAbsY,
    cursorX,
    term.cols,
    reusableCell
  );

  term.clear();
  await new Promise<void>((resolve) => {
    term.write(restorePayload, resolve);
  });
}
