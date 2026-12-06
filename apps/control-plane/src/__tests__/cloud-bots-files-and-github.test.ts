import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type {
  AttachmentRef,
  BotDetail,
  BotTicketCard,
  ManagedRuntimeContext,
  SessionDetail,
  SessionSummary
} from "@tracking-harness/protocol";
import { registerCloudBotCleanup, rpcCall, waitForCondition, setupSuperagentCluster } from "./helpers/cloud-bots-helpers.js";

registerCloudBotCleanup();

describe("Super-agent Cloud Bot attachments, deliverables & GitHub worker injection", () => {
  it("stores group attachments in cc_chat_attachments without waking bots and stages them only for the addressed bot (#385)", async () => {
    const { baseUrl, tempDir, db, sandboxManager, alice, bob } = await setupSuperagentCluster();
    const botResA = await rpcCall<{ bot: BotDetail }>(baseUrl, alice.accessToken, "bot.create", {
      name: "前哨助手A",
      instructions: "负责前缀响应"
    });
    const botResB = await rpcCall<{ bot: BotDetail }>(baseUrl, alice.accessToken, "bot.create", {
      name: "复核助手B",
      instructions: "负责读取附件清单并汇报"
    });
    const botA = botResA.bot;
    const botB = botResB.bot;

    const group = await rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.create", {
      kind: "group",
      title: "多Bot附件协同群",
      participantUserIds: [bob.user.id],
      participantBotIds: [botA.id, botB.id]
    });

    const botSpacesRes = await db.query<{ id: string; runtime_space_id: string }>(
      "SELECT id, runtime_space_id FROM cc_bots WHERE id = ANY($1::text[])",
      [[botA.id, botB.id]]
    );
    const spaceByBot = new Map(botSpacesRes.rows.map((r) => [r.id, r.runtime_space_id]));
    const spaceA = spaceByBot.get(botA.id)!;
    const spaceB = spaceByBot.get(botB.id)!;

    const ensureSpy = vi.spyOn(sandboxManager, "ensureSandbox");
    const secretToken = "CHECKLIST_SECRET_ALPHA_385";
    const uploadRes = await fetch(`${baseUrl}/upload`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${alice.accessToken}`
      },
      body: JSON.stringify({
        sessionId: group.id,
        name: "release-checklist.md",
        mimeType: "text/markdown",
        contentBase64: Buffer.from(`# 上线核对清单\n密语：${secretToken}\n`, "utf8").toString("base64")
      })
    });
    expect(uploadRes.status).toBe(200);
    const uploadedAtt = (await uploadRes.json()) as AttachmentRef;
    expect(uploadedAtt.path).toMatch(/^\/chat-attachments\/att_[^/]+\/release-checklist\.md$/);
    expect(ensureSpy).not.toHaveBeenCalled();

    const attDbRes = await db.query<{ id: string; session_id: string }>(
      "SELECT id, session_id FROM cc_chat_attachments WHERE id = $1",
      [uploadedAtt.id]
    );
    expect(attDbRes.rows).toHaveLength(1);
    expect(attDbRes.rows[0]?.session_id).toBe(group.id);

    // 确认未写入任何 Bot 私有工作区
    for (const spaceId of [spaceA, spaceB]) {
      const uploadsDir = path.join(tempDir, "sandboxes", spaceId, ".tracking-harness", "uploads");
      const exists = await fs
        .access(uploadsDir)
        .then(() => true)
        .catch(() => false);
      expect(exists).toBe(false);
    }

    ensureSpy.mockClear();
    await rpcCall(baseUrl, alice.accessToken, "session.send", {
      sessionId: group.id,
      content: `@${botB.name} [sa-read-attachment] 请帮我核对这份清单`,
      attachments: [uploadedAtt]
    });

    // 群内另一成员（Bob）可直接预览与读取附件，不唤醒任何 Bot
    const bobPreview = await rpcCall<{ kind: string; textContent?: string }>(
      baseUrl,
      bob.accessToken,
      "workspace.previewFile",
      { sessionId: group.id, path: uploadedAtt.path }
    );
    expect(bobPreview.kind).toBe("text");
    expect(bobPreview.textContent).toContain(secretToken);

    const bobRead = await rpcCall<{ content: string }>(
      baseUrl,
      bob.accessToken,
      "workspace.readFile",
      { sessionId: group.id, path: uploadedAtt.path, encoding: "utf8" }
    );
    expect(bobRead.content).toContain(secretToken);

    // 仅被点名的 Bot B 执行任务并读到附件内容；Bot A 未被唤醒或拉起沙箱
    const afterReply = await waitForCondition(
      () =>
        rpcCall<SessionDetail>(baseUrl, bob.accessToken, "session.get", {
          sessionId: group.id
        }),
      (detail) =>
        detail.events.some(
          (e) =>
            e.event.type === "message.completed" &&
            e.event.sender?.kind === "bot" &&
            e.event.sender.id === botB.id &&
            e.event.content.includes(secretToken)
        )
    );
    expect(
      afterReply.events.some(
        (e) =>
          e.event.type === "message.completed" &&
          e.event.sender?.kind === "bot" &&
          e.event.sender.id === botB.id &&
          e.event.content.includes(secretToken)
      )
    ).toBe(true);
    expect(ensureSpy.mock.calls.some((call) => call[1] === spaceA)).toBe(false);
    ensureSpy.mockRestore();
  }, 40_000);

  it("includes user-uploaded attachments in group and bot_dm libraryFiles and clears them after history reset (#386)", async () => {
    const { baseUrl, db, alice, bob } = await setupSuperagentCluster();
    const { bot } = await rpcCall<{ bot: BotDetail }>(baseUrl, alice.accessToken, "bot.create", {
      name: "资料库测试助手",
      instructions: "整理文件"
    });
    const group = await rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.create", {
      kind: "group",
      title: "资料库群",
      participantUserIds: [bob.user.id],
      participantBotIds: [bot.id]
    });

    // 1. 群聊用户上传并发出附件 -> 双方资料库可见且可预览
    const grpUpRes = await fetch(`${baseUrl}/upload`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${alice.accessToken}`
      },
      body: JSON.stringify({
        sessionId: group.id,
        name: "group-user-spec.md",
        mimeType: "text/markdown",
        contentBase64: Buffer.from("# 群聊用户附件\n内容正文", "utf8").toString("base64")
      })
    });
    expect(grpUpRes.status).toBe(200);
    const grpAtt = (await grpUpRes.json()) as AttachmentRef;
    expect(grpAtt.path).toContain("/chat-attachments/");

    await rpcCall(baseUrl, alice.accessToken, "session.send", {
      sessionId: group.id,
      content: "请查收群附件",
      attachments: [grpAtt]
    });

    const bobGroupDetail = await rpcCall<SessionDetail>(baseUrl, bob.accessToken, "session.get", {
      sessionId: group.id
    });
    expect(bobGroupDetail.libraryFiles?.some((f) => f.path === grpAtt.path)).toBe(true);
    const grpPreview = await rpcCall<{ kind: string; textContent?: string }>(
      baseUrl,
      bob.accessToken,
      "workspace.previewFile",
      { sessionId: group.id, path: grpAtt.path }
    );
    expect(grpPreview.kind).toBe("text");
    expect(grpPreview.textContent).toContain("群聊用户附件");

    // 2. bot_dm 用户上传（/.tracking-harness/uploads/...）并发出附件 -> 资料库可见且可预览，同时保留 Bot 产出文件
    const dmUpRes = await fetch(`${baseUrl}/upload`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${alice.accessToken}`
      },
      body: JSON.stringify({
        sessionId: bot.dmSessionId,
        name: "dm-user-brief.txt",
        mimeType: "text/plain",
        contentBase64: Buffer.from("DM 用户上传文本内容", "utf8").toString("base64")
      })
    });
    expect(dmUpRes.status).toBe(200);
    const dmAtt = (await dmUpRes.json()) as AttachmentRef;
    expect(dmAtt.path).toContain("/.tracking-harness/uploads/");

    await rpcCall(baseUrl, alice.accessToken, "session.send", {
      sessionId: bot.dmSessionId,
      content: "[sa-write:/dm-bot-output.md] 帮我生成对照报告",
      attachments: [dmAtt]
    });

    const dmDetail = await waitForCondition(
      () =>
        rpcCall<SessionDetail>(baseUrl, alice.accessToken, "session.get", {
          sessionId: bot.dmSessionId
        }),
      (d) =>
        Boolean(d.libraryFiles?.some((f) => f.path === dmAtt.path)) &&
        Boolean(d.libraryFiles?.some((f) => f.name === "dm-bot-output.md"))
    );
    expect(dmDetail.libraryFiles?.some((f) => f.path === dmAtt.path)).toBe(true);
    expect(dmDetail.libraryFiles?.some((f) => f.name === "dm-bot-output.md")).toBe(true);

    const dmAttPreview = await rpcCall<{ kind: string; textContent?: string }>(
      baseUrl,
      alice.accessToken,
      "workspace.previewFile",
      { sessionId: bot.dmSessionId, path: dmAtt.path }
    );
    expect(dmAttPreview.kind).toBe("text");
    expect(dmAttPreview.textContent).toContain("DM 用户上传文本内容");

    // 3. 模拟单向清空历史后，不再返回已清空消息中的用户附件；未清空成员不受影响
    await db.query(
      `UPDATE cc_session_participants
       SET cleared_before_seq = (SELECT last_seq FROM cc_cloud_sessions WHERE id = $1)
       WHERE session_id = $1 AND participant_type = 'user' AND participant_id = $2`,
      [group.id, alice.user.id]
    );
    const aliceClearedGroup = await rpcCall<SessionDetail>(baseUrl, alice.accessToken, "session.get", {
      sessionId: group.id
    });
    expect(aliceClearedGroup.libraryFiles ?? []).toHaveLength(0);
    const bobUnchangedGroup = await rpcCall<SessionDetail>(baseUrl, bob.accessToken, "session.get", {
      sessionId: group.id
    });
    expect(bobUnchangedGroup.libraryFiles?.some((f) => f.path === grpAtt.path)).toBe(true);
  }, 40_000);

  it("never wakes disabled or unrelated stopped group bots when previewing or reading non-db files (#387)", async () => {
    const { cp, baseUrl, adminAuth, db, sandboxManager, alice, bob } = await setupSuperagentCluster();
    const { bot: botDisabled } = await rpcCall<{ bot: BotDetail }>(
      baseUrl,
      alice.accessToken,
      "bot.create",
      { name: "已停用Bot", instructions: "测试停用" }
    );
    const { bot: botStopped } = await rpcCall<{ bot: BotDetail }>(
      baseUrl,
      alice.accessToken,
      "bot.create",
      { name: "休眠Bot", instructions: "测试休眠" }
    );
    const { bot: botOwner } = await rpcCall<{ bot: BotDetail }>(
      baseUrl,
      alice.accessToken,
      "bot.create",
      { name: "归属Bot", instructions: "负责产出文件" }
    );

    const group = await rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.create", {
      kind: "group",
      title: "防误唤醒测试群",
      participantUserIds: [bob.user.id],
      participantBotIds: [botDisabled.id, botStopped.id, botOwner.id]
    });

    // 停用 botDisabled，并确保三个 Bot 沙箱当前均处于 stopped 状态
    const disableRes = await fetch(`${baseUrl}/api/admin/bots/${botDisabled.id}/disable`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({ reason: "测试停用" })
    });
    expect(disableRes.status).toBe(200);

    const spaceRows = await db.query<{ id: string; runtime_space_id: string }>(
      "SELECT id, runtime_space_id FROM cc_bots WHERE id = ANY($1::text[])",
      [[botDisabled.id, botStopped.id, botOwner.id]]
    );
    const spaceMap = new Map(spaceRows.rows.map((r) => [r.id, r.runtime_space_id]));
    const disabledSpace = spaceMap.get(botDisabled.id)!;
    const stoppedSpace = spaceMap.get(botStopped.id)!;
    const ownerSpace = spaceMap.get(botOwner.id)!;

    // 场景 A：历史遗留非 /chat-attachments/ 群聊用户附件（无明确归属 Bot）
    const legacyPath = "/.tracking-harness/uploads/legacy-387.txt";
    await cp.superagentOrchestrator.eventStore.append(group.id, "run_legacy_387", {
      type: "message.user",
      messageId: "msg_legacy_387",
      content: "旧版附件",
      attachments: [
        {
          id: "att_legacy_387",
          kind: "file",
          name: "legacy-387.txt",
          path: legacyPath,
          mimeType: "text/plain",
          sizeBytes: 12
        }
      ]
    });

    const ensureSpy = vi.spyOn(sandboxManager, "ensureSandbox");
    await expect(
      rpcCall(baseUrl, alice.accessToken, "workspace.previewFile", {
        sessionId: group.id,
        path: legacyPath
      })
    ).rejects.toThrow();
    await expect(
      rpcCall(baseUrl, alice.accessToken, "workspace.readFile", {
        sessionId: group.id,
        path: legacyPath
      })
    ).rejects.toThrow();
    expect(ensureSpy).not.toHaveBeenCalled();

    // 场景 B：由 botOwner 明确产出的文件，预览失败/重试只找 botOwner，绝不唤醒 botDisabled 或 botStopped
    const producedPath = "/work/t1/owner-only.md";
    await cp.superagentOrchestrator.eventStore.append(group.id, "run_owner_387", {
      type: "bot.file.produced",
      file: {
        fileId: "file_owner_387",
        path: producedPath,
        name: "owner-only.md",
        category: "page",
        botId: botOwner.id,
        mimeType: "text/markdown",
        sizeBytes: 32,
        createdAt: new Date().toISOString()
      }
    });

    ensureSpy.mockClear();
    await expect(
      rpcCall(baseUrl, alice.accessToken, "workspace.previewFile", {
        sessionId: group.id,
        path: producedPath
      })
    ).rejects.toThrow();
    expect(ensureSpy.mock.calls.every((call) => call[1] === ownerSpace)).toBe(true);
    expect(ensureSpy.mock.calls.some((call) => call[1] === disabledSpace)).toBe(false);
    expect(ensureSpy.mock.calls.some((call) => call[1] === stoppedSpace)).toBe(false);

    // 停用 botOwner 后再尝试预览或读取其产出文件，也不得唤醒 botOwner
    const disableOwnerRes = await fetch(`${baseUrl}/api/admin/bots/${botOwner.id}/disable`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({ reason: "停用归属 Bot" })
    });
    expect(disableOwnerRes.status).toBe(200);

    ensureSpy.mockClear();
    await expect(
      rpcCall(baseUrl, alice.accessToken, "workspace.previewFile", {
        sessionId: group.id,
        path: producedPath
      })
    ).rejects.toThrow();
    await expect(
      rpcCall(baseUrl, alice.accessToken, "workspace.readFile", {
        sessionId: group.id,
        path: producedPath
      })
    ).rejects.toThrow();
    expect(ensureSpy).not.toHaveBeenCalled();
    ensureSpy.mockRestore();
  }, 40_000);

  it("injects user GitHub connection strictly to owned Bot Workers and blocks Router, shared Bots, and non-owner followups (#379)", async () => {
    const alicePat = "ghp_alice_owned_bot_secret_379";
    const bobPat = "ghp_bob_personal_secret_379";
    const ghMockServer = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/user" && req.method === "GET") {
        const auth = String(req.headers.authorization ?? "");
        if (auth === `Bearer ${alicePat}`) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ login: "alice-gh", name: "Alice GH" }));
          return;
        }
        if (auth === `Bearer ${bobPat}`) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ login: "bob-gh", name: "Bob GH" }));
          return;
        }
        res.writeHead(401);
        res.end("Unauthorized");
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => ghMockServer.listen(0, "127.0.0.1", () => resolve()));
    const ghAddr = ghMockServer.address();
    if (!ghAddr || typeof ghAddr === "string") throw new Error("Failed to bind ghMockServer");
    const mockGhOrigin = `http://127.0.0.1:${ghAddr.port}`;
    const mockGhMcpUrl = `${mockGhOrigin}/mcp/`;

    const originalFetch = globalThis.fetch;
    const capturedCalls: Array<{
      endpoint: "router/deliver" | "worker/launch" | "worker/deliver";
      payload: Record<string, unknown>;
      runtimeContext?: ManagedRuntimeContext;
    }> = [];
    type FetchInput = Parameters<typeof fetch>[0];
    type FetchInit = Parameters<typeof fetch>[1];
    const decodeRuntimeHeader = (
      headers: NonNullable<FetchInit>["headers"] | undefined
    ): ManagedRuntimeContext | undefined => {
      if (!headers) return undefined;
      let raw = "";
      if (typeof (headers as { get?: unknown }).get === "function") {
        raw = ((headers as { get: (k: string) => string | null }).get("x-harness-runtime-context") ?? "");
      } else if (Array.isArray(headers)) {
        const hit = headers.find(([k]) => String(k).toLowerCase() === "x-harness-runtime-context");
        raw = hit?.[1] ?? "";
      } else {
        for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
          if (k.toLowerCase() === "x-harness-runtime-context" && typeof v === "string") {
            raw = v;
            break;
          }
        }
      }
      if (!raw) return undefined;
      try {
        return JSON.parse(Buffer.from(raw, "base64").toString("utf8")) as ManagedRuntimeContext;
      } catch {
        return undefined;
      }
    };
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input: FetchInput, init?: FetchInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (
          url.includes("/internal/superagent/router/deliver") ||
          url.includes("/internal/superagent/worker/launch") ||
          url.includes("/internal/superagent/worker/deliver")
        ) {
          const endpoint = url.includes("/router/deliver")
            ? "router/deliver"
            : url.includes("/worker/launch")
              ? "worker/launch"
              : "worker/deliver";
          if (typeof init?.body === "string") {
            capturedCalls.push({
              endpoint,
              payload: JSON.parse(init.body) as Record<string, unknown>,
              runtimeContext: decodeRuntimeHeader(init.headers)
            });
          }
        }
        return originalFetch(input as Parameters<typeof originalFetch>[0], init);
      });

    try {
      const { baseUrl, alice, bob } = await setupSuperagentCluster({
        githubConnection: {
          apiBaseUrl: mockGhOrigin,
          mcpUrl: mockGhMcpUrl
        }
      });

      // Alice 与 Bob 各自连接自己的 GitHub
      const aliceConnRes = await fetch(`${baseUrl}/api/me/cloud-connections/github/pat`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${alice.accessToken}`
        },
        body: JSON.stringify({ token: alicePat })
      });
      expect(aliceConnRes.status).toBe(200);

      const bobConnRes = await fetch(`${baseUrl}/api/me/cloud-connections/github/pat`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${bob.accessToken}`
        },
        body: JSON.stringify({ token: bobPat })
      });
      expect(bobConnRes.status).toBe(200);

      // Alice 创建自己拥有的 Bot，并分享给 Bob
      const { bot: aliceBot } = await rpcCall<{ bot: BotDetail; session: SessionSummary }>(
        baseUrl,
        alice.accessToken,
        "bot.create",
        { name: "代码助手", instructions: "只处理研发任务" }
      );
      await rpcCall<BotDetail>(baseUrl, alice.accessToken, "bot.update", {
        botId: aliceBot.id,
        shareScope: "users",
        sharedUserIds: [bob.user.id]
      });
      const bobSharedBot = await rpcCall<BotDetail>(baseUrl, bob.accessToken, "bot.get", {
        botId: aliceBot.id
      });
      expect(bobSharedBot.isOwner).toBe(false);

      // 场景 1：Alice 本人触发自有 Bot -> Router 不注入连接；Worker 获得 alice-gh 且令牌可解析出 alicePat
      const aliceSend = await rpcCall<{ messageId: string; threadRootId: string }>(
        baseUrl,
        alice.accessToken,
        "session.send",
        {
          sessionId: aliceBot.dmSessionId,
          content: "[sa-task] 帮我查看 PR"
        }
      );
      await waitForCondition(
        () =>
          rpcCall<BotTicketCard[]>(baseUrl, alice.accessToken, "bot.ticket.list", {
            sessionId: aliceBot.dmSessionId
          }),
        (list) => list.length >= 1 && list.every((t) => t.state === "completed")
      );

      const routerCall = capturedCalls.find((c) => c.endpoint === "router/deliver");
      expect(routerCall).toBeDefined();
      const routerRt = routerCall?.runtimeContext;
      expect(routerRt?.llmToken).toBeTruthy();
      expect(routerRt?.cloudConnections ?? []).toEqual([]);
      const routerResolveRes = await fetch(`${baseUrl}/mcp-oauth/resolve`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${routerRt?.llmToken ?? ""}`
        },
        body: JSON.stringify({ mcpServerId: "github" })
      });
      expect(await routerResolveRes.json()).toMatchObject({
        connected: false,
        authorizationHeader: null
      });

      const ownerLaunch = capturedCalls.find(
        (c) =>
          c.endpoint === "worker/launch" &&
          String(c.payload.text ?? "").includes("帮我查看 PR")
      );
      expect(ownerLaunch).toBeDefined();
      expect(ownerLaunch?.payload.connections).toEqual([
        expect.objectContaining({
          id: "github",
          name: "GitHub",
          transport: "streamable_http",
          url: mockGhMcpUrl,
          templateId: "cloud-one-click:github",
          enabled: true
        })
      ]);
      const ownerWorkerRt = ownerLaunch?.runtimeContext;
      expect(ownerWorkerRt?.cloudConnections?.map((c) => c.id)).toEqual(["github"]);
      const ownerResolveRes = await fetch(`${baseUrl}/mcp-oauth/resolve`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${ownerWorkerRt?.llmToken ?? ""}`
        },
        body: JSON.stringify({ mcpServerId: "github" })
      });
      expect(await ownerResolveRes.json()).toMatchObject({
        connected: true,
        authorizationHeader: `Bearer ${alicePat}`
      });

      // 场景 2：Bob 在分享给他的 aliceBot 私聊触发 Worker -> 绝不获得 Alice 或 Bob 的 GitHub 连接
      capturedCalls.length = 0;
      await rpcCall(baseUrl, bob.accessToken, "session.send", {
        sessionId: bobSharedBot.dmSessionId,
        content: "[sa-task] 检查共享任务"
      });
      await waitForCondition(
        () =>
          rpcCall<BotTicketCard[]>(baseUrl, bob.accessToken, "bot.ticket.list", {
            sessionId: bobSharedBot.dmSessionId
          }),
        (list) => list.length >= 1 && list.every((t) => t.state === "completed")
      );

      const sharedLaunch = capturedCalls.find((c) => c.endpoint === "worker/launch");
      expect(sharedLaunch).toBeDefined();
      expect(sharedLaunch?.payload.connections).toEqual([]);
      const sharedWorkerRt = sharedLaunch?.runtimeContext;
      expect(sharedWorkerRt?.cloudConnections ?? []).toEqual([]);
      const sharedResolveRes = await fetch(`${baseUrl}/mcp-oauth/resolve`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${sharedWorkerRt?.llmToken ?? ""}`
        },
        body: JSON.stringify({ mcpServerId: "github" })
      });
      expect(await sharedResolveRes.json()).toMatchObject({
        connected: false,
        authorizationHeader: null
      });

      // 场景 3：同一群聊中，Alice 先触发 aliceBot 后 Bob 话题追问 -> deliver 也不得带任何 GitHub 连接
      const group = await rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.create", {
        kind: "group",
        title: "GitHub 隔离测试群",
        participantBotIds: [aliceBot.id],
        participantUserIds: [bob.user.id]
      });
      capturedCalls.length = 0;
      const groupAliceMsg = await rpcCall<{ messageId: string }>(
        baseUrl,
        alice.accessToken,
        "session.send",
        {
          sessionId: group.id,
          content: `@${aliceBot.name} [sa-task] 发起群任务`
        }
      );
      await waitForCondition(
        () =>
          rpcCall<BotTicketCard[]>(baseUrl, alice.accessToken, "bot.ticket.list", {
            sessionId: group.id
          }),
        (list) => list.length >= 1 && list.every((t) => t.state === "completed")
      );
      const groupOwnerLaunch = capturedCalls.find((c) => c.endpoint === "worker/launch");
      expect(groupOwnerLaunch?.payload.connections).toEqual([
        expect.objectContaining({ id: "github", url: mockGhMcpUrl, templateId: "cloud-one-click:github" })
      ]);

      capturedCalls.length = 0;
      await rpcCall(baseUrl, bob.accessToken, "session.send", {
        sessionId: group.id,
        replyToMessageId: groupAliceMsg.messageId,
        content: "我也来追问一句"
      });
      await waitForCondition(
        async () => capturedCalls.filter((c) => c.endpoint === "worker/deliver"),
        (list) => list.length >= 1
      );
      const nonOwnerDeliver = capturedCalls.find((c) => c.endpoint === "worker/deliver")!;
      expect(nonOwnerDeliver.payload.connections).toEqual([]);
      const deliverRt = nonOwnerDeliver.runtimeContext;
      expect(deliverRt?.cloudConnections ?? []).toEqual([]);
      const deliverResolveRes = await fetch(`${baseUrl}/mcp-oauth/resolve`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${deliverRt?.llmToken ?? ""}`
        },
        body: JSON.stringify({ mcpServerId: "github" })
      });
      expect(await deliverResolveRes.json()).toMatchObject({
        connected: false,
        authorizationHeader: null
      });

      // 场景 4：Bob 自己的 Bot 正常获得 bob-gh
      const { bot: bobOwnBot } = await rpcCall<{ bot: BotDetail; session: SessionSummary }>(
        baseUrl,
        bob.accessToken,
        "bot.create",
        { name: "Bob 自有 Bot", instructions: "使用 Bob GitHub" }
      );
      capturedCalls.length = 0;
      await rpcCall(baseUrl, bob.accessToken, "session.send", {
        sessionId: bobOwnBot.dmSessionId,
        content: "[sa-task] 查询 Bob 仓库"
      });
      await waitForCondition(
        () =>
          rpcCall<BotTicketCard[]>(baseUrl, bob.accessToken, "bot.ticket.list", {
            sessionId: bobOwnBot.dmSessionId
          }),
        (list) => list.length >= 1 && list.every((t) => t.state === "completed")
      );
      const bobOwnLaunch = capturedCalls.find((c) => c.endpoint === "worker/launch");
      expect(bobOwnLaunch?.payload.connections).toEqual([
        expect.objectContaining({ id: "github", url: mockGhMcpUrl, templateId: "cloud-one-click:github" })
      ]);
      const bobOwnResolveRes = await fetch(`${baseUrl}/mcp-oauth/resolve`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${bobOwnLaunch?.runtimeContext?.llmToken ?? ""}`
        },
        body: JSON.stringify({ mcpServerId: "github" })
      });
      expect(await bobOwnResolveRes.json()).toMatchObject({
        connected: true,
        authorizationHeader: `Bearer ${bobPat}`
      });
      expect(aliceSend.messageId).toBeTruthy();
    } finally {
      fetchSpy.mockRestore();
      await new Promise<void>((resolve) => ghMockServer.close(() => resolve()));
    }
  }, 45_000);

  it("filters intermediate files and collapses same-deliverable revisions in control-plane session.get for bot_dm and group (#388)", async () => {
    const { cp, baseUrl, db, tempDir, alice, bob } = await setupSuperagentCluster();
    const { bot } = await rpcCall<{ bot: BotDetail }>(baseUrl, alice.accessToken, "bot.create", {
      name: "终稿收敛助手",
      instructions: "输出最终报告并收起草稿"
    });
    const group = await rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.create", {
      kind: "group",
      title: "交付物收敛群",
      participantUserIds: [bob.user.id],
      participantBotIds: [bot.id]
    });

    // 用户先在 Bot 私聊上传附件（无论命名如何，始终保留）
    const upRes = await fetch(`${baseUrl}/upload`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${alice.accessToken}`
      },
      body: JSON.stringify({
        sessionId: bot.dmSessionId,
        name: "draft-user-input.txt",
        mimeType: "text/plain",
        contentBase64: Buffer.from("用户上传输入材料", "utf8").toString("base64")
      })
    });
    expect(upRes.status).toBe(200);
    const userAtt = (await upRes.json()) as AttachmentRef;

    // Bot 私聊触发多阶段产出：先写 /final-note.md 中间文件与中间 artifact，再修订同 deliverableId 的终稿与看板
    await rpcCall(baseUrl, alice.accessToken, "session.send", {
      sessionId: bot.dmSessionId,
      content: "[bot-deliver-multi-388] 整理第四季度材料",
      attachments: [userAtt]
    });
    const dmDetail = await waitForCondition(
      () =>
        rpcCall<SessionDetail>(baseUrl, alice.accessToken, "session.get", {
          sessionId: bot.dmSessionId
        }),
      (d) =>
        Boolean(d.libraryFiles?.some((f) => f.name === "q4-final-report.md")) &&
        d.artifacts.some((a) => a.title === "第四季度总览看板")
    );

    // 1. 中间文件哪怕叫 final-note.md 也不在默认 libraryFiles 与 artifacts 中
    expect(dmDetail.libraryFiles?.some((f) => f.name === "final-note.md")).toBe(false);
    expect(dmDetail.artifacts.some((a) => a.title === "过程草稿")).toBe(false);
    // 2. 同一 deliverableId (bot_deliv_report) 改名后只留最后一版 q4-final-report.md，不留 tmp-v1.md
    expect(dmDetail.libraryFiles?.some((f) => f.name === "tmp-v1.md")).toBe(false);
    expect(dmDetail.libraryFiles?.some((f) => f.name === "q4-final-report.md")).toBe(true);
    // 3. 用户上传附件原样保留
    expect(dmDetail.libraryFiles?.some((f) => f.path === userAtt.path)).toBe(true);
    // 4. 群聊触发同样规则，并验证 sa_report.deliverables 收敛标记与事件流装配
    await rpcCall(baseUrl, bob.accessToken, "session.send", {
      sessionId: group.id,
      content: `@${bot.name} [sa-deliver-multi-388] 输出群交付物`
    });
    const groupDetail = await waitForCondition(
      () =>
        rpcCall<SessionDetail>(baseUrl, bob.accessToken, "session.get", {
          sessionId: group.id
        }),
      (d) =>
        Boolean(d.libraryFiles?.some((f) => f.name === "q4-final-report.md")) &&
        d.artifacts.some((a) => a.title === "第四季度总览看板")
    );
    expect(groupDetail.libraryFiles?.some((f) => f.name === "final-note.md")).toBe(false);
    expect(groupDetail.libraryFiles?.some((f) => f.name === "tmp-v1.md")).toBe(false);
    expect(groupDetail.artifacts.some((a) => a.title === "过程草稿")).toBe(false);

    // 在沙箱磁盘写入真实文件并追加终稿标记事件，校验多不同 deliverableId 在群资料库中可同时保留
    const botSpaceRow = await db.query<{ runtime_space_id: string }>(
      "SELECT runtime_space_id FROM cc_bots WHERE id = $1",
      [bot.id]
    );
    const extraDiskPath = path.join(
      tempDir,
      "sandboxes",
      botSpaceRow.rows[0]!.runtime_space_id,
      "work/t_extra/extra-tmp-name.csv"
    );
    await fs.mkdir(path.dirname(extraDiskPath), { recursive: true });
    await fs.writeFile(extraDiskPath, "col1,col2\n1,2\n", "utf8");
    await cp.superagentOrchestrator.eventStore.append(group.id, "run_direct_388", {
      type: "bot.file.produced",
      file: {
        fileId: "file_extra_final_388",
        path: "/work/t_extra/extra-tmp-name.csv",
        name: "extra-tmp-name.csv",
        category: "file",
        botId: bot.id,
        deliveryRole: "final",
        deliverableId: "bot_deliv_csv",
        source: "bot_produced",
        createdAt: new Date().toISOString()
      }
    });
    const groupWithExtra = await rpcCall<SessionDetail>(baseUrl, alice.accessToken, "session.get", {
      sessionId: group.id
    });
    expect(groupWithExtra.libraryFiles?.some((f) => f.name === "extra-tmp-name.csv")).toBe(true);
    expect(groupWithExtra.libraryFiles?.some((f) => f.name === "q4-final-report.md")).toBe(true);
  }, 45_000);

  it("rejects empty and >10MB attachments across bot_dm sandbox, fallback table, group, and user_dm (#406)", async () => {
    const { baseUrl, db, sandboxManager, tempDir, alice, bob } = await setupSuperagentCluster();
    const botA = (
      await rpcCall<{ bot: BotDetail }>(baseUrl, alice.accessToken, "bot.create", {
        name: "上传守卫BotA",
        instructions: "验证私聊沙箱路径"
      })
    ).bot;
    const botB = (
      await rpcCall<{ bot: BotDetail }>(baseUrl, alice.accessToken, "bot.create", {
        name: "休眠守卫BotB",
        instructions: "验证未唤醒沙箱前置拦截"
      })
    ).bot;
    const group = await rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.create", {
      kind: "group",
      title: "上传大小校验群",
      participantUserIds: [bob.user.id],
      participantBotIds: [botA.id]
    });
    const userDm = await rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.create", {
      kind: "user_dm",
      peerUserId: bob.user.id
    });

    const spaceRows = await db.query<{ id: string; runtime_space_id: string }>(
      "SELECT id, runtime_space_id FROM cc_bots WHERE id = ANY($1::text[])",
      [[botA.id, botB.id]]
    );
    const spaceByBot = new Map(spaceRows.rows.map((r) => [r.id, r.runtime_space_id]));
    const spaceA = spaceByBot.get(botA.id)!;
    const spaceB = spaceByBot.get(botB.id)!;

    const uploadPost = (sessionId: string, name: string, contentBase64: string, mimeType = "text/plain") =>
      fetch(`${baseUrl}/upload`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${alice.accessToken}`
        },
        body: JSON.stringify({ sessionId, name, mimeType, contentBase64 })
      });

    const overLimitBase64 = Buffer.alloc(10 * 1024 * 1024 + 1, 0x61).toString("base64");

    // 1. 先向 Bot A 发送合法附件确认走通沙箱成功路径，记录 uploads 既有文件列表
    const seedRes = await uploadPost(
      botA.dmSessionId,
      "seed.txt",
      Buffer.from("seed-content", "utf8").toString("base64")
    );
    expect(seedRes.status).toBe(200);
    const seedAtt = (await seedRes.json()) as AttachmentRef;
    expect(seedAtt.path).toContain("/.tracking-harness/uploads/");

    const uploadsDirA = path.join(tempDir, "sandboxes", spaceA, ".tracking-harness", "uploads");
    const filesBeforeA = await fs.readdir(uploadsDirA);
    expect(filesBeforeA).toHaveLength(1);

    // 2. Bot A（沙箱已运行，走沙箱路径）拒绝空文件、空白 base64 与 >10MB 附件，且不写入磁盘或库表
    for (const badEmpty of ["", "   "]) {
      const emptyRes = await uploadPost(botA.dmSessionId, "empty.txt", badEmpty);
      expect(emptyRes.status).toBe(400);
      const emptyJson = (await emptyRes.json()) as { code?: string; error?: string };
      expect(emptyJson.code).toBe("INVALID_UPLOAD");
      expect(emptyJson.error).toContain("附件内容不能为空");
    }

    const bigResA = await uploadPost(botA.dmSessionId, "too-big.bin", overLimitBase64, "application/octet-stream");
    expect(bigResA.status).toBe(413);
    const bigJsonA = (await bigResA.json()) as { code?: string; error?: string };
    expect(bigJsonA.code).toBe("ATTACHMENT_TOO_LARGE");
    expect(bigJsonA.error).toContain("10 MB");

    expect(await fs.readdir(uploadsDirA)).toEqual(filesBeforeA);

    // 3. 未启动沙箱的 Bot B 在校验失败时不应唤醒沙箱
    const ensureSpy = vi.spyOn(sandboxManager, "ensureSandbox");
    try {
      const emptyResB = await uploadPost(botB.dmSessionId, "empty-b.txt", "");
      expect(emptyResB.status).toBe(400);
      expect(((await emptyResB.json()) as { code?: string }).code).toBe("INVALID_UPLOAD");

      const bigResB = await uploadPost(botB.dmSessionId, "big-b.bin", overLimitBase64, "application/octet-stream");
      expect(bigResB.status).toBe(413);
      expect(((await bigResB.json()) as { code?: string }).code).toBe("ATTACHMENT_TOO_LARGE");

      expect(ensureSpy.mock.calls.some((call) => call[1] === spaceB)).toBe(false);
    } finally {
      ensureSpy.mockRestore();
    }

    // 4. Bot 私聊沙箱不可达回退路径同样拦截空文件与 >10MB，合法附件仍可写入库表
    const failEnsureSpy = vi
      .spyOn(sandboxManager, "ensureSandbox")
      .mockRejectedValue(new Error("sandbox unreachable"));
    try {
      const fbEmptyRes = await uploadPost(botA.dmSessionId, "fb-empty.txt", "");
      expect(fbEmptyRes.status).toBe(400);
      expect(((await fbEmptyRes.json()) as { code?: string }).code).toBe("INVALID_UPLOAD");

      const fbBigRes = await uploadPost(botA.dmSessionId, "fb-big.bin", overLimitBase64, "application/octet-stream");
      expect(fbBigRes.status).toBe(413);
      expect(((await fbBigRes.json()) as { code?: string }).code).toBe("ATTACHMENT_TOO_LARGE");

      const fbOkRes = await uploadPost(
        botA.dmSessionId,
        "fb-ok.txt",
        Buffer.from("fallback-ok-406", "utf8").toString("base64")
      );
      expect(fbOkRes.status).toBe(200);
      const fbOkAtt = (await fbOkRes.json()) as AttachmentRef;
      expect(fbOkAtt.path).toMatch(/^\/chat-attachments\/att_/);
    } finally {
      failEnsureSpy.mockRestore();
    }

    // 5. 群聊与人与人私聊同样拒绝空文件与 >10MB
    for (const sid of [group.id, userDm.id]) {
      const eRes = await uploadPost(sid, "chat-empty.txt", "");
      expect(eRes.status).toBe(400);
      expect(((await eRes.json()) as { code?: string }).code).toBe("INVALID_UPLOAD");

      const bRes = await uploadPost(sid, "chat-big.bin", overLimitBase64, "application/octet-stream");
      expect(bRes.status).toBe(413);
      expect(((await bRes.json()) as { code?: string }).code).toBe("ATTACHMENT_TOO_LARGE");
    }

    const attCountRes = await db.query<{ cnt: string | number }>(
      "SELECT COUNT(*)::int AS cnt FROM cc_chat_attachments"
    );
    expect(Number(attCountRes.rows[0]?.cnt ?? -1)).toBe(1);
  }, 45_000);
});
