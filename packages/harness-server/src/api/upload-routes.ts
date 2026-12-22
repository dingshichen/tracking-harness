import path from "node:path";
import type { FastifyInstance } from "fastify";
import {
  resolveAttachmentMimeAndKind,
  type AttachmentRef
} from "@tracking-harness/protocol";
import { createId } from "@tracking-harness/harness-core";
import type { HarnessApiContext } from "./context.js";

export const MAX_UPLOAD_ATTACHMENT_BYTES = 100 * 1024 * 1024;
/** 单文件 100 MB 经 Base64 编码后约 133.3 MB，加上 JSON 包装后控制在 140 MB 请求体上限内。 */
export const MAX_UPLOAD_BODY_LIMIT_BYTES = 140 * 1024 * 1024;

export function registerUploadRoutes(app: FastifyInstance, ctx: HarnessApiContext): void {
  const { driver, isDraining, touchServerActivity } = ctx;

  app.post("/upload", { bodyLimit: MAX_UPLOAD_BODY_LIMIT_BYTES }, async (request, reply) => {
    if (isDraining()) {
      return reply.status(503).send({
        error: "沙箱正在维护或休眠，请稍候。",
        code: "SANDBOX_DRAINING"
      });
    }
    touchServerActivity();
    const body = request.body as
      | { name?: string; contentBase64?: string; mimeType?: string; sessionId?: string }
      | undefined;
    if (
      !body ||
      typeof body.name !== "string" ||
      !body.name.trim() ||
      typeof body.contentBase64 !== "string"
    ) {
      return reply.status(400).send({ error: "上传参数无效，缺少文件名或文件内容。" });
    }
    const rawBaseName = path.basename(body.name.trim());
    if (!rawBaseName || rawBaseName === "." || rawBaseName === "..") {
      return reply.status(400).send({ error: "文件名无效，无法上传附件。" });
    }
    const displayName = rawBaseName.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").trim() || "attachment";
    const safeName = rawBaseName.replace(/[^a-zA-Z0-9._-]/g, "_");
    if (!safeName || safeName === "." || safeName === "..") {
      return reply.status(400).send({ error: "文件名无效，无法上传附件。" });
    }

    let targetFs = driver.fs;
    const requestedSessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : "";
    if (requestedSessionId) {
      const session = await driver.persistence.sessions.get(requestedSessionId);
      if (!session) {
        return reply.status(404).send({ error: "未找到目标会话，无法上传附件。" });
      }
      if (driver.fs.withRootPath) {
        targetFs = driver.fs.withRootPath(session.workspaceRoot);
      }
    }

    const decoded = Buffer.from(body.contentBase64, "base64");
    if (decoded.byteLength === 0) {
      return reply.status(400).send({
        error: "附件内容不能为空。",
        code: "INVALID_UPLOAD"
      });
    }
    if (decoded.byteLength > MAX_UPLOAD_ATTACHMENT_BYTES) {
      return reply.status(413).send({
        error: "文件体积超过 100 MB 上限。",
        code: "ATTACHMENT_TOO_LARGE"
      });
    }

    const stamp = Date.now();
    let relPath = `/.tracking-harness/uploads/${stamp}_${safeName}`;
    if (await targetFs.exists(relPath)) {
      relPath = `/.tracking-harness/uploads/${stamp}_${createId("u")}_${safeName}`;
    }

    const resolved = resolveAttachmentMimeAndKind(safeName, body.mimeType);
    const effectiveMimeType = resolved.mimeType;
    const writeRes = targetFs.writeBinary
      ? await targetFs.writeBinary(relPath, decoded)
      : await targetFs.write(relPath, decoded.toString("utf8"));
    if (writeRes.error) {
      return reply.status(500).send({ error: `写入附件失败：${writeRes.error}` });
    }

    const attachment: AttachmentRef = {
      id: createId("att"),
      kind: resolved.kind,
      name: displayName,
      path: writeRes.path ?? relPath,
      mimeType: effectiveMimeType,
      sizeBytes: decoded.byteLength
    };
    return attachment;
  });
}
