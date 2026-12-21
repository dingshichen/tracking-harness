/**
 * 工作区安全路径解析器：
 * 1) 兼容模型按沙箱惯例传入的 `/workspace`、`/workspace/...` 虚拟挂载别名（仅在根下无真实 `workspace` 条目且允许别名时映射至工作区根）；
 * 2) 兼容被前置 POSIX 归一化加上前导斜杠的 Windows 盘符路径（如 `/D:/repo/...`）；
 * 3) 修复 `startsWith(rootPath)` 缺少路径分隔边界校验导致同前缀虚拟路径被误判越界的问题；
 * 4) 保持对工作区外绝对路径与 `..` 逃逸的严格拦截。
 *
 * @author ding.shichen
 */
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

export interface ResolvedWorkspacePath {
  abs: string;
  relPosix: string;
}

export interface ResolveWorkspacePathOptions {
  traversalErrorPrefix?: string;
  allowWorkspaceAlias?: boolean;
}

function isPathInsideRoot(rootPath: string, candidatePath: string): boolean {
  const isWin = process.platform === "win32";
  const rootNorm = isWin ? rootPath.toLowerCase() : rootPath;
  const candNorm = isWin ? candidatePath.toLowerCase() : candidatePath;
  const rootPrefix = rootNorm.endsWith(path.sep) ? rootNorm : `${rootNorm}${path.sep}`;
  return candNorm === rootNorm || candNorm.startsWith(rootPrefix);
}

/**
 * 异步校验目标路径及其所有已存在祖先目录的真实路径（`fs.realpath`）均严格位于工作区真实根目录内，
 * 防止工作区内指向外部的符号链接（或悬空/目录符号链接）导致跨工作区读写逃逸。
 *
 * @author ding.shichen
 */
export async function resolveRealSafeWorkspacePath(
  rootPath: string,
  targetPath: string,
  options?: ResolveWorkspacePathOptions & { allowWrite?: boolean }
): Promise<ResolvedWorkspacePath> {
  const resolved = resolveSafeWorkspacePath(rootPath, targetPath, options);
  const resolvedRoot = path.resolve(rootPath);
  const prefix = options?.traversalErrorPrefix ?? "Path traversal denied outside workspace root";
  const realRoot = await fs.realpath(resolvedRoot).catch(() => resolvedRoot);

  // 检查目标本身是否已存在（lstat 不跟随软链，能捕获悬空符号链接）
  const targetLstat = await fs.lstat(resolved.abs).catch(() => null);
  if (targetLstat) {
    let realTarget: string;
    try {
      realTarget = await fs.realpath(resolved.abs);
    } catch {
      // 悬空符号链接：解析目标链接指向以防通过写入悬空外部软链创建外部文件
      if (targetLstat.isSymbolicLink()) {
        const linkRaw = await fs.readlink(resolved.abs).catch(() => "");
        const linkAbs = path.resolve(path.dirname(resolved.abs), linkRaw);
        const linkParentReal = await findNearestExistingRealpath(path.dirname(linkAbs));
        if (!linkParentReal || !isPathInsideRoot(realRoot, linkParentReal)) {
          throw new Error(`${prefix} (symlink escape): ${targetPath}`);
        }
        const resolvedLinkTarget = path.resolve(linkParentReal, path.basename(linkAbs));
        if (!isPathInsideRoot(realRoot, resolvedLinkTarget)) {
          throw new Error(`${prefix} (symlink escape): ${targetPath}`);
        }
      }
      throw new Error(`${prefix} (unresolvable symlink): ${targetPath}`);
    }
    if (!isPathInsideRoot(realRoot, realTarget)) {
      throw new Error(`${prefix} (symlink escape): ${targetPath}`);
    }
    return resolved;
  }

  // 目标尚不存在：向上查找最近已存在的祖先目录，校验其真实路径归属且严禁经指向外部的符号链接目录写入
  let cursor = path.dirname(resolved.abs);
  while (true) {
    const ancestorLstat = await fs.lstat(cursor).catch(() => null);
    if (ancestorLstat) {
      let realAncestor: string;
      try {
        realAncestor = await fs.realpath(cursor);
      } catch {
        throw new Error(`${prefix} (symlink escape): ${targetPath}`);
      }
      if (!isPathInsideRoot(realRoot, realAncestor)) {
        throw new Error(`${prefix} (symlink escape): ${targetPath}`);
      }
      if (options?.allowWrite && ancestorLstat.isSymbolicLink()) {
        throw new Error(`${prefix} (symlink directory write denied): ${targetPath}`);
      }
      break;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      throw new Error(`${prefix}: ${targetPath}`);
    }
    cursor = parent;
  }

  return resolved;
}

