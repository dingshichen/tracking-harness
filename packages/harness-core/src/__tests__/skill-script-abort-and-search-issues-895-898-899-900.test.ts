/**
 * Issues #895 / #898 / #899 / #900 回归测试：
 * - #895: Worker 与前台子代理（无 onExecute）取消 run_skill_script 后，AbortSignal 透传给 Shell 驱动，
 *         进程树被及时终止且不会继续写文件；启动前已取消时不启动进程；保留显式后台任务语义；
 * - #898: 无前导斜杠的 `skills/<id>/...` 若相对路径不存在，给出明确前导斜杠纠错提示；
 * - #899: 纯 Markdown Skill / 缺 description Skill / 完整头部 Skill 自动补齐元数据后，
 *         `grep` 命中行号与 `read_file` 分页行号完全一致且不改写磁盘；
 * - #900: 大型 Skill 指定子目录/单文件搜索直接从目标起步（不会被根 999 文件吃满配额），
 *         覆盖 999 / 1000 / 1001 文件及超深层目录截断提示，绝不将截断伪装成无匹配。
 *
 * @author ding.shichen
 */
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemorySaver } from "@langchain/langgraph";
import type {
  FileEntryInfo,
  IShellDriver,
  ShellExecuteOptions,
  ShellExecuteResult,
  SkillSummary
} from "@tracking-harness/protocol";
import {
  createHarnessCompositeBackend,
  type SkillsBackendSource
} from "../backends/driver-backend-adapter.js";
import { createEnhancedFilesystemMiddleware } from "../middleware/enhanced-filesystem.js";
import { prepareSkillScriptInvocation } from "../middleware/skill-script-runner.js";
import { DriverLangGraphStore } from "../backends/driver-store-adapter.js";
import { TestSandboxFsDriver } from "./helpers/real-sandbox-fs-helper.js";
import { createInMemoryDriver } from "./helpers/harness-core-helpers.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

/** 真实执行子进程并响应 AbortSignal 杀进程的测试 Shell 驱动（镜像 LocalShellDriver 契约）。 */
class RealAbortableShellDriver implements IShellDriver {
  readonly id = "real-abortable-shell";
  readonly calls: Array<{ command: string; options: ShellExecuteOptions }> = [];

  constructor(private readonly defaultCwd: string) {}

  async execute(command: string, options: ShellExecuteOptions = {}): Promise<ShellExecuteResult> {
    this.calls.push({ command, options });
    if (options.signal?.aborted) {
      return { output: "[Aborted]", exitCode: 130, truncated: false };
    }
    const cwd = options.cwd ?? this.defaultCwd;
    const child = options.argv
      ? spawn(options.argv.file, [...options.argv.args], {
          cwd,
          shell: false,
          env: { ...process.env, ...options.env },
          windowsHide: true
        })
      : spawn(command, {
          cwd,
          shell: true,
          env: { ...process.env, ...options.env },
          windowsHide: true
        });

    return new Promise((resolve) => {
      let output = "";
      let settled = false;
      child.stdout?.on("data", (buf: Buffer) => {
        output += buf.toString("utf8");
      });
      child.stderr?.on("data", (buf: Buffer) => {
        output += buf.toString("utf8");
      });
      const onAbort = () => {
        if (settled) return;
        settled = true;
        try {
          child.kill("SIGKILL");
        } catch {
          // 忽略已退出进程
        }
        resolve({ output: `${output}\n[Aborted]`, exitCode: 130, truncated: false });
      };
      options.signal?.addEventListener("abort", onAbort, { once: true });
      child.on("close", (code) => {
        if (settled) return;
        settled = true;
        options.signal?.removeEventListener("abort", onAbort);
        resolve({ output, exitCode: code, truncated: false });
      });
      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        options.signal?.removeEventListener("abort", onAbort);
        resolve({ output: err.message, exitCode: 1, truncated: false });
      });
    });
  }
}

async function waitUntilExists(filePath: string, timeoutMs = 4_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await fs.access(filePath);
      return true;
    } catch {
      await new Promise((r) => setTimeout(r, 25));
    }
  }
  return false;
}

