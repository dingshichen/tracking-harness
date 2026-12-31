import path from "node:path";
import {
  inferBinaryMimeTypeFromFilename,
  inferMimeTypeFromFilename,
  inferPreviewFileKindFromFilename,
  inferPreviewableImageMimeTypeFromFilename,
  inferPreviewableSpreadsheetMimeTypeFromFilename,
  inferWorkspaceReadMimeType,
  JsonRpcRequestSchema,
  RpcMethodSchemas,
  XLSX_MIME_TYPE,
  type FileEntryInfo,
  type IFileSystemDriver,
  type IHarnessDriver,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type RpcMethodName,
  type WorkspaceFilePreviewResult
} from "@tracking-harness/protocol";
import type { HarnessEngine } from "@tracking-harness/harness-core";
import type { PtyManager } from "./pty-manager.js";
import {
  DEFAULT_SPREADSHEET_PREVIEW_MAX_BYTES,
  parseXlsxPreview
} from "./xlsx-preview.js";

const DEFAULT_IMAGE_PREVIEW_MAX_BYTES = 5 * 1024 * 1024;
const DEFAULT_TEXT_PREVIEW_MAX_BYTES = 256 * 1024;
const MAX_TEXT_PREVIEW_MAX_BYTES = 1024 * 1024;
const MAX_TEXT_SOURCE_BYTES = 20 * 1024 * 1024;
const DEFAULT_TEXT_PREVIEW_MAX_LINES = 400;
const MAX_WORKSPACE_BINARY_READ_BYTES = 100 * 1024 * 1024;

function getFsErrorCode(err: unknown): string | undefined {
  if (!err || typeof err !== "object" || !("code" in err)) return undefined;
  const code = (err as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

function isEnoentError(err: unknown): boolean {
  return getFsErrorCode(err) === "ENOENT";
}

function throwNormalizedWorkspaceReadError(err: unknown): never {
  const code = getFsErrorCode(err);
  if (code === "ENOENT") {
    throw new Error("文件不存在或已被移除，无法读取。");
  }
  if (code === "EISDIR") {
    throw new Error("暂不支持将文件夹直接添加为附件。");
  }
  if (code === "EACCES" || code === "EPERM") {
    throw new Error("无权限读取该文件。");
  }
  throw err instanceof Error ? err : new Error(String(err));
}

function bytesStartWith(bytes: Uint8Array, prefix: number[]): boolean {
  if (bytes.byteLength < prefix.length) return false;
  for (let i = 0; i < prefix.length; i += 1) {
    if (bytes[i] !== prefix[i]) return false;
  }
  return true;
}

function sniffBinaryMagic(
  bytes: Uint8Array
): { kind: "image" | "unsupported"; mimeType: string } | null {
  if (bytesStartWith(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d])) {
    return { kind: "unsupported", mimeType: "application/pdf" };
  }
  if (
    bytesStartWith(bytes, [0x50, 0x4b, 0x03, 0x04]) ||
    bytesStartWith(bytes, [0x50, 0x4b, 0x05, 0x06]) ||
    bytesStartWith(bytes, [0x50, 0x4b, 0x07, 0x08])
  ) {
    return { kind: "unsupported", mimeType: "application/zip" };
  }
  if (bytesStartWith(bytes, [0x1f, 0x8b])) {
    return { kind: "unsupported", mimeType: "application/gzip" };
  }
  if (bytesStartWith(bytes, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) {
    return { kind: "unsupported", mimeType: "application/octet-stream" };
  }
  if (bytesStartWith(bytes, [0x7f, 0x45, 0x4c, 0x46])) {
    return { kind: "unsupported", mimeType: "application/octet-stream" };
  }
  if (
    bytesStartWith(
      bytes,
      [0x53, 0x51, 0x4c, 0x69, 0x74, 0x65, 0x20, 0x66, 0x6f, 0x72, 0x6d, 0x61, 0x74, 0x20, 0x33, 0x00]
    )
  ) {
    return { kind: "unsupported", mimeType: "application/octet-stream" };
  }
  if (bytesStartWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return { kind: "image", mimeType: "image/png" };
  }
  if (bytesStartWith(bytes, [0xff, 0xd8, 0xff])) {
    return { kind: "image", mimeType: "image/jpeg" };
  }
  if (
    bytesStartWith(bytes, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) ||
    bytesStartWith(bytes, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61])
  ) {
    return { kind: "image", mimeType: "image/gif" };
  }
  if (
    bytes.byteLength >= 12 &&
    bytesStartWith(bytes, [0x52, 0x49, 0x46, 0x46]) &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return { kind: "image", mimeType: "image/webp" };
  }
  return null;
}

function hasNullByteInPrefix(bytes: Uint8Array, scanLimit = 8192): boolean {
  const limit = Math.min(bytes.byteLength, scanLimit);
  for (let i = 0; i < limit; i += 1) {
    if (bytes[i] === 0x00) return true;
  }
  return false;
}

/**
 * 在按字节上限截断 UTF-8 字节序列时回退到多字节字符边界之前，防止截断中文字符被误判为非法编码。
 * @author ding.shichen
 */
function sliceUtf8SafePrefix(bytes: Uint8Array, maxBytes: number): Uint8Array {
  if (bytes.byteLength <= maxBytes) return bytes;
  let end = Math.max(0, maxBytes);
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  if (end > 0) {
    let leadIdx = end - 1;
    while (leadIdx > 0 && end - leadIdx < 4 && (bytes[leadIdx]! & 0xc0) === 0x80) {
      leadIdx -= 1;
    }
    const lead = bytes[leadIdx]!;
    let expectedLen = 1;
    if ((lead & 0xe0) === 0xc0) expectedLen = 2;
    else if ((lead & 0xf0) === 0xe0) expectedLen = 3;
    else if ((lead & 0xf8) === 0xf0) expectedLen = 4;
    if (leadIdx + expectedLen > end) {
      end = leadIdx;
    }
  }
  return bytes.subarray(0, end);
}

function hasExcessiveControlChars(text: string): boolean {
  if (!text) return false;
  let controlCount = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if ((code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) || code === 0x7f) {
      controlCount += 1;
    }
  }
  return controlCount / text.length > 0.1;
}

