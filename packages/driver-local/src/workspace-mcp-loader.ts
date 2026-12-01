/**
 * 工作区 `.tracking-harness/mcp.json` 安全读取工具：
 * 校验文件是否存在、防止符号链接逃逸出工作区根目录并调用协议解析器拦截明文凭据。
 *
 * @author ding.shichen
 */
import fs from "node:fs/promises";
import path from "node:path";
import {
  parseWorkspaceMcpJson,
  WORKSPACE_MCP_RELATIVE_PATH,
  type WorkspaceMcpLoadResult
} from "@tracking-harness/protocol";
import { isPathSameOrInside } from "./storage-stats.js";

const MAX_WORKSPACE_MCP_BYTES = 256 * 1024;

function isEnoent(err: unknown): boolean {
  return Boolean(
    err &&
      typeof err === "object" &&
      "code" in err &&
      (err as { code?: unknown }).code === "ENOENT"
  );
}

/**
 * 从指定工作区根目录安全加载并解析 `.tracking-harness/mcp.json`。
 * 文件不存在时返回 `exists: false` 且不产生报错。
 *
 * @author ding.shichen
 */
export async function loadWorkspaceMcpConfigFromRoot(
  workspaceRoot: string
): Promise<WorkspaceMcpLoadResult> {
  const resolvedRoot = path.resolve(workspaceRoot);
  const targetPath = path.join(resolvedRoot, ".tracking-harness", "mcp.json");

  let lstat: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    lstat = await fs.lstat(targetPath);
  } catch (err) {
    if (isEnoent(err)) {
      return {
        exists: false,
        sourcePath: WORKSPACE_MCP_RELATIVE_PATH,
        servers: [],
        issues: []
      };
    }
    return {
      exists: true,
      sourcePath: WORKSPACE_MCP_RELATIVE_PATH,
      servers: [],
      issues: [
        {
          code: "read_error",
          message: "无法访问工作区 .tracking-harness/mcp.json，已忽略项目级连接器。"
        }
      ]
    };
  }

  const [realRoot, realTarget] = await Promise.all([
    fs.realpath(resolvedRoot).catch(() => null),
    fs.realpath(targetPath).catch(() => null)
  ]);

  if (!realRoot || !realTarget || !isPathSameOrInside(realRoot, realTarget)) {
    return {
      exists: true,
      sourcePath: WORKSPACE_MCP_RELATIVE_PATH,
      servers: [],
      issues: [
        {
          code: "read_error",
          message: "工作区 .tracking-harness/mcp.json 指向工作区外部路径，出于安全限制已拒绝读取。"
        }
      ]
    };
  }

  const targetStat = lstat.isSymbolicLink()
    ? await fs.stat(realTarget).catch(() => null)
    : lstat;
  if (!targetStat || !targetStat.isFile()) {
    return {
      exists: true,
      sourcePath: WORKSPACE_MCP_RELATIVE_PATH,
      servers: [],
      issues: [
        {
          code: "read_error",
          message: "工作区 .tracking-harness/mcp.json 不是常规文件，已忽略项目级连接器。"
        }
      ]
    };
  }

  if (targetStat.size > MAX_WORKSPACE_MCP_BYTES) {
    return {
      exists: true,
      sourcePath: WORKSPACE_MCP_RELATIVE_PATH,
      servers: [],
      issues: [
        {
          code: "read_error",
          message: "工作区 .tracking-harness/mcp.json 文件过大，已忽略项目级连接器。"
        }
      ]
    };
  }

  let content: string;
  try {
    content = await fs.readFile(realTarget, "utf8");
  } catch {
    return {
      exists: true,
      sourcePath: WORKSPACE_MCP_RELATIVE_PATH,
      servers: [],
      issues: [
        {
          code: "read_error",
          message: "读取工作区 .tracking-harness/mcp.json 失败，已忽略项目级连接器。"
        }
      ]
    };
  }

  return parseWorkspaceMcpJson(content, WORKSPACE_MCP_RELATIVE_PATH);
}
