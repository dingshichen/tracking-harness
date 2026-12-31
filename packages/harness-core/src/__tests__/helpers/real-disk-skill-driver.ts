/**
 * 供 `harness-core` 测试使用的轻量真实磁盘驱动夹具（不反向依赖 `driver-local` / `driver-sandbox`），
 * 完整支持真实磁盘工作区隔离、项目级优先于全局级的 Skill 目录解析，以及基于 `child_process.spawn` 的真实脚本执行（支持 `options.argv` 与 `options.env`）。
 *
 * @author ding.shichen
 */
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import type {
  AssetScope,
  FileEntryInfo,
  GrepMatch,
  IEnvMetadataDriver,
  IFileSystemDriver,
  IHarnessDriver,
  IShellDriver,
  ResolvedSkillFile,
  ResolvedSkillRoot,
  ShellExecuteOptions,
  ShellExecuteResult,
  SkillSummary
} from "@tracking-harness/protocol";
import { createInMemoryDriver } from "./harness-core-helpers.js";

function isInsideRoot(rootAbs: string, candidateAbs: string): boolean {
  const isWin = process.platform === "win32";
  const r = isWin ? path.resolve(rootAbs).toLowerCase() : path.resolve(rootAbs);
  const c = isWin ? path.resolve(candidateAbs).toLowerCase() : path.resolve(candidateAbs);
  const prefix = r.endsWith(path.sep) ? r : `${r}${path.sep}`;
  return c === r || c.startsWith(prefix);
}

function resolveWorkspaceTarget(workspaceRoot: string, targetPath: string): {
  abs: string;
  relPosix: string;
} {
  const rootAbs = path.resolve(workspaceRoot);
  const trimmed = targetPath.trim();
  const slashed = trimmed.replaceAll("\\", "/");
  const isWin = process.platform === "win32";
  const unprefixed =
    isWin && /^\/+[A-Za-z]:(?:\/|$)/.test(slashed) ? slashed.replace(/^\/+/, "") : slashed;

  let candidate: string;
  if (isWin && /^[A-Za-z]:(?:\/|$)/.test(unprefixed)) {
    candidate = path.resolve(unprefixed);
  } else {
    const rootPosix = rootAbs.replaceAll("\\", "/").replace(/\/+$/, "") || "/";
    const rootCmp = isWin ? rootPosix.toLowerCase() : rootPosix;
    const inputCmp = isWin ? unprefixed.toLowerCase() : unprefixed;
    if (inputCmp === rootCmp || inputCmp.startsWith(`${rootCmp}/`)) {
      candidate = path.resolve(unprefixed);
    } else {
      candidate = path.resolve(rootAbs, unprefixed.replace(/^\/+/, ""));
    }
  }

  if (!isInsideRoot(rootAbs, candidate)) {
    throw new Error(`Path traversal denied outside workspace root: ${targetPath}`);
  }
  const rel = path.relative(rootAbs, candidate).replaceAll("\\", "/");
  return { abs: candidate, relPosix: rel ? `/${rel}` : "/" };
}

async function collectFilesRecursively(
  rootAbs: string,
  dirAbs: string,
  out: Array<{ abs: string; relPosix: string; size: number }>
): Promise<void> {
  const entries = await fs.readdir(dirAbs, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const childAbs = path.join(dirAbs, entry.name);
    if (entry.isDirectory()) {
      await collectFilesRecursively(rootAbs, childAbs, out);
    } else if (entry.isFile()) {
      const st = await fs.stat(childAbs).catch(() => null);
      const rel = path.relative(rootAbs, childAbs).replaceAll("\\", "/");
      out.push({ abs: childAbs, relPosix: `/${rel}`, size: st?.size ?? 0 });
    }
  }
}

