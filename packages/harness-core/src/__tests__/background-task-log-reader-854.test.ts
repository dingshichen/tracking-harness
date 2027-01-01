/**
 * 回归测试（#854）：
 * 验证后台任务磁盘日志的尾读、空增量读、追加增量读、中段分页以及进程重启后的读取
 * 均避免将整份文件通过 `fs.readFile` 读入内存或重复扫描全文件，并保持 UTF-16 字符游标与 UTF-8 解码完全一致。
 *
 * @author ding.shichen
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { IHarnessDriver, IShellDriver } from "@tracking-harness/protocol";
import { SessionBackgroundTaskManager } from "../engine/background-task-manager.js";
import { BackgroundTaskDiskLogReader } from "../engine/background-task-log-reader.js";
import { createInMemoryDriver } from "./helpers/harness-core-helpers.js";

const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "th-bg-reader-854-"));
  tempDirs.push(dir);
  return dir;
}

function createStubShellDriver(
  dataDir: string,
  executeImpl: IShellDriver["execute"]
): IHarnessDriver {
  const base = createInMemoryDriver();
  return {
    ...base,
    shell: {
      id: "stub-shell-854",
      execute: executeImpl
    },
    env: {
      ...base.env,
      getDataDir: () => dataDir
    }
  };
}

/** 拦截 fs.open 返回句柄的 read 调用，精确统计实际从磁盘读取的总字节数。 */
function instrumentDiskBytesRead() {
  let bytesReadTotal = 0;
  let openCalls = 0;
  const origOpen = fs.open.bind(fs);
  const openSpy = vi.spyOn(fs, "open").mockImplementation(async (...args) => {
    openCalls += 1;
    const fh = await origOpen(...args);
    const origRead = fh.read.bind(fh);
    fh.read = (async (...readArgs: Parameters<typeof fh.read>) => {
      const res = await origRead(...readArgs);
      bytesReadTotal += res.bytesRead;
      return res;
    }) as typeof fh.read;
    return fh;
  });
  const readFileSpy = vi.spyOn(fs, "readFile");
  return {
    getBytesRead: () => bytesReadTotal,
    getOpenCalls: () => openCalls,
    reset: () => {
      bytesReadTotal = 0;
      openCalls = 0;
    },
    readFileSpy,
    openSpy
  };
}