function normalizePreviewDisplayPath(rawPath: string): string {
  const posix = rawPath.replaceAll("\\", "/").trim();
  if (!posix || posix === "/") return "/";
  return posix.startsWith("/") ? posix : `/${posix}`;
}

/**
 * 为工作台在线预览读取工作区或会话隔离路径文件，严格区分图片、可读文本与不可预览二进制类型。
 * @author ding.shichen
 */
async function previewWorkspaceFile(
  fsDriver: IFileSystemDriver,
  params: { path: string; maxLines?: number; maxBytes?: number }
): Promise<WorkspaceFilePreviewResult> {
  let st: FileEntryInfo | null = null;
  if (fsDriver.stat) {
    try {
      st = await fsDriver.stat(params.path);
    } catch (err) {
      if (isEnoentError(err)) {
        throw new Error("文件不存在或已被移除，无法预览。");
      }
      throw err;
    }
    if (st.isDir) {
      return {
        path: st.path,
        name: st.name,
        kind: "unsupported",
        mimeType: "inode/directory",
        sizeBytes: 0,
        reason: "目录暂不支持直接预览。"
      };
    }
  }

  const resolvedPath = st?.path ?? normalizePreviewDisplayPath(params.path);
  const fileName = st?.name || path.posix.basename(resolvedPath) || params.path;
  const initialKind = inferPreviewFileKindFromFilename(fileName);

  if (initialKind === "unsupported") {
    if (!st) {
      const exists = await fsDriver.exists(params.path);
      if (!exists) {
        throw new Error("文件不存在或已被移除，无法预览。");
      }
    }
    return {
      path: resolvedPath,
      name: fileName,
      kind: "unsupported",
      mimeType: inferMimeTypeFromFilename(fileName),
      sizeBytes: st?.size ?? 0,
      reason: "暂不支持预览此文件类型。"
    };
  }

  const imageMaxBytes = params.maxBytes ?? DEFAULT_IMAGE_PREVIEW_MAX_BYTES;
  if (initialKind === "image") {
    const imageMime =
      inferPreviewableImageMimeTypeFromFilename(fileName) ?? inferMimeTypeFromFilename(fileName);
    if (st && st.size > imageMaxBytes) {
      return {
        path: resolvedPath,
        name: fileName,
        kind: "unsupported",
        mimeType: imageMime,
        sizeBytes: st.size,
        reason: "图片体积超出预览上限，暂不支持预览。"
      };
    }
    let bytes: Uint8Array;
    try {
      if (fsDriver.readBinary) {
        bytes = await fsDriver.readBinary(params.path);
      } else {
        const text = await fsDriver.read(params.path, 0, 100_000);
        bytes = Buffer.from(text, "utf8");
      }
    } catch (err) {
      if (isEnoentError(err)) {
        throw new Error("文件不存在或已被移除，无法预览。");
      }
      throw err;
    }
    if (bytes.byteLength > imageMaxBytes) {
      return {
        path: resolvedPath,
        name: fileName,
        kind: "unsupported",
        mimeType: imageMime,
        sizeBytes: bytes.byteLength,
        reason: "图片体积超出预览上限，暂不支持预览。"
      };
    }
    return {
      path: resolvedPath,
      name: fileName,
      kind: "image",
      mimeType: imageMime,
      sizeBytes: bytes.byteLength,
      contentBase64: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64")
    };
  }

  if (initialKind === "spreadsheet") {
    const spreadsheetMime =
      inferPreviewableSpreadsheetMimeTypeFromFilename(fileName) ?? XLSX_MIME_TYPE;
    const spreadsheetMaxBytes = Math.min(
      params.maxBytes ?? DEFAULT_SPREADSHEET_PREVIEW_MAX_BYTES,
      DEFAULT_SPREADSHEET_PREVIEW_MAX_BYTES
    );
    if (st && st.size > spreadsheetMaxBytes) {
      return {
        path: resolvedPath,
        name: fileName,
        kind: "unsupported",
        mimeType: spreadsheetMime,
        sizeBytes: st.size,
        reason: "表格文件体积超出预览上限，请下载后查看。"
      };
    }
    let bytes: Uint8Array;
    try {
      if (fsDriver.readBinary) {
        bytes = await fsDriver.readBinary(params.path);
      } else {
        throw new Error("当前驱动暂不支持读取二进制表格文件。");
      }
    } catch (err) {
      if (isEnoentError(err)) {
        throw new Error("文件不存在或已被移除，无法预览。");
      }
      throw err;
    }
    const parsed = parseXlsxPreview(bytes, { maxFileBytes: spreadsheetMaxBytes });
    if (!parsed.ok) {
      return {
        path: resolvedPath,
        name: fileName,
        kind: "unsupported",
        mimeType: spreadsheetMime,
        sizeBytes: bytes.byteLength,
        reason: parsed.reason
      };
    }
    return {
      path: resolvedPath,
      name: fileName,
      kind: "spreadsheet",
      mimeType: spreadsheetMime,
      sizeBytes: bytes.byteLength,
      spreadsheet: parsed.data,
      truncated: parsed.truncated
    };
  }

  if (st && st.size > MAX_TEXT_SOURCE_BYTES) {
    return {
      path: resolvedPath,
      name: fileName,
      kind: "unsupported",
      mimeType: inferWorkspaceReadMimeType(fileName),
      sizeBytes: st.size,
      reason: "文件体积过大，暂不支持直接预览。"
    };
  }

  const maxLines = params.maxLines ?? DEFAULT_TEXT_PREVIEW_MAX_LINES;
  let bytes: Uint8Array;
  try {
    if (fsDriver.readBinary) {
      bytes = await fsDriver.readBinary(params.path);
    } else {
      const fallbackText = await fsDriver.read(params.path, 0, maxLines + 1);
      bytes = Buffer.from(fallbackText, "utf8");
    }
  } catch (err) {
    if (isEnoentError(err)) {
      throw new Error("文件不存在或已被移除，无法预览。");
    }
    throw err;
  }

  const sniffed = sniffBinaryMagic(bytes);
  if (sniffed?.kind === "image") {
    if (bytes.byteLength > imageMaxBytes) {
      return {
        path: resolvedPath,
        name: fileName,
        kind: "unsupported",
        mimeType: sniffed.mimeType,
        sizeBytes: bytes.byteLength,
        reason: "图片体积超出预览上限，暂不支持预览。"
      };
    }
    return {
      path: resolvedPath,
      name: fileName,
      kind: "image",
      mimeType: sniffed.mimeType,
      sizeBytes: bytes.byteLength,
      contentBase64: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64")
    };
  }
  if (sniffed?.kind === "unsupported" || hasNullByteInPrefix(bytes)) {
    return {
      path: resolvedPath,
      name: fileName,
      kind: "unsupported",
      mimeType: sniffed?.mimeType ?? "application/octet-stream",
      sizeBytes: bytes.byteLength,
      reason: "暂不支持预览此二进制文件。"
    };
  }

  const textMaxBytes = Math.min(
    params.maxBytes ?? DEFAULT_TEXT_PREVIEW_MAX_BYTES,
    MAX_TEXT_PREVIEW_MAX_BYTES
  );
  const safeSlice = sliceUtf8SafePrefix(bytes, textMaxBytes);
  const bytesTruncated = safeSlice.byteLength < bytes.byteLength;

  let decoded: string;
  try {
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(safeSlice);
  } catch {
    return {
      path: resolvedPath,
      name: fileName,
      kind: "unsupported",
      mimeType: "application/octet-stream",
      sizeBytes: bytes.byteLength,
      reason: "检测到二进制内容，暂不支持预览。"
    };
  }

  if (hasExcessiveControlChars(decoded)) {
    return {
      path: resolvedPath,
      name: fileName,
      kind: "unsupported",
      mimeType: "application/octet-stream",
      sizeBytes: bytes.byteLength,
      reason: "检测到二进制内容，暂不支持预览。"
    };
  }

  const normalizedText = decoded.startsWith("\uFEFF") ? decoded.slice(1) : decoded;
  const lines = normalizedText.split(/\r?\n/);
  const linesTruncated = lines.length > maxLines;
  const textContent = linesTruncated ? lines.slice(0, maxLines).join("\n") : normalizedText;

  return {
    path: resolvedPath,
    name: fileName,
    kind: "text",
    mimeType: inferWorkspaceReadMimeType(fileName),
    sizeBytes: bytes.byteLength,
    textContent,
    truncated: bytesTruncated || linesTruncated
  };
}

