import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runRipgrepGlob } from "../ripgrep.js";

/**
 * 回归测试（#856）：
 * 验证 `runRipgrepGlob` 流式消费 `rg --files` 输出、限制并发 `stat` 峰值，
 * 通过固定容量前 K 堆保留必要候选，并严格维持 `totalCount`、`truncated` 与同时间戳路径字典序规则。
 *
 * @author ding.shichen
 */

const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("Issue #856: runRipgrepGlob bounded stat concurrency and Top-K retention", () => {
  it("bounds in-flight fs.stat calls across 2,000 files while preserving totalCount, truncated, and tie-break order", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "th-rg-glob-856-"));
    tempDirs.push(dir);

    // 建立 2,000 个匹配文件，其中前 20 个带有明确递增/并列修改时间以校验排序与同时间戳字典序规则
    const totalFiles = 2000;
    const baseEpochSec = 1_700_000_000;
    const createBatchSize = 100;
    for (let offset = 0; offset < totalFiles; offset += createBatchSize) {
      await Promise.all(
        Array.from({ length: Math.min(createBatchSize, totalFiles - offset) }, async (_, idx) => {
          const i = offset + idx;
          const fileName = `f-${String(i).padStart(4, "0")}.txt`;
          const full = path.join(dir, fileName);
          await fs.writeFile(full, String(i), "utf8");
          // 默认设为较旧时间戳，仅最后 12 个文件赋予更新的确定时间戳（含同时间戳并列）
          let mtimeSec = baseEpochSec + (i % 50);
          if (i >= totalFiles - 12 && i < totalFiles - 6) {
            // 6 个文件共享同一最新时间戳，校验同时间戳按路径字典序升序排布
            mtimeSec = baseEpochSec + 10_000;
          } else if (i >= totalFiles - 6) {
            // 6 个文件拥有严格更高的递增时间戳
            mtimeSec = baseEpochSec + 20_000 + (i - (totalFiles - 6));
          }
          await fs.utimes(full, mtimeSec, mtimeSec);
        })
      );
    }

    const origStat = fs.stat.bind(fs);
    let inFlight = 0;
    let maxInFlight = 0;
    let totalStatCalls = 0;
    vi.spyOn(fs, "stat").mockImplementation((async (
      targetPath: Parameters<typeof fs.stat>[0],
      opts?: Parameters<typeof fs.stat>[1]
    ) => {
      const p = String(targetPath);
      const isBaseDir = path.resolve(p) === path.resolve(dir);
      if (!isBaseDir) {
        totalStatCalls += 1;
        inFlight += 1;
        if (inFlight > maxInFlight) maxInFlight = inFlight;
      }
      try {
        return await origStat(targetPath, opts as never);
      } finally {
        if (!isBaseDir) {
          inFlight -= 1;
        }
      }
    }) as typeof fs.stat);

    const res = await runRipgrepGlob({
      targetAbs: dir,
      targetRelPosix: "/",
      pattern: "**/*.txt",
      options: { limit: 10 }
    });

    expect(res.totalCount).toBe(totalFiles);
    expect(res.truncated).toBe(true);
    expect(res.entries).toHaveLength(10);
    expect(totalStatCalls).toBe(totalFiles);
    // 并发 stat 峰值严格受限，不再一次性提交 2,000 个挂起 stat
    expect(maxInFlight).toBeLessThanOrEqual(32);

    // 前 6 项按最新时间戳倒序（f-1999 .. f-1994）
    // 后 4 项共享同一时间戳（baseEpochSec + 10_000），应按路径字典序升序（f-1988 .. f-1991）
    expect(res.entries.map((e) => e.path)).toEqual([
      "/f-1999.txt",
      "/f-1998.txt",
      "/f-1997.txt",
      "/f-1996.txt",
      "/f-1995.txt",
      "/f-1994.txt",
      "/f-1988.txt",
      "/f-1989.txt",
      "/f-1990.txt",
      "/f-1991.txt"
    ]);
  });
});