function createDiskFsDriver(rootDir: string): IFileSystemDriver {
  let rootPath = path.resolve(rootDir);
  const driver: IFileSystemDriver = {
    id: "test-disk-fs",
    getRootPath: () => rootPath,
    setRootPath: async (nextRoot) => {
      rootPath = path.resolve(nextRoot);
    },
    withRootPath: (nextRoot) => createDiskFsDriver(nextRoot),
    lsInfo: async (dirPath) => {
      const { abs, relPosix } = resolveWorkspaceTarget(rootPath, dirPath || "/");
      const entries = await fs.readdir(abs, { withFileTypes: true });
      const base = relPosix === "/" ? "" : relPosix;
      const out: FileEntryInfo[] = [];
      for (const entry of entries) {
        const childAbs = path.join(abs, entry.name);
        const st = await fs.stat(childAbs).catch(() => null);
        const isDir = st ? st.isDirectory() : entry.isDirectory();
        out.push({
          path: `${base}/${entry.name}${isDir ? "/" : ""}`,
          name: entry.name,
          isDir,
          size: st?.size ?? 0,
          modifiedAt: st?.mtime.toISOString()
        });
      }
      return out;
    },
    read: async (filePath, offset = 0, limit = 500) => {
      const { abs } = resolveWorkspaceTarget(rootPath, filePath);
      const text = await fs.readFile(abs, "utf8");
      return text.split(/\r?\n/).slice(offset, offset + limit).join("\n");
    },
    readRaw: async (filePath) => {
      const { abs } = resolveWorkspaceTarget(rootPath, filePath);
      const [text, st] = await Promise.all([fs.readFile(abs, "utf8"), fs.stat(abs)]);
      return {
        content: text.split(/\r?\n/),
        createdAt: st.birthtime.toISOString(),
        modifiedAt: st.mtime.toISOString()
      };
    },
    write: async (filePath, content) => {
      try {
        const { abs, relPosix } = resolveWorkspaceTarget(rootPath, filePath);
        await fs.mkdir(path.dirname(abs), { recursive: true });
        await fs.writeFile(abs, content, "utf8");
        return { path: relPosix };
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
      }
    },
    edit: async (filePath, oldString, newString, replaceAll = false) => {
      try {
        const { abs, relPosix } = resolveWorkspaceTarget(rootPath, filePath);
        const prev = await fs.readFile(abs, "utf8");
        if (!prev.includes(oldString)) return { error: "old_string not found" };
        const next = replaceAll
          ? prev.split(oldString).join(newString)
          : prev.replace(oldString, newString);
        await fs.writeFile(abs, next, "utf8");
        return { path: relPosix, occurrences: 1 };
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
      }
    },
    globInfo: async (_pattern, dirPath = "/") => {
      const { abs } = resolveWorkspaceTarget(rootPath, dirPath);
      const collected: Array<{ abs: string; relPosix: string; size: number }> = [];
      await collectFilesRecursively(rootPath, abs, collected);
      return collected.map((item) => ({
        path: item.relPosix,
        name: path.basename(item.abs),
        isDir: false,
        size: item.size
      }));
    },
    grepRaw: async (pattern, dirPath = "/") => {
      const { abs } = resolveWorkspaceTarget(rootPath, dirPath || "/");
      const st = await fs.stat(abs);
      const files: Array<{ abs: string; relPosix: string; size: number }> = [];
      if (st.isFile()) {
        const rel = path.relative(rootPath, abs).replaceAll("\\", "/");
        files.push({ abs, relPosix: `/${rel}`, size: st.size });
      } else {
        await collectFilesRecursively(rootPath, abs, files);
      }
      const regex = new RegExp(pattern);
      const matches: GrepMatch[] = [];
      for (const f of files) {
        const body = await fs.readFile(f.abs, "utf8").catch(() => "");
        body.split(/\r?\n/).forEach((line, idx) => {
          if (regex.test(line)) {
            matches.push({ path: f.relPosix, line: idx + 1, text: line });
          }
        });
      }
      return matches;
    },
    exists: async (filePath) => {
      try {
        const { abs } = resolveWorkspaceTarget(rootPath, filePath);
        await fs.access(abs);
        return true;
      } catch {
        return false;
      }
    },
    delete: async (filePath) => {
      try {
        const { abs, relPosix } = resolveWorkspaceTarget(rootPath, filePath);
        await fs.unlink(abs);
        return { path: relPosix };
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
      }
    },
    tree: async () => []
  };
  return driver;
}