/**
 * 读取工作区或会话隔离路径文件的原始字节并返回 Base64 载荷及精确 MIME 类型，供附件上传流程复用。
 * @author ding.shichen
 */
async function readWorkspaceFileBinary(
  fsDriver: IFileSystemDriver,
  targetPath: string
): Promise<{
  path: string;
  content: string;
  encoding: "base64";
  contentBase64: string;
  mimeType: string;
  sizeBytes: number;
}> {
  const cleanPath = targetPath.trim();
  if (!cleanPath) {
    throw new Error("文件路径无效，无法读取。");
  }

  let st: FileEntryInfo | null = null;
  if (fsDriver.stat) {
    try {
      st = await fsDriver.stat(cleanPath);
    } catch (err) {
      throwNormalizedWorkspaceReadError(err);
    }
    if (st.isDir) {
      throw new Error("暂不支持将文件夹直接添加为附件。");
    }
    if (st.size > MAX_WORKSPACE_BINARY_READ_BYTES) {
      throw new Error("文件体积超过 100 MB 上限，无法添加为附件。");
    }
  }

  let bytes: Uint8Array;
  try {
    if (fsDriver.readBinary) {
      bytes = await fsDriver.readBinary(cleanPath);
    } else {
      const text = await fsDriver.read(cleanPath, 0, 100_000);
      bytes = Buffer.from(text, "utf8");
    }
  } catch (err) {
    throwNormalizedWorkspaceReadError(err);
  }

  if (bytes.byteLength > MAX_WORKSPACE_BINARY_READ_BYTES) {
    throw new Error("文件体积超过 100 MB 上限，无法添加为附件。");
  }

  const resolvedPath = st?.path ?? normalizePreviewDisplayPath(cleanPath);
  const fileName = st?.name || path.posix.basename(resolvedPath) || cleanPath;
  const sniffed = sniffBinaryMagic(bytes);
  const extBinaryMime = inferBinaryMimeTypeFromFilename(fileName);
  const mimeType =
    sniffed?.kind === "image"
      ? sniffed.mimeType
      : (extBinaryMime && extBinaryMime !== "application/octet-stream"
          ? extBinaryMime
          : undefined) ??
        sniffed?.mimeType ??
        inferMimeTypeFromFilename(fileName);

  return {
    path: resolvedPath,
    content: "",
    encoding: "base64",
    contentBase64: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64"),
    mimeType,
    sizeBytes: bytes.byteLength
  };
}

