import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { isPathSameOrInside, LocalFileSystemDriver, resetRipgrepBinaryCache } from "../index.js";
import { resources, makeTempWorkspace, createTrackedDriver, registerDriverCleanup } from "./helpers/driver-local-helpers.js";

registerDriverCleanup();

describe("driver-local filesystem, ripgrep & shell", () => {
  it("preserves every concurrent edit across driver instances and serializes overwrites", async () => {
    const root = await makeTempWorkspace();
    const first = new LocalFileSystemDriver(root);
    const second = new LocalFileSystemDriver(root);
    const filePath = "/tickets.ts";
    const original = Array.from({ length: 30 }, (_, i) => `row:${i};`).join("\n");
    expect((await first.write(filePath, original)).error).toBeUndefined();
    const results = await Promise.all(Array.from({ length: 30 }, (_, i) =>
      (i % 2 ? first : second).edit(filePath, `row:${i};`, `edited:${i};`)
    ));
    expect(results.every((result) => result.occurrences === 1)).toBe(true);
    expect(await first.read(filePath)).toBe(original.replaceAll("row:", "edited:"));

    const revision = (await first.readWindow(filePath)).revision;
    const [edit, overwrite] = await Promise.all([
      first.edit(filePath, "edited:0;", "short"),
      second.mutateText(filePath, (snapshot) => snapshot?.revision === revision
        ? { content: "stale overwrite" }
        : { error: "stale revision" })
    ]);
    expect(edit.occurrences).toBe(1);
    expect(overwrite.error).toBe("stale revision");
    expect(await first.read(filePath)).toBe(original.replaceAll("row:", "edited:").replace("edited:0;", "short"));

    const [write, editAfterWrite] = await Promise.all([
      first.write(filePath, "new body"),
      second.edit(filePath, "new body", "shorter")
    ]);
    expect(write.error).toBeUndefined();
    expect(editAfterWrite.occurrences).toBe(1);
    expect(await first.read(filePath)).toBe("shorter");
  });

  it("performs safe FS read/write/edit/grep/tree and blocks traversal", async () => {
    const root = await makeTempWorkspace();
    const driver = createTrackedDriver({
      workspaceRoot: root,
      dbPath: ":memory:",
      enableBrowser: false
    });

    try {
      await driver.fs.write("/src/hello.ts", "export const msg = 'hello';\n");
      const content = await driver.fs.read("/src/hello.ts");
      expect(content).toContain("hello");

      const editRes = await driver.fs.edit("/src/hello.ts", "'hello'", "'world'");
      expect(editRes.occurrences).toBe(1);

      const grepRes = await driver.fs.grepRaw("world", "/");
      expect(Array.isArray(grepRes)).toBe(true);
      if (Array.isArray(grepRes)) {
        expect(grepRes[0]?.path).toBe("/src/hello.ts");
      }

      const tree = await driver.fs.tree("/", 3);
      expect(tree.some((n) => n.name === "src" && n.kind === "directory")).toBe(true);

      await expect(driver.fs.read("../outside.txt")).rejects.toThrow(
        /Path traversal denied/
      );
    } finally {
      await driver.close();
    }
  });

  it("handles drive/filesystem root paths without double-separator boundary false negatives", async () => {
    const fsRoot = path.parse(process.cwd()).root;
    const childPath = path.join(fsRoot, "sample-project", "README.md");

    expect(isPathSameOrInside(fsRoot, fsRoot)).toBe(true);
    expect(isPathSameOrInside(fsRoot, childPath)).toBe(true);

    const fsDriver = new LocalFileSystemDriver(fsRoot);
    expect(fsDriver.getRootPath()).toBe(path.resolve(fsRoot));
    // 根目录挂载后列举与探测子路径不应因双分隔符误判 Path traversal denied
    await expect(fsDriver.lsInfo("/")).resolves.toEqual(expect.any(Array));
    await expect(fsDriver.exists("/__non_existent_probe__")).resolves.toBe(false);
  });

  it("writes and reads raw binary bytes losslessly with traversal protection and root isolation (#175)", async () => {
    const baseDir = resources.trackDir(await fs.mkdtemp(path.join(os.tmpdir(), "th-local-bin-175-")));
    const rootMain = path.join(baseDir, "main");
    const rootWt = path.join(baseDir, "wt");
    await fs.mkdir(rootMain, { recursive: true });
    await fs.mkdir(rootWt, { recursive: true });

    const fsDriver = new LocalFileSystemDriver(rootMain);
    const pngAndNonUtf8Bytes = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0xff, 0xfe, 0x80, 0x9f, 0x7f, 0x25, 0x50, 0x44, 0x46
    ]);

    const writeRes = await fsDriver.writeBinary("/.tracking-harness/uploads/raw.png", pngAndNonUtf8Bytes);
    expect(writeRes).toEqual({ path: "/.tracking-harness/uploads/raw.png" });

    const readBack = await fsDriver.readBinary("/.tracking-harness/uploads/raw.png");
    expect(Buffer.from(readBack).equals(Buffer.from(pngAndNonUtf8Bytes))).toBe(true);

    // 路径穿越必须被拦截
    await expect(fsDriver.readBinary("../../outside.bin")).rejects.toThrow(/traversal denied/);
    const badWrite = await fsDriver.writeBinary("../../outside.bin", pngAndNonUtf8Bytes);
    expect(badWrite.error).toMatch(/traversal denied/);

    // withRootPath 隔离写入另一目录
    const wtFs = fsDriver.withRootPath(rootWt);
    const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x00, 0xd1]);
    await wtFs.writeBinary!("/.tracking-harness/uploads/doc.pdf", pdfBytes);
    expect(await fsDriver.exists("/.tracking-harness/uploads/doc.pdf")).toBe(false);
    expect(Buffer.from(await wtFs.readBinary!("/.tracking-harness/uploads/doc.pdf")).equals(Buffer.from(pdfBytes))).toBe(true);
  });

  it("stats files and directories safely while rejecting path traversal (#179)", async () => {
    const baseDir = resources.trackDir(await fs.mkdtemp(path.join(os.tmpdir(), "th-local-stat-179-")));
    const fsDriver = new LocalFileSystemDriver(baseDir);

    await fsDriver.write("/docs/readme.md", "hello stat\n");
    const fileStat = await fsDriver.stat("/docs/readme.md");
    expect(fileStat.path).toBe("/docs/readme.md");
    expect(fileStat.name).toBe("readme.md");
    expect(fileStat.isDir).toBe(false);
    expect(fileStat.size).toBe(11);
    expect(typeof fileStat.modifiedAt).toBe("string");

    const dirStat = await fsDriver.stat("/docs");
    expect(dirStat.path).toBe("/docs");
    expect(dirStat.name).toBe("docs");
    expect(dirStat.isDir).toBe(true);
    expect(dirStat.size).toBe(0);

    await expect(fsDriver.stat("../../outside.txt")).rejects.toThrow(/traversal denied/);
    await expect(fsDriver.stat("/missing.txt")).rejects.toThrow(/ENOENT/);
  });

  it("#235 ripgrep 正则搜索、.gitignore 共享忽略、流式读取护栏与严格编辑语义", async () => {
    const root = await makeTempWorkspace();
    const fsDriver = new LocalFileSystemDriver(root);

    await fs.writeFile(path.join(root, ".gitignore"), "ignored_dir/\nsecret.log\n", "utf8");
    await fs.mkdir(path.join(root, "src"), { recursive: true });
    await fs.mkdir(path.join(root, "ignored_dir"), { recursive: true });
    await fs.mkdir(path.join(root, "node_modules", "pkg"), { recursive: true });

    await fs.writeFile(path.join(root, "src", "alpha.ts"), "export const token_123 = 'ok';\n", "utf8");
    await fs.writeFile(path.join(root, "src", "beta.ts"), "export const token_456 = 'ok';\n", "utf8");
    await fs.writeFile(path.join(root, "ignored_dir", "hidden.ts"), "export const token_999 = 'ignored';\n", "utf8");
    await fs.writeFile(path.join(root, "secret.log"), "token_777\n", "utf8");
    await fs.writeFile(path.join(root, "node_modules", "pkg", "index.js"), "token_888\n", "utf8");
    // 超过 512KB 的大文件默认跳过
    await fs.writeFile(path.join(root, "src", "huge.txt"), `token_555\n${"x".repeat(600 * 1024)}`, "utf8");

    // 1. 正则搜索与 .gitignore / node_modules / >512KB 跳过
    const regexHits = await fsDriver.grepDetailed("token_\\d{3}", "/", "*.ts");
    expect(regexHits.error).toBeUndefined();
    expect(regexHits.matches.map((m) => m.path).sort()).toEqual(["/src/alpha.ts", "/src/beta.ts"]);

    // 2. 显式指向 gitignored 单文件时仍可搜索
    const explicitIgnored = await fsDriver.grepDetailed("token_777", "/secret.log");
    expect(explicitIgnored.error).toBeUndefined();
    expect(explicitIgnored.matches).toHaveLength(1);
    expect(explicitIgnored.matches[0]?.path).toBe("/secret.log");

    // 3. 非法正则返回可改写诊断而非空结果
    const badRegex = await fsDriver.grepRaw("[unclosed(", "/");
    expect(typeof badRegex).toBe("string");
    expect(String(badRegex)).toContain("正则");

    // 4. 命中上限截断标记
    const capped = await fsDriver.grepDetailed("token_\\d+", "/", null, { maxMatches: 1 });
    expect(capped.matches).toHaveLength(1);
    expect(capped.truncated).toBe(true);

    // 5. 缺失 rg 时显式报错，绝不静默退化回 JS 子串扫描
    const prevRg = process.env.HARNESS_RG_PATH;
    process.env.HARNESS_RG_PATH = path.join(root, "missing-rg-bin");
    resetRipgrepBinaryCache();
    try {
      const noRgRes = await fsDriver.grepRaw("token_123", "/");
      expect(typeof noRgRes).toBe("string");
      expect(String(noRgRes)).toContain("ripgrep");
    } finally {
      if (prevRg === undefined) delete process.env.HARNESS_RG_PATH;
      else process.env.HARNESS_RG_PATH = prevRg;
      resetRipgrepBinaryCache();
    }

    // 6. glob 与 grep 共用同一套忽略规则，按 mtime 倒序且支持截断标记
    const futureTime = new Date(Date.now() + 5000);
    await fs.utimes(path.join(root, "src", "alpha.ts"), futureTime, futureTime);
    const globRes = await fsDriver.globDetailed("**/*.ts", "/");
    expect(globRes.entries.map((e) => e.path)).toEqual(["/src/alpha.ts", "/src/beta.ts"]);
    expect(globRes.entries.every((e) => !e.isDir && e.size > 0)).toBe(true);
    const globCapped = await fsDriver.globDetailed("**/*", "/", { limit: 1 });
    expect(globCapped.entries).toHaveLength(1);
    expect(globCapped.truncated).toBe(true);
    expect(globCapped.totalCount).toBeGreaterThan(1);

    // 7. readWindow 分层护栏与 allowLarge
    const manyLines = Array.from({ length: 1200 }, (_, i) => `line_${i + 1}_${"a".repeat(300)}`).join("\n");
    await fs.writeFile(path.join(root, "src", "large.txt"), manyLines, "utf8");
    const part1 = await fsDriver.readWindow("/src/large.txt", { offset: 0, limit: 500 });
    expect(part1.partial).toBe(true);
    expect(part1.hasMore).toBe(true);
    expect(part1.truncatedByBudget).toBe(true);
    expect(part1.startLine).toBe(1);
    expect(part1.endLine).toBe(part1.nextOffset);
    expect(part1.endLine).toBeGreaterThan(100);
    expect(part1.endLine).toBeLessThan(500);

    const largeAll = await fsDriver.readWindow("/src/large.txt", { allowLarge: true });
    expect(largeAll.partial).toBe(false);
    expect(largeAll.totalLines).toBe(1200);

    // 8. edit 严格唯一匹配与编码拒绝
    await fs.writeFile(path.join(root, "src", "dup.txt"), "foo bar\nfoo bar\n", "utf8");
    const dupFail = await fsDriver.edit("/src/dup.txt", "foo", "baz", false);
    expect(dupFail.error).toContain("multiple occurrences");
    expect(dupFail.error).toContain("replace_all");
    expect(await fs.readFile(path.join(root, "src", "dup.txt"), "utf8")).toBe("foo bar\nfoo bar\n");

    const zeroFail = await fsDriver.edit("/src/dup.txt", "missing", "baz", false);
    expect(zeroFail.error).toContain("String not found");

    const dupAll = await fsDriver.edit("/src/dup.txt", "foo", "baz", true);
    expect(dupAll.occurrences).toBe(2);

    await fs.writeFile(path.join(root, "src", "invalid-utf8.txt"), Buffer.from([0xff, 0xfe, 0x41]));
    const invalidUtf8Edit = await fsDriver.edit("/src/invalid-utf8.txt", "A", "B", false);
    expect(invalidUtf8Edit.error).toContain("UTF-8");

    const badWrite = await fsDriver.write("/src/malformed.txt", "bad\uD800surrogate");
    expect(badWrite.error).toContain("代理项");
  });

  it("aborts running shell process tree immediately on AbortSignal without letting child write files", async () => {
    const root = await makeTempWorkspace();
    const driver = createTrackedDriver({
      workspaceRoot: root,
      dbPath: path.join(root, ".tracking-harness", "abort-shell.db"),
      enableBrowser: false
    });
    try {
      const markerPath = path.join(root, "late-local-marker.txt");
      const ac = new AbortController();
      const cmd = `node -e "setTimeout(()=>require('fs').writeFileSync('late-local-marker.txt','late'),800)"`;
      const promise = driver.shell.execute(cmd, { signal: ac.signal, timeoutMs: 10_000 });
      setTimeout(() => ac.abort(), 80);
      const res = await promise;
      expect(res.exitCode).toBe(130);
      expect(res.output).toContain("[Aborted]");

      await new Promise((r) => setTimeout(r, 950));
      await expect(fs.access(markerPath)).rejects.toThrow();

      const preAborted = new AbortController();
      preAborted.abort();
      const preRes = await driver.shell.execute(cmd, { signal: preAborted.signal });
      expect(preRes.exitCode).toBe(130);
      expect(preRes.output).toContain("[Aborted]");
      await new Promise((r) => setTimeout(r, 950));
      await expect(fs.access(markerPath)).rejects.toThrow();
    } finally {
      await driver.close();
    }
  }, 15_000);

  it("maps /workspace virtual mount alias safely without hijacking real workspace directories or weakening traversal checks", async () => {
    const root = await makeTempWorkspace();
    const fsDriver = new LocalFileSystemDriver(root);

    await fs.mkdir(path.join(root, "src"), { recursive: true });
    await fs.writeFile(
      path.join(root, "src", "memory.ts"),
      "export const botMemory = 'memory_content';\n",
      "utf8"
    );
    await fs.writeFile(path.join(root, "AGENTS.md"), "# Agent Rules\n", "utf8");

    // 1. 无真实 workspace 目录时，读/搜/列/编辑均将 /workspace 与 /workspace/... 映射至工作区根
    const grepRoot = await fsDriver.grepDetailed(
      "memory_content|botMemory|AGENTS\\.md",
      "/workspace",
      "*.{ts,tsx,sql,md}"
    );
    expect(grepRoot.error).toBeUndefined();
    expect(grepRoot.matches.map((m) => m.path).sort()).toEqual(["/src/memory.ts"]);

    const grepSub = await fsDriver.grepDetailed("botMemory", "/workspace/src");
    expect(grepSub.error).toBeUndefined();
    expect(grepSub.matches).toHaveLength(1);
    expect(grepSub.matches[0]?.path).toBe("/src/memory.ts");

    const globAlias = await fsDriver.globDetailed("**/*.ts", "/workspace");
    expect(globAlias.entries.map((e) => e.path)).toEqual(["/src/memory.ts"]);

    const lsAlias = await fsDriver.lsInfo("/workspace");
    expect(lsAlias.some((e) => e.name === "AGENTS.md" && e.path === "/AGENTS.md")).toBe(true);

    const readAlias = await fsDriver.read("/workspace/src/memory.ts");
    expect(readAlias).toContain("botMemory");

    const statAlias = await fsDriver.stat("/workspace");
    expect(statAlias.path).toBe("/");
    expect(statAlias.isDir).toBe(true);

    const editAlias = await fsDriver.edit(
      "/workspace/src/memory.ts",
      "memory_content",
      "updated_memory"
    );
    expect(editAlias.error).toBeUndefined();
    expect(editAlias.path).toBe("/src/memory.ts");
    expect(await fsDriver.read("/src/memory.ts")).toContain("updated_memory");

    // 2. 同前缀非子目录虚拟路径不得被误判越界，工作区内绝对路径（含前导 / 的盘符路径）应可正常解析
    const rootBasename = path.basename(root);
    const siblingVirtualPath = `/${rootBasename}-extra/file.ts`;
    const writtenSibling = await fsDriver.write(siblingVirtualPath, "export const sibling = 1;\n");
    expect(writtenSibling.error).toBeUndefined();
    expect(writtenSibling.path).toBe(siblingVirtualPath);

    const absTarget = path.join(root, "src", "memory.ts");
    expect(await fsDriver.read(absTarget)).toContain("updated_memory");
    if (process.platform === "win32") {
      const slashedWinAbs = `/${absTarget.replaceAll("\\", "/")}`;
      expect(await fsDriver.read(slashedWinAbs)).toContain("updated_memory");
    }

    // 3. write / exists 不静默剥离 /workspace，避免误改根或妨碍创建真实 workspace/ 目录
    expect(await fsDriver.exists("/workspace")).toBe(false);
    const writeRealWs = await fsDriver.write("/workspace/nested.ts", "export const nested = true;\n");
    expect(writeRealWs.error).toBeUndefined();
    expect(writeRealWs.path).toBe("/workspace/nested.ts");
    expect(await fsDriver.exists("/workspace")).toBe(true);

    // 4. 工作区根下存在真实 workspace/ 目录时，读/搜/列必须指向真实 workspace/ 而非根
    const realWsGrep = await fsDriver.grepDetailed("nested|updated_memory", "/workspace");
    expect(realWsGrep.error).toBeUndefined();
    expect(realWsGrep.matches.map((m) => m.path)).toEqual(["/workspace/nested.ts"]);

    const realWsLs = await fsDriver.lsInfo("/workspace");
    expect(realWsLs.map((e) => e.path)).toEqual(["/workspace/nested.ts"]);
    expect(await fsDriver.read("/workspace/nested.ts")).toContain("nested = true");

    // 5. 越界防护：/workspace/../../outside.txt 与工作区外绝对路径仍严格拒绝
    await expect(fsDriver.read("/workspace/../../outside.txt")).rejects.toThrow(
      /Path traversal denied/
    );
    const outsideAbs = path.resolve(root, "..", "outside-forbidden.txt");
    await expect(fsDriver.read(outsideAbs)).rejects.toThrow(/Path traversal denied/);
  });

  it("searchPaths 实时发现外部新增与超过 3 层的深层文件，按相关性排序并跳过忽略目录", async () => {
    const root = await makeTempWorkspace();
    const fsDriver = new LocalFileSystemDriver(root);

    await fs.mkdir(path.join(root, "a", "b", "c", "d"), { recursive: true });
    await fs.mkdir(path.join(root, "node_modules", "pkg"), { recursive: true });
    await fs.mkdir(path.join(root, ".git", "objects"), { recursive: true });
    await fs.mkdir(path.join(root, "docs", "report-archive"), { recursive: true });

    await fs.writeFile(path.join(root, "README.md"), "# demo\n", "utf8");
    await fs.writeFile(path.join(root, "a", "b", "c", "d", "deep-report.md"), "deep", "utf8");
    await fs.writeFile(path.join(root, "docs", "report-archive", "summary.txt"), "s", "utf8");
    await fs.writeFile(path.join(root, "node_modules", "pkg", "report.js"), "ignored", "utf8");
    await fs.writeFile(path.join(root, ".git", "objects", "report-obj"), "ignored", "utf8");

    // 1. 超过 3 层的深层文件在 maxDepth=3 的 tree 中不可见，但 searchPaths 可以搜到
    const shallowTree = await fsDriver.tree("/", 3);
    const flattenPaths = (nodes: Awaited<ReturnType<typeof fsDriver.tree>>): string[] =>
      nodes.flatMap((n) => [n.path, ...(n.children ? flattenPaths(n.children) : [])]);
    expect(flattenPaths(shallowTree)).not.toContain("/a/b/c/d/deep-report.md");

    const deepSearch = await fsDriver.searchPaths("deep-report");
    expect(deepSearch.paths).toEqual(["/a/b/c/d/deep-report.md"]);

    // 2. 忽略目录中的文件不会出现
    const reportSearch = await fsDriver.searchPaths("report");
    expect(reportSearch.paths.some((p) => p.includes("node_modules"))).toBe(false);
    expect(reportSearch.paths.some((p) => p.includes(".git"))).toBe(false);
    expect(reportSearch.paths).toContain("/a/b/c/d/deep-report.md");
    expect(reportSearch.paths).toContain("/docs/report-archive/summary.txt");

    // 3. 外部后添加的新文件立即可检索，且精确文件名匹配排在前缀/路径包含之前
    await fs.writeFile(path.join(root, "report"), "exact", "utf8");
    await fs.writeFile(path.join(root, "report-2026.csv"), "prefix", "utf8");

    const ranked = await fsDriver.searchPaths("report");
    expect(ranked.paths[0]).toBe("/report");
    expect(ranked.paths[1]).toBe("/report-2026.csv");

    // 4. limit 截断生效
    const limited = await fsDriver.searchPaths("report", { limit: 2 });
    expect(limited.paths).toHaveLength(2);
    expect(limited.truncated).toBe(true);
  });
});
