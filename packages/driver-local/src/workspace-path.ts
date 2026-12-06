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
import path from "node:path";

export interface ResolvedWorkspacePath {
  abs: string;
  relPosix: string;
}

export interface ResolveWorkspacePathOptions {
  traversalErrorPrefix?: string;
  allowWorkspaceAlias?: boolean;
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