async function resolveRpcFs(driver: IHarnessDriver, sessionId?: string): Promise<IFileSystemDriver> {
  if (sessionId) {
    const session = await driver.persistence.sessions.get(sessionId);
    if (session && driver.fs.withRootPath) {
      return driver.fs.withRootPath(session.workspaceRoot);
    }
  }
  return driver.fs;
}

export interface RpcDispatcherDeps {
  engine: HarnessEngine;
  driver: IHarnessDriver;
  ptyManager?: PtyManager;
  onRoutineChanged?: () => Promise<void> | void;
  clientContext?: {
    clientId?: string;
    deviceLabel?: string;
  };
}

export async function dispatchJsonRpc(
  rawBody: unknown,
  deps: RpcDispatcherDeps
): Promise<JsonRpcResponse> {
  const parsedReq = JsonRpcRequestSchema.safeParse(rawBody);
  if (!parsedReq.success) {
    return {
      jsonrpc: "2.0",
      id: null,
      error: {
        code: -32600,
        message: "Invalid JSON-RPC 2.0 Request",
        data: parsedReq.error.flatten()
      }
    };
  }

  const req: JsonRpcRequest = parsedReq.data;
  const method = req.method as RpcMethodName;
  const methodSchema = RpcMethodSchemas[method];
  if (!methodSchema) {
    return {
      jsonrpc: "2.0",
      id: req.id,
      error: { code: -32601, message: `Method not found: ${req.method}` }
    };
  }

  const parsedParams = methodSchema.params.safeParse(req.params);
  if (!parsedParams.success) {
    return {
      jsonrpc: "2.0",
      id: req.id,
      error: {
        code: -32602,
        message: `Invalid params for ${req.method}`,
        data: parsedParams.error.flatten()
      }
    };
  }

  try {
    const result = await executeRpcMethod(method, parsedParams.data, deps);
    return {
      jsonrpc: "2.0",
      id: req.id,
      result
    };
  } catch (err) {
    return {
      jsonrpc: "2.0",
      id: req.id,
      error: {
        code: -32000,
        message: err instanceof Error ? err.message : String(err)
      }
    };
  }
}

