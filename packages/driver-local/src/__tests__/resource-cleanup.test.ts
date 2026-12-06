import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createLocalDriver } from "../index.js";
import {
  type FsRmFn,
  removeDirWithRetry,
  TestResourceRegistry,
  makeTempWorkspace,
  registerDriverCleanup
} from "./helpers/driver-local-helpers.js";

registerDriverCleanup();

describe("driver-local resource registry & Windows EBUSY cleanup", () => {
  it("releases tracked SQLite drivers before removing temp directories so unclosed handles never trigger EBUSY (#153)", async () => {
    const dir = await makeTempWorkspace();
    const localRegistry = new TestResourceRegistry();
    localRegistry.trackDir(dir);

    const closedDriver = localRegistry.trackClosable(
      createLocalDriver({
        workspaceRoot: dir,
        dbPath: path.join(dir, "closed-first.db"),
        enableBrowser: false
      })
    );
    await closedDriver.close();

    // 模拟用例因超时提前中止、未执行 finally close() 的磁盘 WAL SQLite 连接
    const unclosedDriver = localRegistry.trackClosable(
      createLocalDriver({
        workspaceRoot: dir,
        dbPath: path.join(dir, "unclosed-wt.db"),
        enableBrowser: false
      })
    );
    const now = new Date().toISOString();
    await unclosedDriver.persistence.sessions.create({
      id: "sess-unclosed-153",
      title: "Unclosed Handle Regression",
      status: "idle",
      permissionMode: "accept_edits",
      workspaceRoot: dir,
      lastSeq: 0,
      createdAt: now,
      updatedAt: now
    });
    await unclosedDriver.persistence.events.append("sess-unclosed-153", "run-153", {
      type: "message.user",
      messageId: "m-153",
      content: "verify WAL cleanup before dir removal",
      attachments: []
    });

    await expect(localRegistry.cleanup()).resolves.toBeUndefined();
    await expect(fs.access(dir)).rejects.toThrow();
  }, 15_000);

  it("retries transient Windows EBUSY/EPERM errors and drains remaining tempDirs without leaking across tests (#153)", async () => {
    const attempts: Array<{ targetPath: string; maxRetries: number; retryDelay: number }> = [];
    const transientCodes = ["EBUSY", "EPERM"];
    await removeDirWithRetry("C:\\mock\\transient-dir", {
      maxRetries: 4,
      retryDelayMs: 5,
      rmImpl: async (targetPath, options) => {
        attempts.push({
          targetPath,
          maxRetries: options.maxRetries,
          retryDelay: options.retryDelay
        });
        if (attempts.length <= transientCodes.length) {
          throw Object.assign(new Error("resource busy or locked"), {
            code: transientCodes[attempts.length - 1]
          });
        }
      }
    });
    expect(attempts).toHaveLength(3);
    expect(attempts[0]).toEqual({
      targetPath: "C:\\mock\\transient-dir",
      maxRetries: 5,
      retryDelay: 100
    });

    const dirOk = await makeTempWorkspace();
    const dirFail = await makeTempWorkspace();
    await fs.writeFile(path.join(dirOk, "ok.txt"), "cleanable\n", "utf8");
    await fs.writeFile(path.join(dirFail, "locked.db"), "stub\n", "utf8");

    let closedCount = 0;
    const failedCalls: string[] = [];
    const localRegistry = new TestResourceRegistry();
    localRegistry.trackClosable({
      close: () => {
        closedCount += 1;
      }
    });
    localRegistry.trackDir(dirOk);
    localRegistry.trackDir(dirFail);

    const rmStub: FsRmFn = async (targetPath, options) => {
      if (targetPath === dirFail) {
        failedCalls.push(targetPath);
        throw Object.assign(new Error("EBUSY persistent lock"), { code: "EBUSY" });
      }
      await fs.rm(targetPath, options);
    };

    await expect(
      localRegistry.cleanup({ maxRetries: 1, retryDelayMs: 5, rmImpl: rmStub })
    ).rejects.toThrow(/EBUSY persistent lock/);

    expect(closedCount).toBe(1);
    expect(failedCalls).toHaveLength(2);
    await expect(fs.access(dirOk)).rejects.toThrow();

    // 清理异常后队列必须已排空，绝不将失败目录遗留给后续用例的 afterEach
    await expect(
      localRegistry.cleanup({ maxRetries: 0, retryDelayMs: 1, rmImpl: rmStub })
    ).resolves.toBeUndefined();
    expect(failedCalls).toHaveLength(2);
  });
});