describe("Issue #895: run_skill_script 直接执行分支传播 AbortSignal 并阻止取消后继续写文件", () => {
  it("propagates signal to shell driver, kills delayed-write script on abort, blocks pre-aborted runs, and preserves explicit background semantics", async () => {
    const ws = await makeTempDir("th-895-ws-");
    const skillDir = await makeTempDir("th-895-skill-");
    const scriptAbs = path.join(skillDir, "example.mjs");
    await fs.writeFile(
      scriptAbs,
      [
        "import fs from 'node:fs';",
        "import path from 'node:path';",
        "fs.writeFileSync(path.join(process.cwd(), 'started'), 'ok', 'utf8');",
        "setTimeout(() => {",
        "  fs.writeFileSync(path.join(process.cwd(), 'late'), 'should-not-exist', 'utf8');",
        "}, 500);"
      ].join("\n"),
      "utf8"
    );

    const fsDriver = new TestSandboxFsDriver(ws);
    const shellDriver = new RealAbortableShellDriver(ws);
    const memDriver = createInMemoryDriver();
    const storeAdapter = new DriverLangGraphStore(memDriver.persistence.kvStore);
    const backend = createHarnessCompositeBackend(fsDriver, shellDriver, storeAdapter);

    const resolver = async (skillId: string, scriptPath: string) => {
      if (skillId === "demo" && scriptPath === "example.mjs") {
        return {
          skillId: "demo",
          scope: "project" as const,
          skillRootAbs: skillDir,
          realSkillRootAbs: skillDir,
          fileAbs: scriptAbs,
          relativePath: "example.mjs",
          virtualPath: "/skills/demo/example.mjs"
        };
      }
      return null;
    };

    const mw = createEnhancedFilesystemMiddleware({
      backend,
      permissions: [],
      skillScriptResolver: resolver
    });
    const runTool = (
      (mw.tools ?? []) as unknown as Array<{
        name: string;
        invoke: (input: Record<string, unknown>, config?: { signal?: AbortSignal }) => Promise<unknown>;
      }>
    ).find((t) => t.name === "run_skill_script")!;

    // 1. 正在运行的延迟写文件脚本被取消后，抛出 AbortError，Shell 收到 signal，且 850ms 后 late 文件不会出现
    const ctl = new AbortController();
    const runPromise = runTool.invoke(
      { skill_id: "demo", script_path: "example.mjs" },
      { signal: ctl.signal }
    );

    const startedPath = path.join(ws, "started");
    const latePath = path.join(ws, "late");
    expect(await waitUntilExists(startedPath, 4_000)).toBe(true);
    await expect(fs.access(latePath)).rejects.toThrow();

    ctl.abort();
    await expect(runPromise).rejects.toMatchObject({ name: "AbortError" });
    expect(shellDriver.calls).toHaveLength(1);
    expect(shellDriver.calls[0]?.options.signal).toBe(ctl.signal);

    await new Promise((r) => setTimeout(r, 850));
    await expect(fs.access(latePath)).rejects.toThrow();

    // 2. 启动前已取消的 signal 应在解析后、调用 Shell 驱动前即中止
    const preCtl = new AbortController();
    preCtl.abort();
    await expect(
      runTool.invoke({ skill_id: "demo", script_path: "example.mjs" }, { signal: preCtl.signal })
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(shellDriver.calls).toHaveLength(1);

    // 3. 显式后台任务（onExecute + run_in_background: true）保持原有后台语义不受影响
    let bgCalled = false;
    const bgMw = createEnhancedFilesystemMiddleware({
      backend,
      permissions: [],
      skillScriptResolver: resolver,
      onExecute: async (execInput) => {
        bgCalled = Boolean(execInput.runInBackground);
        return {
          mode: "background",
          task: {
            taskId: "bg-demo-1",
            sessionId: "sess-1",
            kind: "shell",
            label: execInput.label ?? "demo/example.mjs",
            status: "running",
            startedAt: new Date().toISOString()
          }
        };
      }
    });
    const bgRunTool = (
      (bgMw.tools ?? []) as unknown as Array<{
        name: string;
        invoke: (input: Record<string, unknown>, config?: { signal?: AbortSignal }) => Promise<unknown>;
      }>
    ).find((t) => t.name === "run_skill_script")!;
    const bgOut = String(
      await bgRunTool.invoke({
        skill_id: "demo",
        script_path: "example.mjs",
        run_in_background: true
      })
    );
    expect(bgCalled).toBe(true);
    expect(JSON.parse(bgOut)).toMatchObject({
      task_id: "bg-demo-1",
      status: "running",
      skill_id: "demo",
      script_path: "example.mjs"
    });
  });
});

describe("Issue #898: prepareSkillScriptInvocation 对无前导斜杠虚拟写法的清晰报错", () => {
  it("explains leading-slash virtual path requirement when unprefixed skills/<id>/... does not match a relative file", async () => {
    const res = await prepareSkillScriptInvocation({
      skillId: "demo",
      scriptPath: "skills/demo/scripts/only-top.js",
      resolver: async () => null
    });
    expect("error" in res).toBe(true);
    if ("error" in res) {
      expect(res.error).toContain("/skills/demo/scripts/only-top.js");
      expect(res.error).toContain("scripts/only-top.js");
    }
  });
});

function readToolOutputText(output: unknown): string {
  if (typeof output === "string") return output;
  if (Array.isArray(output)) {
    return output.map((part) => readToolOutputText(part)).join("\n");
  }
  if (output && typeof output === "object") {
    if ("text" in output && typeof (output as { text?: unknown }).text === "string") {
      return (output as { text: string }).text;
    }
    if ("update" in output) {
      const msgs = (output as { update?: { messages?: unknown[] } }).update?.messages;
      if (Array.isArray(msgs) && msgs.length > 0) {
        return msgs.map((m) => readToolOutputText(m)).join("\n");
      }
    }
    if ("content" in output) {
      return readToolOutputText((output as { content: unknown }).content);
    }
  }
  return String(output ?? "");
}

describe("Issue #899: 纯 Markdown Skill 自动补齐元数据后 grep 行号与 read_file 分页一致", () => {
  async function verifyGrepReadAlignment(skillContent: string, marker: string) {
    const memDriver = createInMemoryDriver();
    const storeAdapter = new DriverLangGraphStore(memDriver.persistence.kvStore);
    const skillSummary: SkillSummary = {
      id: "demo",
      name: "demo",
      description: "Demo skill description",
      path: "/skills/demo/SKILL.md",
      scope: "project",
      enabled: true,
      tokensEstimate: 32
    };
    const rawStore = { "/demo/SKILL.md": skillContent };
    const skillsSource: SkillsBackendSource = {
      listSkills: async () => [skillSummary],
      readSkillFile: async (rel) => rawStore[rel as keyof typeof rawStore] ?? null
    };
    const backend = createHarnessCompositeBackend(
      memDriver.fs,
      memDriver.shell,
      storeAdapter,
      skillsSource
    );
    const mw = createEnhancedFilesystemMiddleware({ backend, permissions: [] });
    const tools = (mw.tools ?? []) as unknown as Array<{
      name: string;
      invoke: (input: Record<string, unknown>) => Promise<unknown>;
    }>;
    const grepTool = tools.find((t) => t.name === "grep")!;
    const readTool = tools.find((t) => t.name === "read_file")!;

    const grepOut = String(
      await grepTool.invoke({ path: "/skills/demo/SKILL.md", pattern: marker })
    );
    const match = grepOut.match(/\/skills\/demo\/SKILL\.md:(\d+):\s*(.+)/);
    expect(match).not.toBeNull();
    const hitLine = Number(match![1]);
    expect(match![2]).toContain(marker);

    // 按 grep 命中行精确分页读取 1 行，必须精准落在同一行
    const readOut = readToolOutputText(
      await readTool.invoke({
        file_path: "/skills/demo/SKILL.md",
        offset: hitLine - 1,
        limit: 1
      })
    );
    expect(readOut).toContain(`${hitLine}\t${marker}`);
    // 原文未被修改
    expect(rawStore["/demo/SKILL.md"]).toBe(skillContent);
  }

  it("aligns grep line numbers and read_file lines for frontmatter-less, partial-frontmatter, and complete-frontmatter SKILL.md", async () => {
    await verifyGrepReadAlignment("# Demo\nLOOK_HERE\n", "LOOK_HERE");
    await verifyGrepReadAlignment("---\nname: demo\n---\n# Demo\nLOOK_MISSING_DESC\n", "LOOK_MISSING_DESC");
    await verifyGrepReadAlignment(
      "---\nname: demo\ndescription: full\n---\n# Demo\nLOOK_COMPLETE\n",
      "LOOK_COMPLETE"
    );
  });
});

describe("Issue #900: 大型 Skill 子目录精准起步与 999/1000/1001/深层目录截断提示", () => {
  function buildSyntheticLargeSkillBackend(opts: {
    rootTextCount: number;
    includeScriptsDemo?: boolean;
    deepDirDepth?: number;
  }) {
    const memDriver = createInMemoryDriver();
    const storeAdapter = new DriverLangGraphStore(memDriver.persistence.kvStore);
    const skillSummary: SkillSummary = {
      id: "demo",
      name: "demo",
      description: "Large skill",
      path: "/skills/demo/SKILL.md",
      scope: "project",
      enabled: true,
      tokensEstimate: 64
    };

    const entriesByDir = new Map<string, FileEntryInfo[]>();
    const filesByPath = new Map<string, string>();

    const rootEntries: FileEntryInfo[] = [];
    if (opts.includeScriptsDemo) {
      rootEntries.push({
        path: "/demo/scripts/",
        name: "scripts",
        isDir: true,
        size: 0
      });
      entriesByDir.set("/demo/scripts", [
        { path: "/demo/scripts/demo.js", name: "demo.js", isDir: false, size: 12 }
      ]);
      filesByPath.set("/demo/scripts/demo.js", "const key=1;\n");
    }

    if (opts.deepDirDepth && opts.deepDirDepth > 0) {
      rootEntries.push({
        path: "/demo/d1/",
        name: "d1",
        isDir: true,
        size: 0
      });
      let cur = "/demo/d1";
      for (let d = 2; d <= opts.deepDirDepth; d += 1) {
        const next = `${cur}/d${d}`;
        entriesByDir.set(cur, [{ path: `${next}/`, name: `d${d}`, isDir: true, size: 0 }]);
        cur = next;
      }
      entriesByDir.set(cur, [
        { path: `${cur}/deep-secret.js`, name: "deep-secret.js", isDir: false, size: 16 }
      ]);
      filesByPath.set(`${cur}/deep-secret.js`, "const deepHit = 42;\n");
    }

    for (let i = 1; i <= opts.rootTextCount; i += 1) {
      const name = `f${String(i).padStart(4, "0")}.txt`;
      const p = `/demo/${name}`;
      rootEntries.push({ path: p, name, isDir: false, size: 8 });
      filesByPath.set(p, i === opts.rootTextCount ? "LAST_FILE_TOKEN\n" : "plain\n");
    }

    rootEntries.push({ path: "/demo/SKILL.md", name: "SKILL.md", isDir: false, size: 12 });
    filesByPath.set("/demo/SKILL.md", "---\nname: demo\ndescription: large\n---\n# Demo\n");
    entriesByDir.set("/demo", rootEntries);

    const skillsSource: SkillsBackendSource = {
      listSkills: async () => [skillSummary],
      listSkillEntries: async (rel) => entriesByDir.get(rel.replace(/\/+$/, "")) ?? null,
      readSkillFile: async (rel) => filesByPath.get(rel) ?? null
    };
    const backend = createHarnessCompositeBackend(
      memDriver.fs,
      memDriver.shell,
      storeAdapter,
      skillsSource
    );
    const mw = createEnhancedFilesystemMiddleware({ backend, permissions: [] });
    const tools = (mw.tools ?? []) as unknown as Array<{
      name: string;
      invoke: (input: Record<string, unknown>) => Promise<unknown>;
    }>;
    return {
      lsTool: tools.find((t) => t.name === "ls")!,
      readTool: tools.find((t) => t.name === "read_file")!,
      globTool: tools.find((t) => t.name === "glob")!,
      grepTool: tools.find((t) => t.name === "grep")!
    };
  }

  it("starts glob/grep directly from targeted /skills/demo/scripts even when root has 999+ files", async () => {
    const { lsTool, readTool, globTool, grepTool } = buildSyntheticLargeSkillBackend({
      rootTextCount: 999,
      includeScriptsDemo: true
    });

    const lsOut = String(await lsTool.invoke({ path: "/skills/demo/scripts" }));
    expect(lsOut).toContain("demo.js");

    const readOut = readToolOutputText(
      await readTool.invoke({ file_path: "/skills/demo/scripts/demo.js" })
    );
    expect(readOut).toContain("const key=1;");

    const globOut = String(
      await globTool.invoke({ path: "/skills/demo/scripts", pattern: "*.js" })
    );
    expect(globOut).toContain("/skills/demo/scripts/demo.js");
    expect(globOut).not.toContain("TRUNCATED");

    const grepOut = String(
      await grepTool.invoke({ path: "/skills/demo/scripts", pattern: "key" })
    );
    expect(grepOut).toContain("/skills/demo/scripts/demo.js:1: const key=1;");
    expect(grepOut).not.toContain("truncated");
  });

  it("distinguishes 999 / 1000 / 1001 total files accurately and reports truncation on 1001+ files and deep directories", async () => {
    // 998 txt + 1 SKILL.md = 999 files -> 不截断
    const s999 = buildSyntheticLargeSkillBackend({ rootTextCount: 998 });
    const glob999 = String(await s999.globTool.invoke({ path: "/skills/demo", pattern: "*.md" }));
    expect(glob999).toContain("/skills/demo/SKILL.md");
    expect(glob999).not.toContain("TRUNCATED");
    const grep999 = String(await s999.grepTool.invoke({ path: "/skills/demo", pattern: "LAST_FILE_TOKEN" }));
    expect(grep999).toContain("f0998.txt");
    expect(grep999).not.toContain("truncated");

    // 999 txt + 1 SKILL.md = 1000 files -> 恰好 1000，不误报截断
    const s1000 = buildSyntheticLargeSkillBackend({ rootTextCount: 999 });
    const glob1000 = String(await s1000.globTool.invoke({ path: "/skills/demo", pattern: "*.md" }));
    expect(glob1000).toContain("/skills/demo/SKILL.md");
    expect(glob1000).not.toContain("TRUNCATED");
    const grep1000 = String(await s1000.grepTool.invoke({ path: "/skills/demo", pattern: "NO_SUCH_TOKEN" }));
    expect(grep1000).toContain("No matches found");
    expect(grep1000).not.toContain("truncated");

    // 1000 txt + 1 SKILL.md = 1001 files -> 触达 1000 上限，即使 0 匹配也必须明确提示截断
    const s1001 = buildSyntheticLargeSkillBackend({ rootTextCount: 1000 });
    const glob1001 = String(await s1001.globTool.invoke({ path: "/skills/demo", pattern: "*.md" }));
    expect(glob1001).toContain("TRUNCATED");
    const grep1001 = String(await s1001.grepTool.invoke({ path: "/skills/demo", pattern: "NO_SUCH_TOKEN" }));
    expect(grep1001.toLowerCase()).toContain("truncated");

    // 深层目录（14 层 > 12 层深度上限）：从根搜索提示截断，直接指定深层子目录精确命中
    const sDeep = buildSyntheticLargeSkillBackend({ rootTextCount: 2, deepDirDepth: 14 });
    const globDeepRoot = String(
      await sDeep.globTool.invoke({ path: "/skills/demo", pattern: "*.js" })
    );
    expect(globDeepRoot).toContain("TRUNCATED");
    const grepDeepRoot = String(
      await sDeep.grepTool.invoke({ path: "/skills/demo", pattern: "deepHit" })
    );
    expect(grepDeepRoot.toLowerCase()).toContain("truncated");

    const deepTargetPath = "/skills/demo/" + Array.from({ length: 14 }, (_, i) => `d${i + 1}`).join("/");
    const globDeepDirect = String(
      await sDeep.globTool.invoke({ path: deepTargetPath, pattern: "*.js" })
    );
    expect(globDeepDirect).toContain("deep-secret.js");
    expect(globDeepDirect).not.toContain("TRUNCATED");
    const grepDeepDirect = String(
      await sDeep.grepTool.invoke({ path: deepTargetPath, pattern: "deepHit" })
    );
    expect(grepDeepDirect).toContain("deep-secret.js:1: const deepHit = 42;");
  });
});

// 避免 MemorySaver 未使用告警（确保后续扩展可用）
void MemorySaver;
