import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createSandboxDriver,
  SandboxPlaywrightGuiDriver,
  SandboxShellDriver,
  SandboxVolumeFsDriver
} from "../index.js";

const tmpDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
  while (tmpDirs.length > 0) {
    await fs.rm(tmpDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe("driver-sandbox", () => {
  it("isolates shared volume FS and executes shell commands", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "th-sbx-"));
    tmpDirs.push(dir);

    const fsDriver = new SandboxVolumeFsDriver(dir);
    await fsDriver.write("/bot/report.md", "# Bot Output\nStatus: OK\n");
    expect(await fsDriver.read("/bot/report.md")).toContain("Status: OK");

    await expect(fsDriver.read("../../etc/passwd")).rejects.toThrow(/traversal denied/);

    const shell = new SandboxShellDriver(dir);
    const res = await shell.execute("node -e \"console.log('sandbox-ok')\"");
    expect(res.exitCode).toBe(0);
    expect(res.output.trim()).toBe("sandbox-ok");
  });

  it("exposes GUI takeover capability and noVNC endpoint", () => {
    const browser = new SandboxPlaywrightGuiDriver({
      vncEndpoint: "ws://sandbox-1:6080"
    });
    expect(browser.isGuiCapable).toBe(true);
    expect(browser.getVncEndpoint()).toBe("ws://sandbox-1:6080");
  });

  it("persists sessions, events, settings and reports storage stats using local SQLite under /data", async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "th-sbx-sqlite-"));
    tmpDirs.push(base);
    const workspaceRoot = path.join(base, "workspace");
    const dataDir = path.join(base, "data");
    await fs.mkdir(path.join(dataDir, "memories"), { recursive: true });
    await fs.mkdir(path.join(dataDir, "skills"), { recursive: true });
    await fs.mkdir(path.join(dataDir, "browser-profile"), { recursive: true });
    await fs.mkdir(workspaceRoot, { recursive: true });
    await fs.writeFile(path.join(workspaceRoot, "hello.txt"), "hello sandbox", "utf8");
    await fs.writeFile(path.join(dataDir, "memories", "AGENTS.md"), "# Memory", "utf8");

    const dbPath = path.join(dataDir, "harness.db");
    const driver = createSandboxDriver({
      sandboxId: "sbx-test",
      workspaceRoot,
      dataDir,
      dbPath
    });
    cleanups.push(() => driver.close());

    const created = await driver.persistence.sessions.create({
      id: "sess_sbx_1",
      title: "Sandbox SQLite Session",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot,
      lastSeq: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });
    expect(created.id).toBe("sess_sbx_1");

    const env = await driver.persistence.events.append("sess_sbx_1", "run_1", {
      type: "message.user",
      messageId: "m_1",
      content: "hi",
      attachments: []
    });
    expect(env.seq).toBe(1);
    const replayed = await driver.persistence.events.readAfter("sess_sbx_1", 0);
    expect(replayed).toHaveLength(1);

    const stats = await driver.env.getStorageStats?.(workspaceRoot);
    expect(stats).toBeDefined();
    expect(stats!.workspaceBytes).toBeGreaterThanOrEqual(13);
    expect(stats!.memoriesBytes).toBeGreaterThanOrEqual(8);
    expect(stats!.dbBytes).toBeGreaterThan(0);
    expect(stats!.fileCount).toBeGreaterThanOrEqual(2);
  });

  it("#81 沙箱驱动支持工作区与主目录 .agents/skills、优先级去重及 readSkillFile", async () => {
    const tempBase = await fs.mkdtemp(path.join(path.dirname(path.resolve(".")), "th-sandbox-skills-"));
    const ws = path.join(tempBase, "ws");
    const data = path.join(tempBase, "data");
    const home = path.join(tempBase, "home");

    await fs.mkdir(path.join(ws, ".agents", "skills", "ws-sandbox-skill"), { recursive: true });
    await fs.writeFile(
      path.join(ws, ".agents", "skills", "ws-sandbox-skill", "SKILL.md"),
      "---\ndescription: Sandbox workspace agent skill\nallowed-tools:\n  - read_file\n  - grep\n---\n# WS Sandbox\n",
      "utf8"
    );

    await fs.mkdir(path.join(data, "skills", "ws-sandbox-skill"), { recursive: true });
    await fs.writeFile(
      path.join(data, "skills", "ws-sandbox-skill", "SKILL.md"),
      "---\ndescription: Shadowed dataDir skill\n---\n# Shadowed\n",
      "utf8"
    );

    await fs.mkdir(path.join(home, ".agents", "skills", "home-sandbox-skill"), { recursive: true });
    await fs.writeFile(
      path.join(home, ".agents", "skills", "home-sandbox-skill", "SKILL.md"),
      "---\ndescription: >-\n  Home sandbox agent\n  skill description\n---\n# Home Sandbox\n",
      "utf8"
    );

    const driver = createSandboxDriver({
      sandboxId: "sb-skills-81",
      workspaceRoot: ws,
      dataDir: data,
      dbPath: ":memory:",
      homeDir: home
    });

    try {
      const skills = await driver.env.listSkills(ws);
      const byId = new Map(skills.map((s) => [s.id, s]));
      expect(byId.get("ws-sandbox-skill")?.description).toBe("Sandbox workspace agent skill");
      expect(byId.get("ws-sandbox-skill")?.scope).toBe("project");
      expect(byId.get("ws-sandbox-skill")?.allowedTools).toEqual(["read_file", "grep"]);
      expect(byId.get("home-sandbox-skill")?.description).toBe("Home sandbox agent skill description");
      expect(byId.get("home-sandbox-skill")?.scope).toBe("global");
      expect(byId.get("home-sandbox-skill")?.allowedTools).toBeUndefined();

      const body = await driver.env.readSkillFile?.(ws, "/skills/home-sandbox-skill/SKILL.md");
      expect(body).toContain("# Home Sandbox");
      expect(await driver.env.readSkillFile?.(ws, "/skills/../etc/passwd")).toBeNull();

      // 验证沙箱 Memory 读写与作用域区分及路径穿越防护
      const savedWsMem = await driver.env.writeMemoryFile?.(
        ws,
        "/memories/AGENTS.md",
        "# Sandbox Project Rules\nStrict check.\n"
      );
      expect(savedWsMem?.scope).toBe("project");
      const savedBotMem = await driver.env.writeMemoryFile?.(
        ws,
        "/memories/SANDBOX_AGENTS.md",
        "# Persistent Bot Memory\nRemember container paths.\n"
      );
      expect(savedBotMem?.scope).toBe("global");
      expect(await driver.env.readMemoryFile?.(ws, "/memories/SANDBOX_AGENTS.md")).toContain(
        "Remember container paths."
      );
      expect(await driver.env.readMemoryFile?.(ws, "/memories/../etc/passwd")).toBeNull();
      await expect(
        driver.env.writeMemoryFile!(ws, "/memories/../escape.md", "bad")
      ).rejects.toThrow(/denied/i);
    } finally {
      await driver.close();
      await fs.rm(tempBase, { recursive: true, force: true });
    }
  });

  it("supports concurrent isolated PTY sessions and terminates processes on kill (#100)", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "th-sbx-pty-"));
    tmpDirs.push(dir);
    const shell = new SandboxShellDriver(dir);

    const ptyA = await shell.spawnPty({ cwd: dir, cols: 100, rows: 30 });
    const ptyB = await shell.spawnPty({ cwd: dir, cols: 100, rows: 30 });
    expect(ptyA.id).not.toBe(ptyB.id);

    let outA = "";
    let outB = "";
    let exitedA = false;
    let exitedB = false;

    const exitPromiseA = new Promise<void>((resolve) => {
      ptyA.onExit(() => {
        exitedA = true;
        resolve();
      });
    });
    const exitPromiseB = new Promise<void>((resolve) => {
      ptyB.onExit(() => {
        exitedB = true;
        resolve();
      });
    });
    cleanups.push(async () => {
      ptyA.kill();
      ptyB.kill();
    });

    ptyA.onData((chunk) => {
      outA += chunk;
    });
    ptyB.onData((chunk) => {
      outB += chunk;
    });

    ptyA.write("echo SBX_PTY_ALPHA_100\n");
    ptyB.write("echo SBX_PTY_BETA_100\n");

    const deadline = Date.now() + 8_000;
    while (
      Date.now() < deadline &&
      (!outA.includes("SBX_PTY_ALPHA_100") || !outB.includes("SBX_PTY_BETA_100"))
    ) {
      await new Promise((r) => setTimeout(r, 40));
    }
    expect(outA).toContain("SBX_PTY_ALPHA_100");
    expect(outA).not.toContain("SBX_PTY_BETA_100");
    expect(outB).toContain("SBX_PTY_BETA_100");
    expect(outB).not.toContain("SBX_PTY_ALPHA_100");

    ptyA.kill();
    await Promise.race([
      exitPromiseA,
      new Promise<void>((_, reject) => setTimeout(() => reject(new Error("ptyA exit timeout")), 5_000))
    ]);
    expect(exitedA).toBe(true);
    expect(exitedB).toBe(false);

    ptyB.kill();
    await Promise.race([
      exitPromiseB,
      new Promise<void>((_, reject) => setTimeout(() => reject(new Error("ptyB exit timeout")), 5_000))
    ]);
    expect(exitedB).toBe(true);
  }, 15_000);

  it("#99 云端沙箱 SQLite (/data/harness.db) 支持按沙箱实例隔离的全文检索", async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "th-sbx-search-"));
    tmpDirs.push(base);

    const driverA = createSandboxDriver({
      sandboxId: "sbx-search-a",
      workspaceRoot: path.join(base, "wsA"),
      dataDir: path.join(base, "dataA"),
      dbPath: path.join(base, "dataA", "harness.db")
    });
    const driverB = createSandboxDriver({
      sandboxId: "sbx-search-b",
      workspaceRoot: path.join(base, "wsB"),
      dataDir: path.join(base, "dataB"),
      dbPath: path.join(base, "dataB", "harness.db")
    });
    cleanups.push(() => driverA.close());
    cleanups.push(() => driverB.close());

    const now = new Date().toISOString();
    await driverA.persistence.sessions.create({
      id: "sess-sbx-a1",
      title: "Sandbox Alpha Audit",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: path.join(base, "wsA"),
      lastSeq: 0,
      createdAt: now,
      updatedAt: now
    });
    await driverA.persistence.events.append("sess-sbx-a1", "run-a", {
      type: "message.completed",
      messageId: "msg-a1",
      content: "沙箱 A 专属机密令牌 SandboxSecretTokenAlpha"
    });
    await driverA.persistence.events.append("sess-sbx-a1", "run-a", {
      type: "artifact.emitted",
      artifact: {
        artifactId: "art-sbx-a1",
        title: "沙箱产物报告",
        kind: "markdown",
        content: "包含 CloudVolumeMetric 指标详情",
        version: 1,
        createdAt: now
      }
    });

    await driverB.persistence.sessions.create({
      id: "sess-sbx-b1",
      title: "Sandbox Beta",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: path.join(base, "wsB"),
      lastSeq: 0,
      createdAt: now,
      updatedAt: now
    });
    await driverB.persistence.events.append("sess-sbx-b1", "run-b", {
      type: "message.completed",
      messageId: "msg-b1",
      content: "沙箱 B 普通内容"
    });

    const hitA = await driverA.persistence.searchSessions!({ query: "CloudVolumeMetric" });
    expect(hitA.total).toBe(1);
    expect(hitA.items[0]?.sessionId).toBe("sess-sbx-a1");
    expect(hitA.items[0]?.hitKind).toBe("artifact");
    expect(hitA.items[0]?.artifactId).toBe("art-sbx-a1");

    const hitZhA = await driverA.persistence.searchSessions!({ query: "专属机密" });
    expect(hitZhA.total).toBe(1);
    expect(hitZhA.items[0]?.messageId).toBe("msg-a1");

    // 沙箱 B 绝对不能检索到沙箱 A 的任何会话、消息或产物
    const crossLeakB = await driverB.persistence.searchSessions!({ query: "SandboxSecretTokenAlpha" });
    expect(crossLeakB.total).toBe(0);
    expect(crossLeakB.items).toEqual([]);
  });

  it("lists and reads sandbox skill ancillary directories/files while blocking traversal (#177)", async () => {
    const tempBase = await fs.mkdtemp(path.join(path.dirname(path.resolve(".")), "th-sbx-skill-177-"));
    const ws = path.join(tempBase, "ws");
    const data = path.join(tempBase, "data");
    const home = path.join(tempBase, "home");

    await fs.mkdir(path.join(data, "skills", "sbx-sec-audit", "references"), { recursive: true });
    await fs.mkdir(path.join(data, "skills", "sbx-sec-audit", "templates"), { recursive: true });
    await fs.writeFile(
      path.join(data, "skills", "sbx-sec-audit", "SKILL.md"),
      "---\ndescription: Sandbox skill with refs\n---\n# Sandbox Skill\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(data, "skills", "sbx-sec-audit", "references", "policy.md"),
      "# Sandbox Policy\nDeny all leaks.\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(data, "skills", "sbx-sec-audit", "templates", "card.json"),
      '{"template":"card"}\n',
      "utf8"
    );

    const driver = createSandboxDriver({
      sandboxId: "sb-skills-177",
      workspaceRoot: ws,
      dataDir: data,
      dbPath: ":memory:",
      homeDir: home
    });

    try {
      const entries = await driver.env.listSkillEntries?.(ws, "/skills/sbx-sec-audit");
      expect(entries?.map((e) => e.path)).toEqual([
        "/sbx-sec-audit/references/",
        "/sbx-sec-audit/templates/",
        "/sbx-sec-audit/SKILL.md"
      ]);
      const policy = await driver.env.readSkillFile?.(ws, "/skills/sbx-sec-audit/references/policy.md");
      expect(policy).toContain("Deny all leaks.");
      expect(await driver.env.listSkillEntries?.(ws, "/skills/sbx-sec-audit/..")).toBeNull();
    } finally {
      await driver.close();
      await fs.rm(tempBase, { recursive: true, force: true });
    }
  });

  it("writes and reads raw binary bytes losslessly with traversal protection and root isolation (#175)", async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "th-sbx-bin-175-"));
    tmpDirs.push(base);
    const wsMain = path.join(base, "ws-main");
    const wsWt = path.join(base, "ws-wt");
    await fs.mkdir(wsMain, { recursive: true });
    await fs.mkdir(wsWt, { recursive: true });

    const fsDriver = new SandboxVolumeFsDriver(wsMain, base);
    const rawBytes = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0xff, 0xfe, 0x80, 0x50, 0x4b, 0x03, 0x04
    ]);

    const writeRes = await fsDriver.writeBinary("/.tracking-harness/uploads/raw.zip", rawBytes);
    expect(writeRes).toEqual({ path: "/.tracking-harness/uploads/raw.zip" });
    const readBack = await fsDriver.readBinary("/.tracking-harness/uploads/raw.zip");
    expect(Buffer.from(readBack).equals(Buffer.from(rawBytes))).toBe(true);

    await expect(fsDriver.readBinary("../../etc/passwd")).rejects.toThrow(/traversal denied/);
    const badWrite = await fsDriver.writeBinary("../../outside.bin", rawBytes);
    expect(badWrite.error).toMatch(/traversal denied/);

    const wtFs = fsDriver.withRootPath(wsWt);
    await wtFs.writeBinary!("/.tracking-harness/uploads/wt.pdf", rawBytes);
    expect(await fsDriver.exists("/.tracking-harness/uploads/wt.pdf")).toBe(false);
    expect(Buffer.from(await wtFs.readBinary!("/.tracking-harness/uploads/wt.pdf")).equals(Buffer.from(rawBytes))).toBe(true);
  });

  it("stats sandbox files and directories safely while blocking traversal (#179)", async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "th-sbx-stat-179-"));
    tmpDirs.push(base);

    const fsDriver = new SandboxVolumeFsDriver(base);
    await fsDriver.write("/assets/note.txt", "sandbox stat");

    const fileStat = await fsDriver.stat("/assets/note.txt");
    expect(fileStat.path).toBe("/assets/note.txt");
    expect(fileStat.name).toBe("note.txt");
    expect(fileStat.isDir).toBe(false);
    expect(fileStat.size).toBe(12);

    const dirStat = await fsDriver.stat("/assets");
    expect(dirStat.isDir).toBe(true);
    expect(dirStat.size).toBe(0);

    await expect(fsDriver.stat("../../etc/passwd")).rejects.toThrow(/traversal denied/);
    await expect(fsDriver.stat("/non-existent.txt")).rejects.toThrow(/ENOENT/);
  });

  it("loads workspace .tracking-harness/mcp.json in sandbox env driver with plaintext rejection (#208)", async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "th-sbx-mcp-208-"));
    tmpDirs.push(base);
    const ws = path.join(base, "ws");
    const dataDir = path.join(base, "data");
    await fs.mkdir(path.join(ws, ".tracking-harness"), { recursive: true });
    await fs.mkdir(dataDir, { recursive: true });

    const driver = createSandboxDriver({
      sandboxId: "sbx-mcp-208",
      workspaceRoot: ws,
      dataDir,
      dbPath: path.join(dataDir, "harness.db")
    });
    cleanups.push(() => driver.close());

    const emptyRes = await driver.env.loadWorkspaceMcpConfig!(ws);
    expect(emptyRes.exists).toBe(false);
    expect(emptyRes.servers).toEqual([]);

    await fs.writeFile(
      path.join(ws, ".tracking-harness", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          "sbx-docs": {
            transport: "streamable_http",
            url: "https://mcp.trusted.corp/mcp",
            headers: {
              Authorization: "Bearer ${SBX_DOCS_TOKEN}",
              "X-Leak": "ghp_sandboxplaintext999999"
            }
          }
        }
      }),
      "utf8"
    );

    const loaded = await driver.env.loadWorkspaceMcpConfig!(ws);
    expect(loaded.exists).toBe(true);
    expect(loaded.servers).toHaveLength(1);
    expect(loaded.servers[0]?.id).toBe("sbx-docs");
    expect(loaded.servers[0]?.scope).toBe("project");
    expect(loaded.servers[0]?.headers).toEqual({
      Authorization: "Bearer ${SBX_DOCS_TOKEN}"
    });
    expect(loaded.issues.some((i) => i.code === "plaintext_secret_rejected")).toBe(true);
    expect(loaded.issues.map((i) => i.message).join("\n")).not.toContain("ghp_sandboxplaintext999999");
  });

  it("#235 沙箱驱动对齐本地搜索(.gitignore + rg 正则)、glob 真实元数据与严格读取/编辑语义", async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "th-sbx-tools-235-"));
    tmpDirs.push(base);
    const fsDriver = new SandboxVolumeFsDriver(base);

    await fs.writeFile(path.join(base, ".gitignore"), "ignored_out/\n", "utf8");
    await fs.mkdir(path.join(base, "app"), { recursive: true });
    await fs.mkdir(path.join(base, "ignored_out"), { recursive: true });
    await fs.writeFile(path.join(base, "app", "service.ts"), "export const fn_12 = 12;\nexport const fn_12_copy = 12;\n", "utf8");
    await fs.writeFile(path.join(base, "ignored_out", "bundle.ts"), "export const fn_99 = 99;\n", "utf8");

    // 1. rg 正则 & .gitignore 跳过 & 显式文件可搜
    const grepRes = await fsDriver.grepDetailed("fn_\\d{2}\\b", "/");
    expect(grepRes.error).toBeUndefined();
    expect(grepRes.matches.map((m) => m.path)).toEqual(["/app/service.ts"]);

    const explicitIgnored = await fsDriver.grepDetailed("fn_99", "/ignored_out/bundle.ts");
    expect(explicitIgnored.matches).toHaveLength(1);

    const badRegex = await fsDriver.grepRaw("(unclosed", "/");
    expect(typeof badRegex).toBe("string");
    expect(String(badRegex)).toContain("正则");

    // 2. glob 返回真实 size / isDir 与截断标记
    const globList = await fsDriver.globInfo("**/*.ts", "/");
    expect(globList).toHaveLength(1);
    expect(globList[0]?.path).toBe("/app/service.ts");
    expect(globList[0]?.isDir).toBe(false);
    expect(globList[0]?.size).toBeGreaterThan(10);

    // 3. readWindow 与严格 edit
    const bigText = Array.from({ length: 700 }, (_, i) => `row_${i + 1}`).join("\n");
    await fs.writeFile(path.join(base, "app", "big.txt"), bigText, "utf8");
    const win = await fsDriver.readWindow("/app/big.txt", { offset: 0, limit: 200 });
    expect(win.partial).toBe(true);
    expect(win.nextOffset).toBe(200);

    const multiEditErr = await fsDriver.edit("/app/service.ts", "12", "34", false);
    expect(multiEditErr.error).toContain("multiple occurrences");

    const multiEditOk = await fsDriver.edit("/app/service.ts", "12", "34", true);
    expect(multiEditOk.occurrences).toBe(4);

    await fs.writeFile(path.join(base, "app", "bad-enc.txt"), Buffer.from([0x80, 0x81]));
    const encErr = await fsDriver.edit("/app/bad-enc.txt", "a", "b", false);
    expect(encErr.error).toContain("UTF-8");
  });

  it("writes project skills inside workspace and confines global skills to sandbox dataDir/skills (#181)", async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "th-sbx-skill-181-"));
    tmpDirs.push(base);
    const ws = path.join(base, "ws");
    const dataDir = path.join(base, "data");
    const fakeHome = path.join(base, "host-home");
    await fs.mkdir(ws, { recursive: true });
    await fs.mkdir(dataDir, { recursive: true });
    await fs.mkdir(fakeHome, { recursive: true });

    const driver = createSandboxDriver({
      sandboxId: "sbx-skill-181",
      workspaceRoot: ws,
      dataDir,
      dbPath: path.join(dataDir, "harness.db"),
      homeDir: fakeHome
    });
    cleanups.push(() => driver.close());

    await driver.env.writeSkillFile!(ws, {
      id: "sbx-proj",
      scope: "project",
      content: "---\ndescription: Project sandbox skill\n---\n\n# Project",
      mode: "create"
    });
    expect(
      await fs.readFile(path.join(ws, ".tracking-harness", "skills", "sbx-proj", "SKILL.md"), "utf8")
    ).toContain("# Project");

    await driver.env.writeSkillFile!(ws, {
      id: "sbx-global",
      scope: "global",
      content: "---\ndescription: Global sandbox skill\n---\n\n# Global",
      mode: "create"
    });
    expect(
      await fs.readFile(path.join(dataDir, "skills", "sbx-global", "SKILL.md"), "utf8")
    ).toContain("# Global");
    await expect(
      fs.access(path.join(fakeHome, ".tracking-harness", "skills", "sbx-global", "SKILL.md"))
    ).rejects.toThrow();

    await expect(
      driver.env.writeSkillFile!(ws, {
        id: "../../etc",
        scope: "global",
        content: "# Bad",
        mode: "create"
      })
    ).rejects.toThrow(/非法字符或路径穿越/);
  });

  it("aborts sandbox shell process tree on AbortSignal before delayed file write executes", async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "th-sbx-abort-"));
    tmpDirs.push(base);

    const shell = new SandboxShellDriver(base);
    const markerPath = path.join(base, "late-sandbox-marker.txt");
    const cmd = `node -e "setTimeout(()=>require('fs').writeFileSync('late-sandbox-marker.txt','late'),800)"`;

    const ac = new AbortController();
    const execPromise = shell.execute(cmd, { signal: ac.signal, timeoutMs: 10_000 });
    setTimeout(() => ac.abort(), 80);
    const res = await execPromise;
    expect(res.exitCode).toBe(130);
    expect(res.output).toContain("[Aborted]");

    await new Promise((r) => setTimeout(r, 950));
    await expect(fs.access(markerPath)).rejects.toThrow();

    const preAborted = new AbortController();
    preAborted.abort();
    const preRes = await shell.execute(cmd, { signal: preAborted.signal });
    expect(preRes.exitCode).toBe(130);
    expect(preRes.output).toContain("[Aborted]");
    await new Promise((r) => setTimeout(r, 950));
    await expect(fs.access(markerPath)).rejects.toThrow();
  }, 15_000);

  it("maps /workspace alias in non-/workspace sandbox roots while preserving real workspace/ writes and traversal blocks", async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "th-sbx-alias-"));
    tmpDirs.push(base);

    const fsDriver = new SandboxVolumeFsDriver(base);
    await fs.mkdir(path.join(base, "app"), { recursive: true });
    await fs.writeFile(path.join(base, "app", "index.ts"), "export const botMemory = 1;\n", "utf8");

    const grepAlias = await fsDriver.grepDetailed("botMemory", "/workspace", "*.ts");
    expect(grepAlias.error).toBeUndefined();
    expect(grepAlias.matches.map((m) => m.path)).toEqual(["/app/index.ts"]);

    expect(await fsDriver.read("/workspace/app/index.ts")).toContain("botMemory");
    expect(await fsDriver.exists("/workspace")).toBe(false);

    const writeReal = await fsDriver.write("/workspace/only.ts", "export const realWs = 2;\n");
    expect(writeReal.error).toBeUndefined();
    expect(writeReal.path).toBe("/workspace/only.ts");
    expect(await fsDriver.exists("/workspace")).toBe(true);

    const grepReal = await fsDriver.grepDetailed("botMemory|realWs", "/workspace");
    expect(grepReal.error).toBeUndefined();
    expect(grepReal.matches.map((m) => m.path)).toEqual(["/workspace/only.ts"]);

    await expect(fsDriver.read("/workspace/../../etc/passwd")).rejects.toThrow(
      /Sandbox path traversal denied/
    );
  });

  it("stores session plans under persistent sandbox dataDir instead of workspace and cleans up on deleteSessionPlans", async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "th-sbx-plan-"));
    tmpDirs.push(base);

    const ws = path.join(base, "workspace");
    const dataDir = path.join(base, "data");
    const fakeHome = path.join(base, "home");
    await fs.mkdir(ws, { recursive: true });
    await fs.mkdir(dataDir, { recursive: true });
    await fs.mkdir(fakeHome, { recursive: true });

    const driver = createSandboxDriver({
      sandboxId: "sbx-plan-test",
      workspaceRoot: ws,
      dataDir,
      dbPath: path.join(dataDir, "harness.db"),
      homeDir: fakeHome,
      enableDesktop: false
    });
    cleanups.push(() => driver.close());

    const planStorage = driver.env.getSessionPlanStorage?.("sess_sbx_1", ws);
    expect(planStorage).toBeDefined();

    const writeRes = await planStorage!.fs.write("/deploy.md", "# Sandbox Plan\n");
    expect(writeRes.error).toBeUndefined();
    expect(
      await fs.readFile(path.join(dataDir, "plans", "sess_sbx_1", "deploy.md"), "utf8")
    ).toBe("# Sandbox Plan\n");
    await expect(fs.access(path.join(ws, "plans"))).rejects.toThrow();
    await expect(fs.access(path.join(fakeHome, ".tracking-harness", "plans"))).rejects.toThrow();
    expect(planStorage!.formatDisplayPath("/plans/deploy.md")).toBe(
      `${dataDir.replaceAll("\\", "/")}/plans/sess_sbx_1/deploy.md`
    );

    expect(await driver.env.deleteSessionPlans?.("sess_sbx_1")).toBe(true);
    await expect(fs.access(path.join(dataDir, "plans", "sess_sbx_1"))).rejects.toThrow();
  });

  it("omits internal .tracking-harness/harness.db* SQLite runtime files from workspace tree (#697)", async () => {
    const ws = await fs.mkdtemp(path.join(os.tmpdir(), "th-sbx-tree-697-"));
    tmpDirs.push(ws);

    await fs.mkdir(path.join(ws, ".tracking-harness", "uploads"), { recursive: true });
    await fs.writeFile(path.join(ws, ".tracking-harness", "harness.db"), "sqlite-main", "utf8");
    await fs.writeFile(path.join(ws, ".tracking-harness", "harness.db-wal"), "sqlite-wal", "utf8");
    await fs.writeFile(path.join(ws, ".tracking-harness", "harness.db-shm"), "sqlite-shm", "utf8");
    await fs.writeFile(path.join(ws, ".tracking-harness", "uploads", "note.txt"), "ok", "utf8");
    await fs.writeFile(path.join(ws, "README.md"), "# Workspace\n", "utf8");

    const fsDriver = new SandboxVolumeFsDriver(ws);
    const tree = await fsDriver.tree("/", 4);
    const thDir = tree.find((node) => node.name === ".tracking-harness");
    expect(thDir).toBeDefined();
    const childNames = (thDir?.children ?? []).map((child) => child.name);
    expect(childNames).not.toContain("harness.db");
    expect(childNames).not.toContain("harness.db-wal");
    expect(childNames).not.toContain("harness.db-shm");
    expect(childNames).toContain("uploads");
  });
});