function createDiskShellDriver(defaultCwd: string): IShellDriver {
  return {
    id: "test-disk-shell",
    execute: (command: string, options: ShellExecuteOptions = {}): Promise<ShellExecuteResult> =>
      new Promise((resolve) => {
        const cwd = options.cwd ?? defaultCwd;
        const env = { ...process.env, ...options.env };
        const child = options.argv
          ? spawn(options.argv.file, [...options.argv.args], {
              cwd,
              shell: false,
              env,
              windowsHide: true
            })
          : spawn(command, {
              cwd,
              shell: true,
              env,
              windowsHide: true
            });
        let output = "";
        child.stdout?.on("data", (d: Buffer) => {
          const text = d.toString("utf8");
          output += text;
          options.onOutput?.("stdout", text);
        });
        child.stderr?.on("data", (d: Buffer) => {
          const text = d.toString("utf8");
          output += text;
          options.onOutput?.("stderr", text);
        });
        child.on("close", (code) => {
          resolve({ output, exitCode: code, truncated: false });
        });
        child.on("error", (err) => {
          resolve({ output: `${output}\n${err.message}`, exitCode: 1, truncated: false });
        });
      })
  };
}

/**
 * 构建真实磁盘工作区 + 真实项目/全局 Skill 目录 + 真实 Shell 执行的测试驱动（模拟沙箱布局）。
 *
 * @author ding.shichen
 */