async function executeRpcMethod(
  method: RpcMethodName,
  params: unknown,
  deps: RpcDispatcherDeps
): Promise<unknown> {
  const { engine, driver } = deps;

  switch (method) {
    case "session.create":
      return engine.createSession(params as Parameters<HarnessEngine["createSession"]>[0]);
    case "session.list":
      return engine.listSessions();
    case "session.search":
      return engine.searchSessions(
        params as Parameters<HarnessEngine["searchSessions"]>[0]
      );
    case "session.update":
      return engine.updateSession(params as Parameters<HarnessEngine["updateSession"]>[0]);
    case "session.setProject": {
      const envInfo = await driver.env.getEnvironmentInfo(driver.fs.getRootPath()).catch(() => null);
      if (driver.mode === "sandbox" || envInfo?.mode === "sandbox") {
        throw new Error("云端沙箱模式不支持切换本地项目。");
      }
      const p = params as { sessionId: string; projectId: string | null };
      return engine.setSessionProject(p.sessionId, p.projectId);
    }
    case "project.list":
      return engine.listProjects();
    case "project.create": {
      const envInfo = await driver.env.getEnvironmentInfo(driver.fs.getRootPath()).catch(() => null);
      if (driver.mode === "sandbox" || envInfo?.mode === "sandbox") {
        throw new Error("云端沙箱模式不支持创建本地项目。");
      }
      return engine.createProject(params as Parameters<HarnessEngine["createProject"]>[0]);
    }
    case "project.update": {
      const envInfo = await driver.env.getEnvironmentInfo(driver.fs.getRootPath()).catch(() => null);
      if (driver.mode === "sandbox" || envInfo?.mode === "sandbox") {
        throw new Error("云端沙箱模式不支持修改本地项目。");
      }
      return engine.updateProject(params as Parameters<HarnessEngine["updateProject"]>[0]);
    }
    case "project.delete": {
      const envInfo = await driver.env.getEnvironmentInfo(driver.fs.getRootPath()).catch(() => null);
      if (driver.mode === "sandbox" || envInfo?.mode === "sandbox") {
        throw new Error("云端沙箱模式不支持删除本地项目。");
      }
      const p = params as { projectId: string };
      return engine.deleteProject(p.projectId);
    }
    case "project.addDirectory": {
      const envInfo = await driver.env.getEnvironmentInfo(driver.fs.getRootPath()).catch(() => null);
      if (driver.mode === "sandbox" || envInfo?.mode === "sandbox") {
        throw new Error("云端沙箱模式不支持管理本地项目目录。");
      }
      return engine.addProjectDirectory(
        params as Parameters<HarnessEngine["addProjectDirectory"]>[0]
      );
    }
    case "project.removeDirectory": {
      const envInfo = await driver.env.getEnvironmentInfo(driver.fs.getRootPath()).catch(() => null);
      if (driver.mode === "sandbox" || envInfo?.mode === "sandbox") {
        throw new Error("云端沙箱模式不支持管理本地项目目录。");
      }
      return engine.removeProjectDirectory(
        params as Parameters<HarnessEngine["removeProjectDirectory"]>[0]
      );
    }
    case "project.setPrimaryDirectory": {
      const envInfo = await driver.env.getEnvironmentInfo(driver.fs.getRootPath()).catch(() => null);
      if (driver.mode === "sandbox" || envInfo?.mode === "sandbox") {
        throw new Error("云端沙箱模式不支持管理本地项目目录。");
      }
      return engine.setProjectPrimaryDirectory(
        params as Parameters<HarnessEngine["setProjectPrimaryDirectory"]>[0]
      );
    }
    case "project.importLegacyRoots": {
      const envInfo = await driver.env.getEnvironmentInfo(driver.fs.getRootPath()).catch(() => null);
      if (driver.mode === "sandbox" || envInfo?.mode === "sandbox") {
        return { created: [], projects: [] };
      }
      const p = params as { paths: string[] };
      return engine.importLegacyProjectRoots(p.paths);
    }
    case "session.delete": {
      const p = params as {
        sessionId: string;
        removeWorktree?: boolean;
        forceRemoveWorktree?: boolean;
        deleteWorktreeBranch?: boolean;
      };
      if (p.removeWorktree && !p.forceRemoveWorktree) {
        const status = await engine.getSessionWorktreeStatus(p.sessionId);
        if (status.hasWorktree && status.existsOnDisk && status.dirty) {
          throw new Error(
            `Worktree 存在 ${status.dirtyCount} 项未提交变更，请先提交、合并或勾选强制清理后再移除。`
          );
        }
      }
      deps.ptyManager?.closeSession(p.sessionId);
      return engine.deleteSession(p.sessionId, {
        removeWorktree: p.removeWorktree,
        forceRemoveWorktree: p.forceRemoveWorktree,
        deleteWorktreeBranch: p.deleteWorktreeBranch
      });
    }
    case "session.worktreeStatus": {
      const p = params as { sessionId: string };
      return engine.getSessionWorktreeStatus(p.sessionId);
    }
    case "session.cleanupWorktree": {
      const p = params as { sessionId: string; force: boolean; deleteBranch: boolean };
      if (!p.force) {
        const status = await engine.getSessionWorktreeStatus(p.sessionId);
        if (status.hasWorktree && status.existsOnDisk && status.dirty) {
          throw new Error(
            `Worktree 存在 ${status.dirtyCount} 项未提交变更，请先提交、合并或勾选强制清理后再移除。`
          );
        }
      }
      deps.ptyManager?.closeSession(p.sessionId);
      return engine.cleanupSessionWorktree(p);
    }
    case "sessionGroup.list":
      return engine.listSessionGroups();
    case "sessionGroup.create": {
      return engine.createSessionGroup(
        params as Parameters<HarnessEngine["createSessionGroup"]>[0]
      );
    }
    case "sessionGroup.rename": {
      const p = params as { groupId: string; name: string };
      return engine.renameSessionGroup(p.groupId, p.name);
    }
    case "sessionGroup.update": {
      return engine.updateSessionGroup(
        params as Parameters<HarnessEngine["updateSessionGroup"]>[0]
      );
    }
    case "sessionGroup.delete": {
      const p = params as { groupId: string };
      return engine.deleteSessionGroup(p.groupId);
    }
    case "session.get": {
      const p = params as { sessionId: string; afterSeq?: number };
      return engine.getSessionDetail(p.sessionId, p.afterSeq ?? 0);
    }
    case "session.getSummary": {
      const p = params as { sessionId: string };
      return engine.getSessionSummary(p.sessionId);
    }
    case "session.send": {
      const p = params as Parameters<HarnessEngine["sendMessage"]>[0];
      return engine.sendMessage({
        ...p,
        clientId: p.clientId ?? deps.clientContext?.clientId,
        deviceLabel: p.deviceLabel ?? deps.clientContext?.deviceLabel
      });
    }
    case "session.steer": {
      const p = params as {
        sessionId: string;
        content: string;
        clientId?: string;
        deviceLabel?: string;
      };
      return engine.steerTurn(p.sessionId, p.content, {
        clientId: p.clientId ?? deps.clientContext?.clientId,
        deviceLabel: p.deviceLabel ?? deps.clientContext?.deviceLabel
      });
    }
    case "session.abort": {
      const p = params as { sessionId: string; clientId?: string; deviceLabel?: string };
      return engine.abortRun(p.sessionId, {
        clientId: p.clientId ?? deps.clientContext?.clientId,
        deviceLabel: p.deviceLabel ?? deps.clientContext?.deviceLabel
      });
    }
    case "session.resumeApproval": {
      const p = params as Parameters<HarnessEngine["resumeApproval"]>[0];
      return engine.resumeApproval({
        ...p,
        clientId: p.clientId ?? deps.clientContext?.clientId,
        deviceLabel: p.deviceLabel ?? deps.clientContext?.deviceLabel
      });
    }
    case "session.resumeClarification": {
      const p = params as Parameters<HarnessEngine["resumeClarification"]>[0];
      return engine.resumeClarification({
        ...p,
        clientId: p.clientId ?? deps.clientContext?.clientId,
        deviceLabel: p.deviceLabel ?? deps.clientContext?.deviceLabel
      });
    }
    case "session.resumeTakeover": {
      const p = params as Parameters<HarnessEngine["resumeTakeover"]>[0];
      return engine.resumeTakeover({
        ...p,
        clientId: p.clientId ?? deps.clientContext?.clientId,
        deviceLabel: p.deviceLabel ?? deps.clientContext?.deviceLabel
      });
    }
    case "session.takeoverControl":
      return engine.takeoverSessionControl(
        params as Parameters<HarnessEngine["takeoverSessionControl"]>[0]
      );
    case "session.releaseControl":
      return engine.releaseSessionControl(
        params as Parameters<HarnessEngine["releaseSessionControl"]>[0]
      );
    case "session.sideChat":
      return engine.runSideChat(params as Parameters<HarnessEngine["runSideChat"]>[0]);
    case "session.submitDiffComments": {
      const p = params as {
        sessionId: string;
        comments: Parameters<HarnessEngine["submitDiffComments"]>[1];
      };
      return engine.submitDiffComments(p.sessionId, p.comments);
    }
    case "session.updateMode":
      return engine.updateSessionMode(params as Parameters<HarnessEngine["updateSessionMode"]>[0]);
    case "session.compact": {
      const p = params as Parameters<HarnessEngine["compactSession"]>[0];
      return engine.compactSession({
        ...p,
        clientId: p.clientId ?? deps.clientContext?.clientId,
        deviceLabel: p.deviceLabel ?? deps.clientContext?.deviceLabel
      });
    }
    case "session.editAndResend":
      return engine.editAndResendMessage(
        params as Parameters<HarnessEngine["editAndResendMessage"]>[0]
      );
    case "session.regenerate":
      return engine.regenerateMessage(
        params as Parameters<HarnessEngine["regenerateMessage"]>[0]
      );
    case "session.fork":
      return engine.forkSession(params as Parameters<HarnessEngine["forkSession"]>[0]);
    case "session.rewind":
      return engine.rewindSession(params as Parameters<HarnessEngine["rewindSession"]>[0]);
    case "session.export":
      return engine.exportSession(params as Parameters<HarnessEngine["exportSession"]>[0]);
    case "session.runAutoArchive":
      return engine.runAutoArchive();

    case "workspace.mount": {
      const envInfo = await driver.env.getEnvironmentInfo(driver.fs.getRootPath()).catch(() => null);
      if (driver.mode === "sandbox" || envInfo?.mode === "sandbox") {
        throw new Error("云端沙箱模式禁止切换工作区根目录。");
      }
      const p = params as { sessionId?: string; rootPath: string };
      return engine.mountWorkspace(p.sessionId, p.rootPath);
    }
    case "workspace.contextPreview": {
      const p =
        (params as { modelId?: string; workspaceRoot?: string; groupId?: string } | undefined) ??
        {};
      return engine.getBaselineContextPreview(p);
    }
    case "workspace.tree": {
      const p = params as { sessionId?: string; rootPath?: string; maxDepth?: number };
      const fsDriver = await resolveRpcFs(driver, p.sessionId);
      return fsDriver.tree(p.rootPath ?? "/", p.maxDepth ?? 3);
    }
    case "workspace.searchFiles": {
      const p = params as { sessionId?: string; query?: string; limit?: number };
      const fsDriver = await resolveRpcFs(driver, p.sessionId);
      const query = p.query ?? "";
      const limit = p.limit ?? 20;
      if (fsDriver.searchPaths) {
        return fsDriver.searchPaths(query, { limit });
      }
      const tree = await fsDriver.tree("/", 6);
      const normalized = query.trim().replaceAll("\\", "/").replace(/^\/+/, "").toLowerCase();
      const collected: string[] = [];
      const stack = [...tree].reverse();
      while (stack.length > 0) {
        const node = stack.pop()!;
        const relLower = node.path.replace(/^\/+/, "").toLowerCase();
        if (!normalized || relLower.includes(normalized)) {
          collected.push(node.path);
        }
        if (node.children?.length) {
          for (let i = node.children.length - 1; i >= 0; i -= 1) {
            stack.push(node.children[i]!);
          }
        }
      }
      return {
        paths: collected.slice(0, limit),
        truncated: collected.length > limit
      };
    }
    case "workspace.readFile": {
      const p = params as {
        sessionId?: string;
        path: string;
        offset?: number;
        limit?: number;
        encoding?: "utf8" | "base64";
      };
      const fsDriver = await resolveRpcFs(driver, p.sessionId);
      if (p.encoding === "base64") {
        return readWorkspaceFileBinary(fsDriver, p.path);
      }
      const content = await fsDriver.read(p.path, p.offset, p.limit);
      return { path: p.path, content };
    }
    case "workspace.previewFile": {
      const p = params as {
        sessionId?: string;
        path: string;
        maxLines?: number;
        maxBytes?: number;
      };
      const fsDriver = await resolveRpcFs(driver, p.sessionId);
      return previewWorkspaceFile(fsDriver, p);
    }
    case "workspace.writeFile": {
      const p = params as { sessionId?: string; path: string; content: string };
      const fsDriver = await resolveRpcFs(driver, p.sessionId);
      const result = await fsDriver.write(p.path, p.content);
      if (result.error || !result.path) {
        throw new Error(result.error ?? `Failed to write workspace file: ${p.path}`);
      }
      return { path: result.path };
    }
    case "workspace.env": {
      const p = (params as { sessionId?: string } | undefined) ?? {};
      if (p.sessionId) {
        const s = await driver.persistence.sessions.get(p.sessionId);
        if (s) return driver.env.getEnvironmentInfo(s.workspaceRoot);
      }
      return driver.env.getEnvironmentInfo(driver.fs.getRootPath());
    }
    case "workspace.gitBranches": {
      const p = (params as { sessionId?: string } | undefined) ?? {};
      return engine.listGitBranches(p.sessionId);
    }
    case "workspace.checkoutBranch": {
      const p = params as { sessionId?: string; branch: string };
      return engine.checkoutGitBranch(p.sessionId, p.branch);
    }
    case "workspace.storageStats": {
      if (driver.env.getStorageStats) {
        return driver.env.getStorageStats(driver.fs.getRootPath());
      }
      return {
        workspaceBytes: 0,
        dataBytes: 0,
        dbBytes: 0,
        browserProfileBytes: 0,
        memoriesBytes: 0,
        skillsBytes: 0,
        fileCount: 0,
        collectedAt: new Date().toISOString()
      };
    }

    case "mcp.list": {
      const settings = await engine.getSettings();
      return settings.mcpServers;
    }
    case "mcp.toggle": {
      const p = params as { id: string; enabled: boolean };
      return engine.toggleMcpServer(p.id, p.enabled);
    }
    case "mcp.test": {
      return engine.testMcpServer(params as Parameters<HarnessEngine["testMcpServer"]>[0]);
    }
    case "mcp.listCapabilities": {
      return engine.listMcpCapabilities(
        params as Parameters<HarnessEngine["listMcpCapabilities"]>[0]
      );
    }
    case "mcp.readResource": {
      return engine.readMcpResource(
        params as Parameters<HarnessEngine["readMcpResource"]>[0]
      );
    }
    case "mcp.getPrompt": {
      return engine.getMcpPrompt(params as Parameters<HarnessEngine["getMcpPrompt"]>[0]);
    }

    case "skills.list":
      return engine.listSkills();
    case "skills.read":
      return engine.readSkillFile(params as { id?: string; path?: string });
    case "skills.toggle": {
      const p = params as { id: string; enabled: boolean };
      return engine.toggleSkill(p.id, p.enabled);
    }
    case "skills.write": {
      const p = params as Parameters<HarnessEngine["writeSkill"]>[0];
      return engine.writeSkill(p);
    }
    case "skills.import": {
      const p = params as Parameters<HarnessEngine["importSkill"]>[0];
      return engine.importSkill(p);
    }
    case "skills.delete": {
      const p = params as { id: string; scope?: "project" | "global" };
      return engine.deleteSkill(p.id, p.scope);
    }
    case "memories.list":
      return engine.listMemoryFiles();
    case "memories.read": {
      const p = params as { path: string };
      return engine.readMemoryFile(p.path);
    }
    case "memories.write": {
      const p = params as { path: string; content: string };
      return engine.writeMemoryFile(p.path, p.content);
    }
    case "memories.toggle": {
      const p = params as { path: string; enabled: boolean };
      return engine.toggleMemoryFile(p.path, p.enabled);
    }
    case "memories.delete": {
      const p = params as { path: string };
      return engine.deleteMemoryFile(p.path);
    }

    case "routine.list":
      return driver.persistence.routines.list();
    case "routine.upsert": {
      const saved = await driver.persistence.routines.upsert(
        params as Parameters<typeof driver.persistence.routines.upsert>[0]
      );
      await deps.onRoutineChanged?.();
      return saved;
    }
    case "routine.delete": {
      const p = params as { id: string };
      const deleted = await driver.persistence.routines.delete(p.id);
      await deps.onRoutineChanged?.();
      return { deleted };
    }
    case "routine.trigger": {
      const p = params as { id: string; trigger: "cron" | "webhook" | "manual" };
      const routine = await driver.persistence.routines.get(p.id);
      if (!routine) throw new Error(`Routine not found: ${p.id}`);
      return engine.triggerRoutine(routine, p.trigger);
    }

    case "settings.get":
      return engine.getSettings();
    case "settings.update":
      return engine.updateSettings(params as Parameters<HarnessEngine["updateSettings"]>[0]);
    case "provider.fetchModels": {
      const envInfo = await driver.env.getEnvironmentInfo(driver.fs.getRootPath()).catch(() => null);
      if (driver.mode === "sandbox" || envInfo?.mode === "sandbox") {
        throw new Error("云端沙箱模式禁止自定义供应商模型探测。");
      }
      return engine.fetchProviderModels(
        params as Parameters<HarnessEngine["fetchProviderModels"]>[0]
      );
    }
    case "modelCatalog.list":
      return engine.listModelCatalog(
        params as Parameters<HarnessEngine["listModelCatalog"]>[0]
      );
    case "modelCatalog.sync":
      return engine.syncModelCatalog();
    case "modelCatalog.match":
      return engine.matchModelCatalog(
        params as Parameters<HarnessEngine["matchModelCatalog"]>[0]
      );

    case "preset.list":
      return driver.persistence.settings.listPresets();
    case "preset.save":
      return driver.persistence.settings.savePreset(
        params as Parameters<typeof driver.persistence.settings.savePreset>[0]
      );
    case "preset.delete": {
      const p = params as { id: string };
      const deleted = await driver.persistence.settings.deletePreset(p.id);
      return { deleted };
    }
    case "terminal.list": {
      const p = params as { sessionId: string };
      return deps.ptyManager?.list(p.sessionId) ?? [];
    }
    case "terminal.create": {
      if (!deps.ptyManager) {
        throw new Error("Terminal PTY manager is unavailable");
      }
      const p = params as {
        sessionId: string;
        terminalId?: string;
        title?: string;
        cwd?: string;
        cols?: number;
        rows?: number;
      };
      return deps.ptyManager.createOrReuse(p);
    }
    case "terminal.rename": {
      if (!deps.ptyManager) {
        throw new Error("Terminal PTY manager is unavailable");
      }
      const p = params as { sessionId: string; terminalId: string; title: string };
      return deps.ptyManager.rename(p.sessionId, p.terminalId, p.title);
    }
    case "terminal.close": {
      const p = params as { sessionId: string; terminalId: string };
      const closed = deps.ptyManager ? deps.ptyManager.close(p.sessionId, p.terminalId) : false;
      return { closed };
    }
    case "usage.localSummary": {
      const p = (params as { range?: "today" | "7d" | "30d"; timezone?: string } | undefined) ?? {};
      return engine.getLocalUsageSummary(p.range ?? "30d", p.timezone);
    }
    case "usage.localHeatmap": {
      const p = (params as { timezone?: string } | undefined) ?? {};
      return engine.getLocalUsageHeatmap(p.timezone);
    }
    case "trace.listRuns": {
      const p = params as { sessionId: string };
      return engine.listTraceRuns(p.sessionId);
    }
    case "trace.getRun": {
      const p = params as { sessionId: string; runId: string };
      return engine.getTraceRunDetail(p.sessionId, p.runId);
    }
    case "trace.getSpanPayload": {
      const p = params as { sessionId: string; spanId: string };
      return engine.getTraceSpanPayload(p.sessionId, p.spanId);
    }
    case "trace.stats": {
      return engine.getTraceStorageStats();
    }
    case "trace.clearPayloads": {
      return engine.clearTracePayloads();
    }
    case "backgroundTask.list": {
      const p = params as { sessionId: string };
      return engine.listBackgroundTasks(p.sessionId);
    }
    case "backgroundTask.readOutput": {
      const p = params as {
        sessionId: string;
        taskId: string;
        offsetChars?: number;
        limitChars?: number;
        tailChars?: number;
      };
      return engine.readBackgroundTaskOutput(p);
    }
    case "backgroundTask.stop": {
      const p = params as {
        sessionId: string;
        taskId: string;
        clientId?: string;
        deviceLabel?: string;
      };
      return engine.stopBackgroundTask({
        sessionId: p.sessionId,
        taskId: p.taskId,
        clientId: p.clientId ?? deps.clientContext?.clientId,
        deviceLabel: p.deviceLabel ?? deps.clientContext?.deviceLabel
      });
    }
    case "backgroundTask.stopAll": {
      const p = params as {
        sessionId: string;
        clientId?: string;
        deviceLabel?: string;
      };
      return engine.stopAllBackgroundTasks({
        sessionId: p.sessionId,
        clientId: p.clientId ?? deps.clientContext?.clientId,
        deviceLabel: p.deviceLabel ?? deps.clientContext?.deviceLabel
      });
    }
    case "bot.list":
    case "bot.get":
    case "bot.create":
    case "bot.update":
    case "bot.delete":
    case "bot.ticket.list":
    case "bot.ticket.get":
    case "bot.ticket.stop":
    case "bot.ticket.retry":
    case "bot.thread.unsubscribe":
    case "session.updateParticipants":
    case "session.thread.get": {
      throw new Error("Bot 与群聊仅在云端模式下可用。");
    }
  }
}