async function findNearestExistingRealpath(startDir: string): Promise<string | null> {
  let cursor = path.resolve(startDir);
  while (true) {
    const real = await fs.realpath(cursor).catch(() => null);
    if (real) return real;
    const parent = path.dirname(cursor);
    if (parent === cursor) return null;
    cursor = parent;
  }
}

/**
 * 校验工作区内某个已存在条目（如 readdir 列出的子项）的真实路径是否仍在工作区真实根目录内。
 * @author ding.shichen
 */
export async function isRealPathInsideWorkspace(
  rootPath: string,
  candidateAbs: string
): Promise<boolean> {
  const resolvedRoot = path.resolve(rootPath);
  const realRoot = await fs.realpath(resolvedRoot).catch(() => resolvedRoot);
  const realCand = await fs.realpath(candidateAbs).catch(() => null);
  if (!realCand) return false;
  return isPathInsideRoot(realRoot, realCand);
}

/**
 * 将工作区虚拟路径或合法工作区内绝对路径安全解析为宿主绝对路径与以 `/` 为根的 POSIX 相对路径。
 *
 * @author ding.shichen
 */
export function resolveSafeWorkspacePath(
  rootPath: string,
  targetPath: string,
  options?: ResolveWorkspacePathOptions
): ResolvedWorkspacePath {
  const resolvedRoot = path.resolve(rootPath);
  const rootPosix = resolvedRoot.replaceAll("\\", "/").replace(/\/+$/, "") || "/";
  const trimmed = targetPath.trim();
  const rawSlashed = trimmed.replaceAll("\\", "/");
  const isWin = process.platform === "win32";

  const normalizedInput =
    isWin && /^\/+[A-Za-z]:(?:\/|$)/.test(rawSlashed)
      ? rawSlashed.replace(/^\/+/, "")
      : rawSlashed;

  const rootCmp = isWin ? rootPosix.toLowerCase() : rootPosix;
  const inputCmp = isWin ? normalizedInput.toLowerCase() : normalizedInput;
  const matchesRootExact = inputCmp === rootCmp;
  const matchesRootChild =
    rootCmp === "/" ? inputCmp.startsWith("/") : inputCmp.startsWith(`${rootCmp}/`);

  let candidate: string;
  if (
    (isWin && /^[A-Za-z]:(?:\/|$)/.test(normalizedInput)) ||
    (path.isAbsolute(trimmed) && !normalizedInput.startsWith("/"))
  ) {
    candidate = path.resolve(normalizedInput);
  } else if (matchesRootExact || matchesRootChild) {
    candidate = path.resolve(normalizedInput);
  } else {
    const aliasMatch =
      options?.allowWorkspaceAlias !== false
        ? normalizedInput.match(/^\/+workspace(?:\/(.*))?$/)
        : null;
    if (aliasMatch && !fsSync.existsSync(path.join(resolvedRoot, "workspace"))) {
      const subPath = aliasMatch[1] ?? "";
      candidate = path.resolve(resolvedRoot, subPath);
    } else {
      candidate = path.resolve(resolvedRoot, normalizedInput.replace(/^\/+/, ""));
    }
  }

  const rootNorm = isWin ? resolvedRoot.toLowerCase() : resolvedRoot;
  const candNorm = isWin ? candidate.toLowerCase() : candidate;
  const rootPrefix = rootNorm.endsWith(path.sep) ? rootNorm : `${rootNorm}${path.sep}`;
  if (candNorm !== rootNorm && !candNorm.startsWith(rootPrefix)) {
    const prefix = options?.traversalErrorPrefix ?? "Path traversal denied outside workspace root";
    throw new Error(`${prefix}: ${targetPath}`);
  }

  const rel = path.relative(resolvedRoot, candidate).replaceAll("\\", "/");
  return {
    abs: candidate,
    relPosix: rel ? `/${rel}` : "/"
  };
}