export async function createRealDiskSkillTestDriver(rootDir: string): Promise<{
  driver: IHarnessDriver;
  workspaceDir: string;
  dataDir: string;
  homeDir: string;
}> {
  const workspaceDir = path.join(rootDir, "workspace");
  const dataDir = path.join(rootDir, "data");
  const homeDir = path.join(rootDir, "home");
  await fs.mkdir(workspaceDir, { recursive: true });
  await fs.mkdir(path.join(dataDir, "skills"), { recursive: true });
  await fs.mkdir(homeDir, { recursive: true });

  const baseMem = createInMemoryDriver();
  const fsDriver = createDiskFsDriver(workspaceDir);
  const shellDriver = createDiskShellDriver(workspaceDir);

  const getScopedSkillDirs = (wsRoot: string): Array<{ dir: string; scope: AssetScope }> => [
    { dir: path.join(wsRoot, ".tracking-harness", "skills"), scope: "project" },
    { dir: path.join(wsRoot, ".agents", "skills"), scope: "project" },
    { dir: path.join(dataDir, "skills"), scope: "global" },
    { dir: path.join(homeDir, ".tracking-harness", "skills"), scope: "global" }
  ];

  const listResolvedSkillRoots = async (wsRoot: string): Promise<ResolvedSkillRoot[]> => {
    const out: ResolvedSkillRoot[] = [];
    const seen = new Set<string>();
    for (const { dir, scope } of getScopedSkillDirs(wsRoot)) {
      const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (!entry.isDirectory() || seen.has(entry.name)) continue;
        const skillRootAbs = path.resolve(dir, entry.name);
        const skillMd = path.join(skillRootAbs, "SKILL.md");
        const st = await fs.stat(skillMd).catch(() => null);
        if (!st?.isFile()) continue;
        const realSkillRootAbs = await fs.realpath(skillRootAbs).catch(() => skillRootAbs);
        seen.add(entry.name);
        out.push({ skillId: entry.name, scope, skillRootAbs, realSkillRootAbs });
      }
    }
    return out;
  };

  const resolveSkillFilePath = async (
    wsRoot: string,
    skillId: string,
    relativePath: string
  ): Promise<ResolvedSkillFile | null> => {
    const cleanId = skillId.trim().replace(/^\/+/, "").replace(/\/+$/, "").replace(/^skills\//, "");
    const roots = await listResolvedSkillRoots(wsRoot);
    const root = roots.find((r) => r.skillId === cleanId);
    if (!root) return null;
    let sub = relativePath.trim().replace(/^\/+/, "");
    if (sub.startsWith(`skills/${cleanId}/`)) {
      sub = sub.slice(`skills/${cleanId}/`.length);
    }
    const segs = sub.split("/").filter(Boolean);
    if (segs.length === 0 || segs.some((s) => s === "." || s === "..")) return null;
    const candidate = path.resolve(root.skillRootAbs, ...segs);
    if (!isInsideRoot(root.skillRootAbs, candidate)) return null;
    const realFile = await fs.realpath(candidate).catch(() => null);
    if (!realFile || !isInsideRoot(root.realSkillRootAbs, realFile)) return null;
    const st = await fs.stat(realFile).catch(() => null);
    if (!st?.isFile()) return null;
    const relPosix = segs.join("/");
    return {
      ...root,
      fileAbs: realFile,
      relativePath: relPosix,
      virtualPath: `/skills/${cleanId}/${relPosix}`
    };
  };

  const env: IEnvMetadataDriver = {
    ...baseMem.env,
    getEnvironmentInfo: async (activeRoot) => ({
      hostLabel: "Test Sandbox",
      mode: "sandbox",
      platform: process.platform,
      workspaceRoots: [path.resolve(activeRoot)],
      activeRoot: path.resolve(activeRoot),
      isGitRepo: false,
      vncAvailable: false
    }),
    listSkills: async (wsRoot): Promise<SkillSummary[]> => {
      const roots = await listResolvedSkillRoots(wsRoot);
      const skills: SkillSummary[] = [];
      for (const r of roots) {
        const body = await fs.readFile(path.join(r.skillRootAbs, "SKILL.md"), "utf8");
        skills.push({
          id: r.skillId,
          name: r.skillId,
          description: `Skill ${r.skillId}`,
          path: `/skills/${r.skillId}/SKILL.md`,
          scope: r.scope,
          enabled: true,
          tokensEstimate: Math.ceil(body.length / 4)
        });
      }
      return skills;
    },
    listSkillEntries: async (wsRoot, relPath) => {
      const trimmed = relPath.replace(/^\/+/, "").replace(/^skills\//, "");
      const segs = trimmed.split("/").filter(Boolean);
      const skillId = segs[0];
      if (!skillId) return null;
      const roots = await listResolvedSkillRoots(wsRoot);
      const root = roots.find((r) => r.skillId === skillId);
      if (!root) return null;
      const subSegs = segs.slice(1);
      const targetDir = path.resolve(root.skillRootAbs, ...subSegs);
      if (!isInsideRoot(root.skillRootAbs, targetDir)) return null;
      const entries = await fs.readdir(targetDir, { withFileTypes: true }).catch(() => null);
      if (!entries) return null;
      const prefix = subSegs.length > 0 ? `/${skillId}/${subSegs.join("/")}` : `/${skillId}`;
      return entries.map((e) => ({
        path: `${prefix}/${e.name}${e.isDirectory() ? "/" : ""}`,
        name: e.name,
        isDir: e.isDirectory(),
        size: 0
      }));
    },
    readSkillFile: async (wsRoot, relPath) => {
      const trimmed = relPath.replace(/^\/+/, "").replace(/^skills\//, "");
      const segs = trimmed.split("/").filter(Boolean);
      if (segs.length < 2) return null;
      const resolved = await resolveSkillFilePath(wsRoot, segs[0]!, segs.slice(1).join("/"));
      if (!resolved) return null;
      return fs.readFile(resolved.fileAbs, "utf8");
    },
    listResolvedSkillRoots,
    resolveSkillFilePath
  };

  const driver: IHarnessDriver = {
    mode: "sandbox",
    fs: fsDriver,
    shell: shellDriver,
    persistence: baseMem.persistence,
    env,
    close: async () => {
      await baseMem.close();
    }
  };
  return { driver, workspaceDir, dataDir, homeDir };
}
