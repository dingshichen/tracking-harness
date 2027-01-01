import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalFileSystemDriver } from "../fs-driver.js";

/**
 * 工作区文件树有限并发元数据获取回归测试 (#862)：
 * 宽目录不再逐文件串行 await fs.stat，严格限制最大并发度，
 * 并保留排序、忽略目录、符号链接边界与文件大小展示。
 * @author ding.shichen
 */
describe("LocalFileSystemDriver.tree bounded concurrency (#862)", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("stats wide directories with bounded concurrency while preserving sorting, ignored dirs, symlink boundary, and file sizes", async () => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-tree-862-root-"));
    const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-tree-862-out-"));
    tempDirs.push(rootDir, outsideDir);

    // 1. 创建宽目录（80 个普通文件）+ 子目录 + 忽略目录
    const fileCount = 80;
    await Promise.all(
      Array.from({ length: fileCount }, (_, i) => {
        const name = `file_${String(i).padStart(3, "0")}.txt`;
        return fs.writeFile(path.join(rootDir, name), "x".repeat(i + 1), "utf8");
      })
    );
    await fs.mkdir(path.join(rootDir, "z_dir"), { recursive: true });
    await fs.writeFile(path.join(rootDir, "z_dir", "nested.txt"), "nested", "utf8");
    await fs.mkdir(path.join(rootDir, "a_dir"), { recursive: true });
    await fs.writeFile(path.join(rootDir, "a_dir", "inner.txt"), "inner123", "utf8");
    await fs.mkdir(path.join(rootDir, "node_modules", "pkg"), { recursive: true });
    await fs.writeFile(path.join(rootDir, "node_modules", "pkg", "index.js"), "ignored", "utf8");
    await fs.mkdir(path.join(rootDir, ".git"), { recursive: true });
    await fs.writeFile(path.join(rootDir, ".git", "HEAD"), "ref: refs/heads/main", "utf8");

    // 2. 尝试创建工作区内与工作区外符号链接（Windows 非管理员可能无 symlink 权限，按需跳过）
    const outsideFile = path.join(outsideDir, "secret.txt");
    await fs.writeFile(outsideFile, "secret", "utf8");
    let symlinkCreated = false;
    try {
      await fs.symlink(path.join(rootDir, "a_dir", "inner.txt"), path.join(rootDir, "link_inside.txt"));
      await fs.symlink(outsideFile, path.join(rootDir, "link_outside.txt"));
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }

    // 3. 拦截 fs.stat 注入微小异步延迟，观测实际在途并发数
    const origStat = fs.stat.bind(fs);
    let inFlight = 0;
    let maxInFlight = 0;
    let totalStatCalls = 0;

    vi.spyOn(fs, "stat").mockImplementation((async (p: Parameters<typeof fs.stat>[0], opts?: Parameters<typeof fs.stat>[1]) => {
      inFlight += 1;
      totalStatCalls += 1;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      try {
        await new Promise((resolve) => setTimeout(resolve, 4));
        return await origStat(p, opts);
      } finally {
        inFlight -= 1;
      }
    }) as typeof fs.stat);

    const driver = new LocalFileSystemDriver(rootDir);
    const nodes = await driver.tree("/", 3);

    // 必须并发执行（> 1）且严格受限于有界并发上限（<= 32），同时完成所有文件元数据读取
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(32);
    expect(totalStatCalls).toBeGreaterThanOrEqual(fileCount + 2);

    // 忽略目录已被排除
    const names = nodes.map((n) => n.name);
    expect(names).not.toContain("node_modules");
    expect(names).not.toContain(".git");

    // 符号链接边界：允许工作区内链接，拒绝指向工作区外的逃逸链接
    if (symlinkCreated) {
      expect(names).toContain("link_inside.txt");
      expect(names).not.toContain("link_outside.txt");
    }

    // 排序规则：目录在前（按 localeCompare），文件在后（按 localeCompare）
    expect(nodes[0]).toMatchObject({ name: "a_dir", path: "/a_dir", kind: "directory" });
    expect(nodes[1]).toMatchObject({ name: "z_dir", path: "/z_dir", kind: "directory" });
    expect(nodes[0]!.children).toEqual([
      { name: "inner.txt", path: "/a_dir/inner.txt", kind: "file", size: 8 }
    ]);
    expect(nodes[1]!.children).toEqual([
      { name: "nested.txt", path: "/z_dir/nested.txt", kind: "file", size: 6 }
    ]);

    const fileNodes = nodes.filter((n) => n.kind === "file");
    const sortedFileNames = [...fileNodes.map((n) => n.name)].sort((a, b) => a.localeCompare(b));
    expect(fileNodes.map((n) => n.name)).toEqual(sortedFileNames);

    // 文件大小保持准确
    const f0 = fileNodes.find((n) => n.name === "file_000.txt");
    const f79 = fileNodes.find((n) => n.name === "file_079.txt");
    expect(f0?.size).toBe(1);
    expect(f79?.size).toBe(80);
  });
});
