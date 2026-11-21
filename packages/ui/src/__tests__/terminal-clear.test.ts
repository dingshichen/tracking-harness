/**
 * 终端清屏回归测试：使用真实 @xterm/xterm 验证折行提示符、历史滚动清理、
 * ANSI 样式、CJK 宽字符折行、窗口变宽及光标定位的完整性。
 *
 * @author ding.shichen
 */
import { describe, expect, it } from "vitest";
import { Terminal } from "@xterm/xterm";
import { clearTerminal } from "../components/TerminalPane.js";

function writeAsync(term: Terminal, data: string): Promise<void> {
  return new Promise((resolve) => {
    term.write(data, resolve);
  });
}

function readLogicalLines(term: Terminal): string[] {
  const buffer = term.buffer.active;
  const lines: string[] = [];
  let current = "";
  for (let y = 0; y < buffer.length; y += 1) {
    const line = buffer.getLine(y);
    if (!line) continue;
    const text = line.translateToString(true);
    if (line.isWrapped) {
      current += text;
    } else {
      if (current) lines.push(current);
      current = text;
    }
  }
  if (current) lines.push(current);
  return lines;
}

describe("TerminalPane clearTerminal", () => {
  it("首屏折行提示符清屏后保留完整 PS 前缀与工作目录", async () => {
    const prompt = "PS C:\\Users\\forev\\AppData\\Local\\Temp\\th-autopilot-e2e-WCM02B\\workspace> ";
    const term = new Terminal({ cols: 45, rows: 8 });

    await writeAsync(term, prompt);
    expect(term.buffer.active.cursorY).toBe(1);
    expect(term.buffer.active.getLine(1)?.isWrapped).toBe(true);

    await clearTerminal(term);

    const readable = readLogicalLines(term);
    expect(readable).toEqual([prompt]);
    expect(term.buffer.active.baseY).toBe(0);
    expect(term.buffer.active.cursorY).toBe(1);
    expect(term.buffer.active.cursorX).toBe(prompt.length - 45);
  });

  it("存在历史输出与滚动缓冲时，清屏擦除历史但保留完整折行提示符与光标位置", async () => {
    const prompt = "PS C:\\Users\\forev\\AppData\\Local\\Temp\\th-autopilot-e2e-WCM02B\\workspace> ";
    const term = new Terminal({ cols: 45, rows: 6 });

    await writeAsync(
      term,
      [
        "PS C:\\> git status --short --branch --untracked-files=all",
        "M packages/ui/src/components/TerminalPane.tsx",
        "line 3",
        "line 4",
        "line 5",
        "line 6",
        "line 7",
        "line 8",
        prompt
      ].join("\r\n")
    );
    expect(term.buffer.active.baseY).toBeGreaterThan(0);

    await clearTerminal(term);

    const buffer = term.buffer.active;
    expect(buffer.baseY).toBe(0);
    expect(buffer.viewportY).toBe(0);
    expect(readLogicalLines(term)).toEqual([prompt]);
    expect(buffer.getLine(0)?.isWrapped).toBe(false);
    expect(buffer.getLine(1)?.isWrapped).toBe(true);
    expect(buffer.cursorY).toBe(1);
    expect(buffer.cursorX).toBe(prompt.length - 45);
  });

  it("保留跨 3 行折行提示符与输入，并精准还原中间列的光标坐标", async () => {
    const term = new Terminal({ cols: 25, rows: 8 });
    // 写入历史输出与超过 2 行列宽的提示符，随后将光标上移回第 1 折行第 6 列（1-based）
    const fullLine = "PS C:\\Users\\forev\\AppData\\Local\\Temp\\workspace> echo ok";
    await writeAsync(term, `history command\r\n${fullLine}\x1b[2A\x1b[6G`);

    expect(term.buffer.active.cursorY).toBe(1);
    expect(term.buffer.active.cursorX).toBe(5);

    await clearTerminal(term);

    expect(readLogicalLines(term)).toEqual([fullLine]);
    expect(term.buffer.active.cursorY).toBe(0);
    expect(term.buffer.active.cursorX).toBe(5);
  });

  it("保留折行提示符的 ANSI 颜色与加粗属性", async () => {
    const term = new Terminal({ cols: 30, rows: 6 });
    await writeAsync(
      term,
      "old output\r\n\x1b[1;32muser@host\x1b[0m:\x1b[34m/very/long/workspace/path\x1b[0m$ "
    );

    await clearTerminal(term);

    const buffer = term.buffer.active;
    expect(readLogicalLines(term)).toEqual(["user@host:/very/long/workspace/path$ "]);
    const cell0 = buffer.getLine(0)?.getCell(0);
    expect(cell0?.isBold()).toBeTruthy();
    expect(cell0?.isFgPalette()).toBe(true);
    expect(cell0?.getFgColor()).toBe(2);

    const pathCell = buffer.getLine(0)?.getCell(10);
    expect(pathCell?.isFgPalette()).toBe(true);
    expect(pathCell?.getFgColor()).toBe(4);
  });

  it("处理 CJK 宽字符触发的折行边界且不切断字符", async () => {
    const prompt = "PS D:\\项目名称很长\\工作区> ";
    const term = new Terminal({ cols: 15, rows: 6 });
    await writeAsync(term, `old\r\n${prompt}`);

    await clearTerminal(term);

    expect(readLogicalLines(term)).toEqual([prompt]);
    expect(term.buffer.active.getLine(0)?.translateToString(true)).toBe("PS D:\\项目名称");
    expect(term.buffer.active.getLine(1)?.translateToString(true)).toBe("很长\\工作区> ");
  });

  it("窄屏折行后拖宽终端再清屏时无多余空格缝隙", async () => {
    const prompt = "PS C:\\Users\\forev\\AppData\\Local\\Temp\\th-autopilot-e2e-WCM02B\\workspace> ";
    const term = new Terminal({ cols: 45, rows: 6 });
    await writeAsync(term, `old\r\n${prompt}`);
    term.resize(90, 6);

    await clearTerminal(term);

    expect(readLogicalLines(term)).toEqual([prompt]);
    expect(term.buffer.active.cursorY).toBe(0);
    expect(term.buffer.active.cursorX).toBe(prompt.length);
  });

  it("历史命令折行而当前提示符未折行时，完整清理历史不留半行", async () => {
    const term = new Terminal({ cols: 30, rows: 6 });
    await writeAsync(
      term,
      "very long history command output that wraps across lines\r\nPS D:\\repo> "
    );

    await clearTerminal(term);

    expect(readLogicalLines(term)).toEqual(["PS D:\\repo> "]);
    expect(term.buffer.active.cursorY).toBe(0);
    expect(term.buffer.active.cursorX).toBe(12);
  });
});