describe("Issue #854: 后台任务磁盘日志按需窗口与增量读取", () => {
  it("实时运行的大日志（4 MiB）执行尾读、空增量读、追加增量读与中段分页时不整份读盘", async () => {
    const dataDir = await makeTempDir();
    const sessionId = "sess_live_854";

    const hooks: {
      emitOutput: ((stream: "stdout" | "stderr", chunk: string) => void) | null;
      finishShell: (() => void) | null;
    } = {
      emitOutput: null,
      finishShell: null
    };

    const driver = createStubShellDriver(dataDir, async (_cmd, opts = {}) => {
      hooks.emitOutput = (stream, chunk) => opts.onOutput?.(stream, chunk);
      await new Promise<void>((resolve) => {
        hooks.finishShell = resolve;
        opts.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      return { output: "", exitCode: 0, truncated: false };
    });

    const manager = new SessionBackgroundTaskManager({
      driver,
      emitEvent: async () => {}
    });

    const started = await manager.executeOrStartShellTask({
      sessionId,
      command: "stream-large-log",
      cwd: "/",
      runInBackground: true
    });
    expect(started.mode).toBe("background");
    const taskId = started.mode === "background" ? started.task.taskId : "";

    while (!hooks.emitOutput) {
      await new Promise((r) => setTimeout(r, 10));
    }

    try {
      // 写入 4 MiB 混合内容（ASCII + 明确尾部标记）
      const block = "L".repeat(64 * 1024);
      for (let i = 0; i < 63; i += 1) {
        hooks.emitOutput!("stdout", block);
      }
      const tailMarker = `TAIL-END-${"Z".repeat(4083)}END\n`;
      hooks.emitOutput!("stdout", "M".repeat(64 * 1024 - tailMarker.length) + tailMarker);

      // 等待首次磁盘写入队列落盘后开始计量磁盘读取量
      const totalExpected = 64 * 64 * 1024;
      const meter = instrumentDiskBytesRead();

      // 1. 常规尾读 4,096 字符：仅读取末尾窗口，绝不重读 4 MiB
      const tailPage = await manager.readOutput(sessionId, taskId, { tailChars: 4096 });
      expect(tailPage.totalChars).toBe(totalExpected);
      expect(tailPage.startOffset).toBe(totalExpected - 4096);
      expect(tailPage.endOffset).toBe(totalExpected);
      expect(tailPage.content).toBe(tailMarker.slice(-4096));
      expect(tailPage.hasMore).toBe(false);
      expect(meter.readFileSpy).not.toHaveBeenCalled();
      expect(meter.getBytesRead()).toBeLessThan(32 * 1024);

      // 2. 空增量读（无新增输出）：0 字节磁盘读取，甚至无需打开文件
      meter.reset();
      const emptyDelta = await manager.readOutput(sessionId, taskId, {
        offsetChars: tailPage.endOffset
      });
      expect(emptyDelta.content).toBe("");
      expect(emptyDelta.totalChars).toBe(totalExpected);
      expect(emptyDelta.startOffset).toBe(totalExpected);
      expect(emptyDelta.endOffset).toBe(totalExpected);
      expect(emptyDelta.hasMore).toBe(false);
      expect(meter.getOpenCalls()).toBe(0);
      expect(meter.getBytesRead()).toBe(0);

      // 3. 追加 512 字符后增量读：仅读极小尾部与新增字节
      const appended = `增量中文🚀-${"A".repeat(500)}\n`;
      hooks.emitOutput!("stdout", appended);
      meter.reset();
      const deltaPage = await manager.readOutput(sessionId, taskId, {
        offsetChars: tailPage.endOffset
      });
      expect(deltaPage.content).toBe(appended);
      expect(deltaPage.startOffset).toBe(totalExpected);
      expect(deltaPage.endOffset).toBe(totalExpected + appended.length);
      expect(deltaPage.totalChars).toBe(totalExpected + appended.length);
      expect(meter.readFileSpy).not.toHaveBeenCalled();
      expect(meter.getBytesRead()).toBeLessThan(8 * 1024);

      // 4. 中段随机偏移读取：借助 64 KiB 稀疏检查点，无需从字节 0 扫描
      meter.reset();
      const midOffset = 2 * 1024 * 1024 + 123;
      const midPage = await manager.readOutput(sessionId, taskId, {
        offsetChars: midOffset,
        limitChars: 1024
      });
      expect(midPage.content).toBe("L".repeat(1024));
      expect(midPage.startOffset).toBe(midOffset);
      expect(midPage.endOffset).toBe(midOffset + 1024);
      expect(midPage.hasMore).toBe(true);
      expect(meter.getBytesRead()).toBeLessThan(200 * 1024);
    } finally {
      hooks.finishShell?.();
      await manager.disposeAll();
      await driver.close();
    }
  });

  it("重启后读取冷落盘大日志（4 MiB）不调用 readFile，空增量读 0 字节且外部追加仅读增量字节", async () => {
    const dataDir = await makeTempDir();
    const sessionId = "sess_cold_854";
    const taskId = "bgt_cold_4m";
    const logPath = path.join(dataDir, "background-tasks", sessionId, `${taskId}.log`);
    await fs.mkdir(path.dirname(logPath), { recursive: true });

    const sizeBytes = 4 * 1024 * 1024;
    const suffix = "COLD-TAIL-MARKER-854\n";
    const fullText = "A".repeat(sizeBytes - suffix.length) + suffix;
    await fs.writeFile(logPath, fullText, "utf8");

    const driver = createStubShellDriver(dataDir, async () => ({
      output: "",
      exitCode: 0,
      truncated: false
    }));
    await driver.persistence.events.append(sessionId, `bg_${taskId}`, {
      type: "background_task.completed",
      stoppedByUser: false,
      task: {
        taskId,
        sessionId,
        kind: "shell",
        label: "cold-log",
        status: "completed",
        startedAt: "2026-12-30T00:00:00.000Z",
        endedAt: "2026-12-30T00:01:00.000Z",
        totalOutputChars: fullText.length,
        logAvailable: true
      }
    });

    const manager = new SessionBackgroundTaskManager({
      driver,
      emitEvent: async () => {}
    });

    try {
      const meter = instrumentDiskBytesRead();

      // 1. 首次尾读冷文件：流式建索引并在单趟内拿到尾部，绝不调用 fs.readFile
      const tail1 = await manager.readOutput(sessionId, taskId, { tailChars: 4096 });
      expect(tail1.content).toBe(fullText.slice(-4096));
      expect(tail1.totalChars).toBe(fullText.length);
      expect(tail1.startOffset).toBe(fullText.length - 4096);
      expect(tail1.endOffset).toBe(fullText.length);
      expect(tail1.status).toBe("completed");
      expect(meter.readFileSpy).not.toHaveBeenCalled();
      // 单趟流式读取而非重复读多次
      expect(meter.getBytesRead()).toBe(sizeBytes);

      // 2. 空增量读：0 字节读取
      meter.reset();
      const emptyInc = await manager.readOutput(sessionId, taskId, {
        offsetChars: tail1.endOffset
      });
      expect(emptyInc.content).toBe("");
      expect(emptyInc.endOffset).toBe(fullText.length);
      expect(meter.getOpenCalls()).toBe(0);
      expect(meter.getBytesRead()).toBe(0);

      // 3. 再次尾读：仅读末尾 ~12 KiB
      meter.reset();
      const tail2 = await manager.readOutput(sessionId, taskId, { tailChars: 4096 });
      expect(tail2.content).toBe(fullText.slice(-4096));
      expect(meter.getBytesRead()).toBeLessThan(20 * 1024);

      // 4. 文件外部追加 256 字节后再做增量读：仅读 64B 尾部指纹 + 新增 256B
      const extra = "APPENDED-LINE-AFTER-RESTART-中文🚀\n";
      await fs.appendFile(logPath, extra, "utf8");
      meter.reset();
      const delta = await manager.readOutput(sessionId, taskId, {
        offsetChars: tail1.endOffset
      });
      expect(delta.content).toBe(extra);
      expect(delta.startOffset).toBe(fullText.length);
      expect(delta.endOffset).toBe(fullText.length + extra.length);
      expect(delta.totalChars).toBe(fullText.length + extra.length);
      expect(meter.getBytesRead()).toBeLessThan(2048);
    } finally {
      await manager.disposeAll();
      await driver.close();
    }
  });

  it("跨 64 KiB 块边界的多字节中文、4 字节 Emoji 代理对与非法 UTF-8 字节与完整解码切片逐字符一致", async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, "utf8-boundary.log");

    // 精确构造跨越 64 KiB 边界的 3 字节中文、4 字节 Emoji 和孤立非法字节
    const prefix = Buffer.from("A".repeat(65_534), "utf8"); // 距 64 KiB 仅剩 2 字节，正好切开 3 字节中文
    const cjkBoundary = Buffer.from("中文边界测试", "utf8");
    const padToNext = Buffer.from("B".repeat(65_530), "utf8");
    const emojiBoundary = Buffer.from("🚀🎉🔥🧪✨", "utf8"); // 4 字节 UTF-8 -> 2 个 UTF-16 码元
    const invalidBytes = Buffer.from([0xff, 0xfe, 0xe4, 0x41, 0x80, 0x80]);
    const tailText = Buffer.from("结束行-🎉中文-END\n".repeat(40), "utf8");
    const raw = Buffer.concat([
      prefix,
      cjkBoundary,
      padToNext,
      emojiBoundary,
      invalidBytes,
      tailText
    ]);
    await fs.writeFile(filePath, raw);

    const reference = raw.toString("utf8");
    const reader = new BackgroundTaskDiskLogReader();

    // 1. 首次尾读（含多字节与代理对）
    const pTail1 = await reader.readWindow(filePath, { tailChars: 300, limitChars: 32_768 });
    expect(pTail1?.totalChars).toBe(reference.length);
    expect(pTail1?.content).toBe(reference.slice(-300));

    // 2. 命中索引后的尾读（测试 3*K+16 尾部字节快速路径，含奇数字符切分代理对场景）
    const pTail2 = await reader.readWindow(filePath, { tailChars: 257, limitChars: 32_768 });
    expect(pTail2?.totalChars).toBe(reference.length);
    expect(pTail2?.content).toBe(reference.slice(-257));

    // 3. 跨越 64 KiB 边界与非法字节处的中段分页读取
    const pMid1 = await reader.readWindow(filePath, { offsetChars: 65_520, limitChars: 64 });
    expect(pMid1?.content).toBe(reference.slice(65_520, 65_520 + 64));

    const pMid2 = await reader.readWindow(filePath, { offsetChars: 131_050, limitChars: 200 });
    expect(pMid2?.content).toBe(reference.slice(131_050, 131_050 + 200));

    // 4. 逐页顺序遍历到末尾，拼接结果必须与完整解码 100% 相同
    let cursor = 0;
    let rebuilt = "";
    while (cursor < reference.length) {
      const page = await reader.readWindow(filePath, { offsetChars: cursor, limitChars: 20_000 });
      expect(page).not.toBeNull();
      rebuilt += page!.content;
      expect(page!.endOffset).toBeGreaterThan(cursor);
      cursor = page!.endOffset;
    }
    expect(rebuilt).toBe(reference);
  });
});
