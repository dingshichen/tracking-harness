import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type {
  AuthTokensResponse,
  ControlModelSummary,
  ControlProviderSummary,
  ManagedRuntimeContext,
  OrganizationSummary
} from "@tracking-harness/protocol";
import { createControlPlaneServer, LocalProcessSandboxLifecycleManager } from "../index.js";
import { cleanups, registerControlPlaneCleanup } from "./helpers/control-plane-helpers.js";

registerControlPlaneCleanup();

/**
 * 组织级“会话任务自动模式判定模型 / 默认生图模型 / 默认生视频模型”配置校验、
 * selected_users 系统能力隔离下发（不暴露到普通聊天模型列表）、LLM 网关鉴权放行与媒体协议透传回归测试。
 *
 * @author ding.shichen
 */
describe("apps/control-plane session & media default models", () => {
  it("validates org model roles, isolates selected_users into systemModels, and proxies Gemini/OpenAI media safely", async () => {
    // 1. 启动独立跨源下载服务器，验证 Gemini Files 302 重定向时严格剥离上游凭据
    const cdnReceivedHeaders: Array<Record<string, string | string[] | undefined>> = [];
    const cdnServer = http.createServer((req, res) => {
      cdnReceivedHeaders.push(req.headers);
      res.writeHead(200, { "Content-Type": "video/mp4" });
      res.end(Buffer.from("FAKE_MP4_BINARY_FROM_CDN"));
    });
    await new Promise<void>((resolve) => cdnServer.listen(0, "127.0.0.1", resolve));
    const cdnAddr = cdnServer.address();
    const cdnBaseUrl = `http://127.0.0.1:${typeof cdnAddr === "object" && cdnAddr ? cdnAddr.port : 0}`;
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          cdnServer.close(() => resolve());
        })
    );

    // 2. 启动模拟上游服务（覆盖 OpenAI 生图/编辑/生视频 + Gemini Veo 异步与文件下载重定向）
    const upstreamRequests: Array<{
      method: string;
      url: string;
      headers: Record<string, string | string[] | undefined>;
      rawBody: string;
    }> = [];
    const upstreamServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const rawBody = Buffer.concat(chunks).toString("utf8");
        const url = req.url ?? "";
        upstreamRequests.push({
          method: req.method ?? "",
          url,
          headers: req.headers,
          rawBody
        });

        if (url.includes("/images/generations")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              data: [{ b64_json: Buffer.from("OPENAI_PNG").toString("base64") }]
            })
          );
          return;
        }
        if (url.includes("/images/edits")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              data: [{ b64_json: Buffer.from("OPENAI_EDITED_PNG").toString("base64") }]
            })
          );
          return;
        }
        if (url.endsWith("/videos") && req.method === "POST") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: "vid_job_1", status: "completed" }));
          return;
        }
        if (url.endsWith("/videos/vid_job_1/content") && req.method === "GET") {
          res.writeHead(200, { "Content-Type": "video/mp4" });
          res.end(Buffer.from("OPENAI_MP4_BYTES"));
          return;
        }
        if (url.includes(":predictLongRunning")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ name: "operations/veo-op-1", done: false }));
          return;
        }
        if (url.includes("/files/veo-file-1:download")) {
          res.writeHead(302, { Location: `${cdnBaseUrl}/signed-video.mp4` });
          res.end();
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((resolve) => upstreamServer.listen(0, "127.0.0.1", resolve));
    const upAddr = upstreamServer.address();
    const upstreamBaseUrl = `http://127.0.0.1:${typeof upAddr === "object" && upAddr ? upAddr.port : 0}`;
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          upstreamServer.close(() => resolve());
        })
    );

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-media-defaults-"));
    const manager = new LocalProcessSandboxLifecycleManager(tmpDir);
    const cp = await createControlPlaneServer({ sandboxManager: manager });
    const baseUrl = await cp.listen(0, "127.0.0.1");
    cleanups.push(async () => {
      await cp.close();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const boot = (await (
      await fetch(`${baseUrl}/api/auth/bootstrap`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          orgName: "Media Lab",
          email: "owner@media.test",
          displayName: "Owner",
          password: "Password123!"
        })
      })
    ).json()) as AuthTokensResponse;

    await fetch(`${baseUrl}/api/admin/users`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${boot.accessToken}`
      },
      body: JSON.stringify({
        email: "member@media.test",
        displayName: "Member",
        password: "Password123!",
        orgRole: "member"
      })
    });
    const memberAuth = (await (
      await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "member@media.test", password: "Password123!" })
      })
    ).json()) as AuthTokensResponse;

    const createProvider = async (
      name: string,
      type: "openai" | "google-genai" | "anthropic",
      apiKey: string
    ) =>
      (await (
        await fetch(`${baseUrl}/api/admin/providers`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${boot.accessToken}`
          },
          body: JSON.stringify({ name, type, baseUrl: upstreamBaseUrl, apiKey })
        })
      ).json()) as ControlProviderSummary;

    const openaiProv = await createProvider("Org OpenAI", "openai", "sk-openai-secret-111");
    const geminiProv = await createProvider("Org Gemini", "google-genai", "AIza-gemini-secret-222");
    const anthropicProv = await createProvider("Org Claude", "anthropic", "sk-ant-secret-333");

    const createModel = async (payload: Record<string, unknown>) =>
      (await (
        await fetch(`${baseUrl}/api/admin/models`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${boot.accessToken}`
          },
          body: JSON.stringify(payload)
        })
      ).json()) as ControlModelSummary;

    // 公开聊天模型（全员可见）
    const chatModel = await createModel({
      providerId: openaiProv.id,
      modelKey: "gpt-5",
      label: "GPT-5",
      visibility: "org_all",
      enabled: true
    });
    // 自动判定模型（设为 selected_users 且不授权给 member）
    const classifierModel = await createModel({
      providerId: openaiProv.id,
      modelKey: "gpt-5-nano",
      label: "GPT-5 Nano Classifier",
      visibility: "selected_users",
      grantedUserIds: [],
      enabled: true
    });
    // 默认生图模型（OpenAI，设为 selected_users 且不授权给 member）
    const imageModel = await createModel({
      providerId: openaiProv.id,
      modelKey: "gpt-image-1",
      label: "GPT Image 1",
      outputModalities: ["image"],
      supportsImageGeneration: true,
      visibility: "selected_users",
      grantedUserIds: [],
      enabled: true
    });
    // 默认生视频模型（Google Veo，设为 selected_users 且不授权给 member）
    const videoModel = await createModel({
      providerId: geminiProv.id,
      modelKey: "veo-3.0-generate-001",
      label: "Veo 3.0",
      outputModalities: ["video"],
      supportsVideoGeneration: true,
      visibility: "selected_users",
      grantedUserIds: [],
      enabled: true
    });
    // 另一个未授权、也未设为任何组织系统角色的私密模型（必须继续返回 403）
    const privateUnassignedModel = await createModel({
      providerId: openaiProv.id,
      modelKey: "o3-pro",
      label: "Private o3-pro",
      visibility: "selected_users",
      grantedUserIds: [],
      enabled: true
    });
    // 不支持媒体协议的 Anthropic 模型（即使标记了 image 输出也应被拒绝）
    const anthropicFakeImgModel = await createModel({
      providerId: anthropicProv.id,
      modelKey: "claude-sonnet-4-5",
      label: "Claude Sonnet",
      outputModalities: ["text", "image"],
      supportsImageGeneration: true,
      visibility: "org_all",
      enabled: true
    });

    // 3. 校验非法配置被精确拦截
    const invalidImageRes = await fetch(`${baseUrl}/api/admin/organization`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${boot.accessToken}`
      },
      body: JSON.stringify({ defaultImageModelId: chatModel.id })
    });
    expect(invalidImageRes.status).toBe(400);

    const invalidProtoImageRes = await fetch(`${baseUrl}/api/admin/organization`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${boot.accessToken}`
      },
      body: JSON.stringify({ defaultImageModelId: anthropicFakeImgModel.id })
    });
    expect(invalidProtoImageRes.status).toBe(400);

    const invalidVideoRes = await fetch(`${baseUrl}/api/admin/organization`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${boot.accessToken}`
      },
      body: JSON.stringify({ defaultVideoModelId: imageModel.id })
    });
    expect(invalidVideoRes.status).toBe(400);

    // 4. 合法保存三项默认模型配置
    const updateOrgRes = await fetch(`${baseUrl}/api/admin/organization`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${boot.accessToken}`
      },
      body: JSON.stringify({
        autoPermissionClassifierModelId: classifierModel.id,
        defaultImageModelId: imageModel.id,
        defaultVideoModelId: videoModel.id
      })
    });
    expect(updateOrgRes.status).toBe(200);
    const updatedOrg = (await updateOrgRes.json()) as OrganizationSummary;
    expect(updatedOrg.autoPermissionClassifierModelId).toBe(classifierModel.id);
    expect(updatedOrg.defaultImageModelId).toBe(imageModel.id);
    expect(updatedOrg.defaultVideoModelId).toBe(videoModel.id);

    // 5. 普通成员获取 runtime-context：
    //    - 普通 models 仅含全员可见模型，绝不泄露 3 个 selected_users 模型
    //    - systemModels 含这 3 个系统能力模型，且三个默认 ID 精确下发
    const runtimeCtx = (await (
      await fetch(`${baseUrl}/api/me/runtime-context`, {
        headers: { Authorization: `Bearer ${memberAuth.accessToken}` }
      })
    ).json()) as ManagedRuntimeContext;

    const visibleModelIds = runtimeCtx.models.map((m) => m.id);
    expect(visibleModelIds).toContain(chatModel.id);
    expect(visibleModelIds).not.toContain(classifierModel.id);
    expect(visibleModelIds).not.toContain(imageModel.id);
    expect(visibleModelIds).not.toContain(videoModel.id);
    expect(visibleModelIds).not.toContain(privateUnassignedModel.id);

    expect(runtimeCtx.autoPermissionClassifierModelId).toBe(classifierModel.id);
    expect(runtimeCtx.defaultImageModelId).toBe(imageModel.id);
    expect(runtimeCtx.defaultVideoModelId).toBe(videoModel.id);
    const systemModelIds = (runtimeCtx.systemModels ?? []).map((m) => m.id);
    expect(systemModelIds.sort()).toEqual([classifierModel.id, imageModel.id, videoModel.id].sort());

    const llmToken = runtimeCtx.llmToken!;
    expect(llmToken).toBeTruthy();

    // 6. 网关鉴权：未授权且非系统角色的 selected_users 模型必须返回 403
    const deniedRes = await fetch(
      `${baseUrl}/llm/openai/${encodeURIComponent(privateUnassignedModel.id)}/chat/completions`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${llmToken}`
        },
        body: JSON.stringify({ model: "o3-pro", messages: [{ role: "user", content: "hi" }] })
      }
    );
    expect(deniedRes.status).toBe(403);

    // 7. 网关放行并无损透传 OpenAI /images/generations（不可注入 max_tokens / prompt_cache_key）
    const imgGenRes = await fetch(
      `${baseUrl}/llm/openai/${encodeURIComponent(imageModel.id)}/images/generations`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${llmToken}`,
          "x-harness-session-id": "sess-media-1"
        },
        body: JSON.stringify({ model: "gpt-image-1", prompt: "a red fox", n: 1 })
      }
    );
    expect(imgGenRes.status).toBe(200);
    const imgGenReq = upstreamRequests.find((r) => r.url.includes("/images/generations"))!;
    const imgGenJson = JSON.parse(imgGenReq.rawBody) as Record<string, unknown>;
    expect(imgGenJson.max_tokens).toBeUndefined();
    expect(imgGenJson.prompt_cache_key).toBeUndefined();
    expect(imgGenReq.headers.authorization).toBe("Bearer sk-openai-secret-111");

    // 8. 网关无损透传 OpenAI /images/edits multipart/form-data
    const editForm = new FormData();
    editForm.append("model", "gpt-image-1");
    editForm.append("prompt", "add sunglasses");
    editForm.append("image", new Blob([Buffer.from("REF_IMG")], { type: "image/png" }), "ref.png");
    const imgEditRes = await fetch(
      `${baseUrl}/llm/openai/${encodeURIComponent(imageModel.id)}/images/edits`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${llmToken}` },
        body: editForm
      }
    );
    expect(imgEditRes.status).toBe(200);
    const imgEditReq = upstreamRequests.find((r) => r.url.includes("/images/edits"))!;
    expect(String(imgEditReq.headers["content-type"] ?? "")).toContain("multipart/form-data");
    expect(imgEditReq.rawBody).toContain("add sunglasses");

    // 9. 网关透传 Gemini Veo :predictLongRunning 与文件下载 302 跨源安全重定向（剥离 x-goog-api-key）
    const veoRes = await fetch(
      `${baseUrl}/llm/google-genai/${encodeURIComponent(videoModel.id)}/v1beta/models/veo-3.0-generate-001:predictLongRunning`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": llmToken
        },
        body: JSON.stringify({ instances: [{ prompt: "ocean waves" }] })
      }
    );
    expect(veoRes.status).toBe(200);
    const veoReq = upstreamRequests.find((r) => r.url.includes(":predictLongRunning"))!;
    expect(JSON.parse(veoReq.rawBody)).toEqual({ instances: [{ prompt: "ocean waves" }] });
    expect(veoReq.headers["x-goog-api-key"]).toBe("AIza-gemini-secret-222");

    const fileDownloadRes = await fetch(
      `${baseUrl}/llm/google-genai/${encodeURIComponent(videoModel.id)}/v1beta/files/veo-file-1:download?alt=media`,
      {
        method: "GET",
        headers: { "x-goog-api-key": llmToken }
      }
    );
    expect(fileDownloadRes.status).toBe(200);
    expect(Buffer.from(await fileDownloadRes.arrayBuffer()).toString("utf8")).toBe(
      "FAKE_MP4_BINARY_FROM_CDN"
    );
    expect(cdnReceivedHeaders).toHaveLength(1);
    expect(cdnReceivedHeaders[0]?.["x-goog-api-key"]).toBeUndefined();
    expect(cdnReceivedHeaders[0]?.authorization).toBeUndefined();

    // 10. 当默认生图模型被停用后，runtime-context 自动降级为 null 且移出 systemModels
    await createModel({
      id: imageModel.id,
      providerId: openaiProv.id,
      modelKey: "gpt-image-1",
      label: "GPT Image 1",
      outputModalities: ["image"],
      supportsImageGeneration: true,
      visibility: "selected_users",
      grantedUserIds: [],
      enabled: false
    });
    const afterDisableCtx = (await (
      await fetch(`${baseUrl}/api/me/runtime-context`, {
        headers: { Authorization: `Bearer ${memberAuth.accessToken}` }
      })
    ).json()) as ManagedRuntimeContext;
    expect(afterDisableCtx.defaultImageModelId).toBeNull();
    expect((afterDisableCtx.systemModels ?? []).some((m) => m.id === imageModel.id)).toBe(false);
  });
});
