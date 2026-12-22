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

  it("injects owner GitHub connection equally to Bot Workers in DM and group chats while blocking Router and respecting allowOwnerConnections (#379)", async () => {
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
      const { cp, baseUrl, alice, bob } = await setupSuperagentCluster({
        githubConnection: {
          apiBaseUrl: mockGhOrigin,
          mcpUrl: mockGhMcpUrl,
          gitBaseUrl: `${mockGhOrigin}/git`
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

      // Alice 创建自己拥有的 Bot，默认开启共享连接；非创建者 Bob 不可获取或私聊该 Bot
      const { bot: aliceBot } = await rpcCall<{ bot: BotDetail; session: SessionSummary }>(
        baseUrl,
        alice.accessToken,
        "bot.create",
        { name: "代码助手", instructions: "只处理研发任务" }
      );
      expect(aliceBot.allowOwnerConnections).toBe(true);
      await expect(
        rpcCall<BotDetail>(baseUrl, bob.accessToken, "bot.get", { botId: aliceBot.id })
      ).rejects.toThrow(/无权/);
      await expect(
        rpcCall(baseUrl, bob.accessToken, "session.create", { kind: "bot_dm", botId: aliceBot.id })
      ).rejects.toThrow(/仅 Bot 创建者|无权/);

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
      expect(routerCall?.payload.ownerConnections).toEqual([
        { id: "github", name: "GitHub", accountLabel: "@alice-gh" }
      ]);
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

      // 场景 2：群聊与私聊一致：Alice 在群聊中 @ 自己的 Bot 以及 Bob 追问均获得 Alice 的 GitHub 连接
      const group = await rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.create", {
        kind: "group",
        title: "GitHub 协同测试群",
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
      const groupOwnerLaunch = capturedCalls.find((c) => c.endpoint === "worker/launch")!;
      expect(groupOwnerLaunch.payload.connections).toEqual([
        expect.objectContaining({
          id: "github",
          name: "GitHub",
          transport: "streamable_http",
          url: mockGhMcpUrl,
          templateId: "cloud-one-click:github",
          enabled: true
        })
      ]);
      expect(groupOwnerLaunch.runtimeContext?.cloudConnections?.map((c) => c.id)).toEqual([
        "github"
      ]);
      const groupResolveRes = await fetch(`${baseUrl}/mcp-oauth/resolve`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${groupOwnerLaunch.runtimeContext?.llmToken ?? ""}`
        },
        body: JSON.stringify({ mcpServerId: "github" })
      });
      expect(await groupResolveRes.json()).toMatchObject({
        connected: true,
        authorizationHeader: `Bearer ${alicePat}`
      });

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
      expect(nonOwnerDeliver.payload.connections).toEqual([
        expect.objectContaining({
          id: "github",
          url: mockGhMcpUrl,
          templateId: "cloud-one-click:github"
        })
      ]);
      const deliverRt = nonOwnerDeliver.runtimeContext;
      expect(deliverRt?.cloudConnections?.map((c) => c.id)).toEqual(["github"]);
      const deliverResolveRes = await fetch(`${baseUrl}/mcp-oauth/resolve`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${deliverRt?.llmToken ?? ""}`
        },
        body: JSON.stringify({ mcpServerId: "github" })
      });
      expect(await deliverResolveRes.json()).toMatchObject({
        connected: true,
        authorizationHeader: `Bearer ${alicePat}`
      });

      // 场景 3：非创建者 Bob 在群聊直接 @ Alice 的 Bot 发起新任务：计费主体为 Bob，云端连接归属 Bot 所有者 Alice
      capturedCalls.length = 0;
      await rpcCall(baseUrl, bob.accessToken, "session.send", {
        sessionId: group.id,
        content: `@${aliceBot.name} [sa-task] 由 Bob 在群聊查询仓库`
      });
      await waitForCondition(
        () =>
          rpcCall<BotTicketCard[]>(baseUrl, alice.accessToken, "bot.ticket.list", {
            sessionId: group.id
          }),
        (list) => list.length >= 2 && list.every((t) => t.state === "completed")
      );
      const groupMemberLaunch = capturedCalls.find(
        (c) =>
          c.endpoint === "worker/launch" &&
          String(c.payload.text ?? "").includes("由 Bob 在群聊查询仓库")
      )!;
      expect(groupMemberLaunch).toBeDefined();
      expect(groupMemberLaunch.payload.connections).toEqual([
        expect.objectContaining({
          id: "github",
          url: mockGhMcpUrl,
          templateId: "cloud-one-click:github"
        })
      ]);
      const groupMemberRt = groupMemberLaunch.runtimeContext!;
      expect(groupMemberRt.cloudConnections?.map((c) => c.id)).toEqual(["github"]);
      const groupMemberClaims = await cp.authService.verifyLlmExecutionToken(
        groupMemberRt.llmToken!
      );
      expect(groupMemberClaims.userId).toBe(bob.user.id);
      expect(groupMemberClaims.allowCloudConnections).toBe(true);
      expect(groupMemberClaims.cloudConnectionUserId).toBe(alice.user.id);
      const groupMemberResolveRes = await fetch(`${baseUrl}/mcp-oauth/resolve`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${groupMemberRt.llmToken ?? ""}`
        },
        body: JSON.stringify({ mcpServerId: "github" })
      });
      expect(await groupMemberResolveRes.json()).toMatchObject({
        connected: true,
        authorizationHeader: `Bearer ${alicePat}`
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

      // 场景 5：按单个 Bot 关闭 allowOwnerConnections=false 后，即便是 Bob 本人私聊也不注入；非 owner 不可改；/api/me/runtime-context 返回本地共享上下文
      const updatedBobBot = await rpcCall<BotDetail>(baseUrl, bob.accessToken, "bot.update", {
        botId: bobOwnBot.id,
        allowOwnerConnections: false
      });
      expect(updatedBobBot.allowOwnerConnections).toBe(false);

      capturedCalls.length = 0;
      await rpcCall(baseUrl, bob.accessToken, "session.send", {
        sessionId: bobOwnBot.dmSessionId,
        content: "[sa-task] 关闭共享开关后再查仓库"
      });
      await waitForCondition(
        () =>
          rpcCall<BotTicketCard[]>(baseUrl, bob.accessToken, "bot.ticket.list", {
            sessionId: bobOwnBot.dmSessionId
          }),
        (list) => list.length >= 2 && list.every((t) => t.state === "completed")
      );
      const disabledRouterCall = capturedCalls.find((c) => c.endpoint === "router/deliver");
      expect(disabledRouterCall?.payload.ownerConnections).toEqual([]);
      const disabledLaunch = capturedCalls.find((c) => c.endpoint === "worker/launch")!;
      expect(disabledLaunch.payload.connections).toEqual([]);
      expect(disabledLaunch.runtimeContext?.cloudConnections ?? []).toEqual([]);

      // 关闭 aliceBot 的共享开关后，群聊同样停止注入
      const updatedAliceBot = await rpcCall<BotDetail>(baseUrl, alice.accessToken, "bot.update", {
        botId: aliceBot.id,
        allowOwnerConnections: false
      });
      expect(updatedAliceBot.allowOwnerConnections).toBe(false);
      capturedCalls.length = 0;
      await rpcCall(baseUrl, bob.accessToken, "session.send", {
        sessionId: group.id,
        content: `@${aliceBot.name} [sa-task] 关闭共享后群聊查仓库`
      });
      await waitForCondition(
        () =>
          rpcCall<BotTicketCard[]>(baseUrl, alice.accessToken, "bot.ticket.list", {
            sessionId: group.id
          }),
        (list) => list.length >= 3 && list.every((t) => t.state === "completed")
      );
      const disabledGroupLaunch = capturedCalls.find(
        (c) =>
          c.endpoint === "worker/launch" &&
          String(c.payload.text ?? "").includes("关闭共享后群聊查仓库")
      )!;
      expect(disabledGroupLaunch.payload.connections).toEqual([]);
      expect(disabledGroupLaunch.runtimeContext?.cloudConnections ?? []).toEqual([]);
      const disabledGroupResolveRes = await fetch(`${baseUrl}/mcp-oauth/resolve`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${disabledGroupLaunch.runtimeContext?.llmToken ?? ""}`
        },
        body: JSON.stringify({ mcpServerId: "github" })
      });
      expect(await disabledGroupResolveRes.json()).toMatchObject({
        connected: false,
        authorizationHeader: null
      });

      // Desktop 本地守护进程同步端点 /api/me/runtime-context 返回已连接的 GitHub 与受控 gitBaseUrl，断开后自动清空
      const rtCtxRes = await fetch(`${baseUrl}/api/me/runtime-context?workspaceId=local-desktop`, {
        headers: { Authorization: `Bearer ${alice.accessToken}` }
      });
      expect(rtCtxRes.status).toBe(200);
      const rtCtx = (await rtCtxRes.json()) as ManagedRuntimeContext;
      expect(rtCtx.cloudConnections).toEqual([
        expect.objectContaining({ id: "github", url: mockGhMcpUrl, templateId: "cloud-one-click:github" })
      ]);
      expect(rtCtx.cloudOneClickEndpoints?.githubGitBaseUrl).toBe(`${mockGhOrigin}/git`);

      const disconnectRes = await fetch(`${baseUrl}/api/me/cloud-connections/github`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${alice.accessToken}` }
      });
      expect(disconnectRes.status).toBe(200);
      const rtCtxAfterRes = await fetch(
        `${baseUrl}/api/me/runtime-context?workspaceId=local-desktop`,
        { headers: { Authorization: `Bearer ${alice.accessToken}` } }
      );
      const rtCtxAfter = (await rtCtxAfterRes.json()) as ManagedRuntimeContext;
      expect(rtCtxAfter.cloudConnections ?? []).toEqual([]);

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

  it("rejects empty and >100MB attachments across bot_dm sandbox, fallback table, group, and user_dm (#406)", async () => {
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

    const overLimitBase64 = "A".repeat(Math.ceil((100 * 1024 * 1024 + 1) / 3) * 4);

    // 1. 先向 Bot A 发送合法附件（含 >10MB 的 12MB 附件）确认走通沙箱成功路径与 0043 迁移约束
    const seedRes = await uploadPost(
      botA.dmSessionId,
      "seed.txt",
      Buffer.from("seed-content", "utf8").toString("base64")
    );
    expect(seedRes.status).toBe(200);
    const seedAtt = (await seedRes.json()) as AttachmentRef;
    expect(seedAtt.path).toContain("/.tracking-harness/uploads/");

    const over10MbRes = await uploadPost(
      botA.dmSessionId,
      "large-12mb.bin",
      Buffer.alloc(12 * 1024 * 1024, 0x62).toString("base64"),
      "application/octet-stream"
    );
    expect(over10MbRes.status).toBe(200);
    const over10MbAtt = (await over10MbRes.json()) as AttachmentRef;
    expect(over10MbAtt.sizeBytes).toBe(12 * 1024 * 1024);

    const uploadsDirA = path.join(tempDir, "sandboxes", spaceA, ".tracking-harness", "uploads");
    const filesBeforeA = await fs.readdir(uploadsDirA);
    expect(filesBeforeA).toHaveLength(2);

    // 2. Bot A（沙箱已运行，走沙箱路径）拒绝空文件、空白 base64 与 >100MB 附件，且不写入磁盘或库表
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
    expect(bigJsonA.error).toContain("100 MB");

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

    // 4. Bot 私聊沙箱不可达回退路径同样拦截空文件与 >100MB，>10MB 合法附件可写入库表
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
        "fb-ok-12mb.bin",
        Buffer.alloc(12 * 1024 * 1024, 0x63).toString("base64"),
        "application/octet-stream"
      );
      expect(fbOkRes.status).toBe(200);
      const fbOkAtt = (await fbOkRes.json()) as AttachmentRef;
      expect(fbOkAtt.path).toMatch(/^\/chat-attachments\/att_/);
      expect(fbOkAtt.sizeBytes).toBe(12 * 1024 * 1024);
    } finally {
      failEnsureSpy.mockRestore();
    }

    // 5. 群聊与人与人私聊同样拒绝空文件与 >100MB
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
  }, 60_000);

  it("rejects forged attachment references on session.send and never probes running group bot sandboxes on preview/read (#408)", async () => {
    const { cp, baseUrl, adminAuth, db, sandboxManager, tempDir, alice, bob } =
      await setupSuperagentCluster();

    const botRunning = (
      await rpcCall<{ bot: BotDetail }>(baseUrl, alice.accessToken, "bot.create", {
        name: "运行中Bot408",
        instructions: "持有私有沙箱工作区"
      })
    ).bot;
    const botStopped = (
      await rpcCall<{ bot: BotDetail }>(baseUrl, alice.accessToken, "bot.create", {
        name: "休眠Bot408",
        instructions: "保持未启动状态"
      })
    ).bot;
    const botDisabled = (
      await rpcCall<{ bot: BotDetail }>(baseUrl, alice.accessToken, "bot.create", {
        name: "停用Bot408",
        instructions: "将被管理员停用"
      })
    ).bot;

    const group = await rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.create", {
      kind: "group",
      title: "伪造附件防护测试群",
      participantUserIds: [bob.user.id],
      participantBotIds: [botRunning.id, botStopped.id, botDisabled.id]
    });

    const disableRes = await fetch(`${baseUrl}/api/admin/bots/${botDisabled.id}/disable`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({ reason: "测试停用隔离" })
    });
    expect(disableRes.status).toBe(200);
    const otherGroup = await rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.create", {
      kind: "group",
      title: "跨会话隔离对照组",
      participantUserIds: [bob.user.id]
    });
    const userDm = await rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.create", {
      kind: "user_dm",
      peerUserId: bob.user.id
    });

    const spaceRows = await db.query<{ id: string; runtime_space_id: string }>(
      "SELECT id, runtime_space_id FROM cc_bots WHERE id = ANY($1::text[])",
      [[botRunning.id, botStopped.id, botDisabled.id]]
    );
    const spaceByBot = new Map(spaceRows.rows.map((r) => [r.id, r.runtime_space_id]));
    const runningSpace = spaceByBot.get(botRunning.id)!;
    const stoppedSpace = spaceByBot.get(botStopped.id)!;
    const disabledSpace = spaceByBot.get(botDisabled.id)!;

    const uploadPost = (
      token: string,
      sessionId: string,
      name: string,
      contentText: string,
      mimeType = "text/plain"
    ) =>
      fetch(`${baseUrl}/upload`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`
        },
        body: JSON.stringify({
          sessionId,
          name,
          mimeType,
          contentBase64: Buffer.from(contentText, "utf8").toString("base64")
        })
      });

    // 1. 先让 botRunning 启动并保持 running 状态，同时在其私有工作区写入机密文件
    const dmSecretUpRes = await uploadPost(
      alice.accessToken,
      botRunning.dmSessionId,
      "dm-private-408.txt",
      "DM_PRIVATE_UPLOAD_SECRET_408"
    );
    expect(dmSecretUpRes.status).toBe(200);
    const dmSecretAtt = (await dmSecretUpRes.json()) as AttachmentRef;
    expect(dmSecretAtt.path).toContain("/.tracking-harness/uploads/");

    const runningEndpoint = await sandboxManager.getSandbox(runningSpace);
    expect(runningEndpoint?.status).toBe("running");

    const privateWorkFilePath = "/work/private-408/secret.txt";
    const privateDiskFile = path.join(
      tempDir,
      "sandboxes",
      runningSpace,
      "work/private-408/secret.txt"
    );
    await fs.mkdir(path.dirname(privateDiskFile), { recursive: true });
    await fs.writeFile(privateDiskFile, "BOT_RUNNING_PRIVATE_SECRET_408", "utf8");

    // botRunning 自己的私聊携带真实上传的 dmSecretAtt 可正常发送，但伪造路径会被拦截
    await expect(
      rpcCall(baseUrl, alice.accessToken, "session.send", {
        sessionId: botRunning.dmSessionId,
        content: "伪造私聊路径",
        attachments: [
          {
            id: "att_forged_dm_work",
            kind: "file",
            name: "secret.txt",
            path: privateWorkFilePath
          }
        ]
      })
    ).rejects.toMatchObject({ errorCode: "INVALID_ATTACHMENT", status: 400 });

    await expect(
      rpcCall(baseUrl, alice.accessToken, "session.send", {
        sessionId: botRunning.dmSessionId,
        content: "伪造私聊 uploads 路径",
        attachments: [
          {
            id: "att_forged_dm_up",
            kind: "file",
            name: "forged-408.txt",
            path: "/.tracking-harness/uploads/forged-408.txt"
          }
        ]
      })
    ).rejects.toMatchObject({ errorCode: "INVALID_ATTACHMENT", status: 400 });

    await rpcCall(baseUrl, alice.accessToken, "session.send", {
      sessionId: botRunning.dmSessionId,
      content: "核对我的私聊上传附件",
      attachments: [dmSecretAtt]
    });

    // 2. 群聊与 user_dm 发送阶段严格校验附件归属
    // 2a. Bob 企图在群聊发送指向 botRunning 沙箱的私聊附件、私有工作区文件或内部记忆文件 -> 一律拒绝
    for (const forged of [
      dmSecretAtt,
      {
        id: "att_forged_work_408",
        kind: "file" as const,
        name: "secret.txt",
        path: privateWorkFilePath
      },
      {
        id: "att_forged_mem_408",
        kind: "file" as const,
        name: "MEMORY.md",
        path: "/memories/MEMORY.md"
      }
    ]) {
      await expect(
        rpcCall(baseUrl, bob.accessToken, "session.send", {
          sessionId: group.id,
          content: "尝试发送伪造附件",
          attachments: [forged]
        })
      ).rejects.toMatchObject({ errorCode: "INVALID_ATTACHMENT", status: 400 });
    }

    // 2b. 跨会话盗用 otherGroup 的附件 -> 拒绝
    const otherUpRes = await uploadPost(
      alice.accessToken,
      otherGroup.id,
      "other-group-408.txt",
      "OTHER_GROUP_SECRET_408"
    );
    expect(otherUpRes.status).toBe(200);
    const otherAtt = (await otherUpRes.json()) as AttachmentRef;
    await expect(
      rpcCall(baseUrl, alice.accessToken, "session.send", {
        sessionId: group.id,
        content: "跨群引用附件",
        attachments: [otherAtt]
      })
    ).rejects.toMatchObject({ errorCode: "INVALID_ATTACHMENT", status: 400 });

    // 2c. 本群合法上传但篡改 id / path、或他人未发送前偷跑引用/预览/读取 -> 拒绝；正常发送后全员可读可再引用
    const grpUpRes = await uploadPost(
      alice.accessToken,
      group.id,
      "group-legit-408.txt",
      "GROUP_LEGIT_CONTENT_408"
    );
    expect(grpUpRes.status).toBe(200);
    const groupAtt = (await grpUpRes.json()) as AttachmentRef;

    await expect(
      rpcCall(baseUrl, alice.accessToken, "session.send", {
        sessionId: group.id,
        content: "篡改附件 ID",
        attachments: [{ ...groupAtt, id: "att_tampered_408" }]
      })
    ).rejects.toMatchObject({ errorCode: "INVALID_ATTACHMENT", status: 400 });

    await expect(
      rpcCall(baseUrl, alice.accessToken, "session.send", {
        sessionId: group.id,
        content: "篡改附件文件名路径",
        attachments: [{ ...groupAtt, path: `/chat-attachments/${groupAtt.id}/tampered.txt` }]
      })
    ).rejects.toMatchObject({ errorCode: "INVALID_ATTACHMENT", status: 400 });

    await expect(
      rpcCall(baseUrl, bob.accessToken, "session.send", {
        sessionId: group.id,
        content: "偷跑发送他人未发出的草稿附件",
        attachments: [groupAtt]
      })
    ).rejects.toMatchObject({ errorCode: "INVALID_ATTACHMENT", status: 400 });

    await expect(
      rpcCall(baseUrl, bob.accessToken, "workspace.previewFile", {
        sessionId: group.id,
        path: groupAtt.path
      })
    ).rejects.toMatchObject({ errorCode: "FILE_NOT_FOUND", status: 404 });

    await expect(
      rpcCall(baseUrl, bob.accessToken, "workspace.readFile", {
        sessionId: group.id,
        path: groupAtt.path,
        encoding: "utf8"
      })
    ).rejects.toMatchObject({ errorCode: "FILE_NOT_FOUND", status: 404 });

    await rpcCall(baseUrl, alice.accessToken, "session.send", {
      sessionId: group.id,
      content: `@${bob.user.displayName} 发出群共享文件`,
      attachments: [groupAtt]
    });

    const bobPreviewLegit = await rpcCall<{ kind: string; textContent?: string }>(
      baseUrl,
      bob.accessToken,
      "workspace.previewFile",
      { sessionId: group.id, path: groupAtt.path }
    );
    expect(bobPreviewLegit.kind).toBe("text");
    expect(bobPreviewLegit.textContent).toContain("GROUP_LEGIT_CONTENT_408");

    await rpcCall(baseUrl, bob.accessToken, "session.send", {
      sessionId: group.id,
      content: `@${alice.user.displayName} 引用群内已发送附件`,
      attachments: [groupAtt]
    });

    // 2d. user_dm 拒绝非 /chat-attachments/ 附件
    await expect(
      rpcCall(baseUrl, alice.accessToken, "session.send", {
        sessionId: userDm.id,
        content: "私聊伪造路径",
        attachments: [
          {
            id: "att_forged_udm",
            kind: "file",
            name: "secret.txt",
            path: privateWorkFilePath
          }
        ]
      })
    ).rejects.toMatchObject({ errorCode: "INVALID_ATTACHMENT", status: 400 });

    // 3. 即使事件日志中残留未归属 Bot 的 message.user 非 /chat-attachments/ 路径，群聊预览与读取也绝不探测运行中沙箱或唤醒休眠/停用 Bot
    await cp.superagentOrchestrator.eventStore.append(group.id, "run_legacy_forged_408", {
      type: "message.user",
      messageId: "msg_legacy_forged_408",
      content: "历史遗留伪造路径消息",
      attachments: [
        dmSecretAtt,
        {
          id: "att_legacy_forged_work",
          kind: "file",
          name: "secret.txt",
          path: privateWorkFilePath
        }
      ]
    });

    const originalFetch = globalThis.fetch;
    const sandboxRpcUrls: string[] = [];
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input, init) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (!url.startsWith(baseUrl) && url.endsWith("/rpc")) {
          sandboxRpcUrls.push(url);
        }
        return originalFetch(input, init);
      });
    const ensureSpy = vi.spyOn(sandboxManager, "ensureSandbox");

    try {
      for (const targetPath of [dmSecretAtt.path, privateWorkFilePath]) {
        await expect(
          rpcCall(baseUrl, bob.accessToken, "workspace.previewFile", {
            sessionId: group.id,
            path: targetPath
          })
        ).rejects.toMatchObject({ errorCode: "FILE_NOT_FOUND", status: 404 });

        await expect(
          rpcCall(baseUrl, bob.accessToken, "workspace.readFile", {
            sessionId: group.id,
            path: targetPath,
            encoding: "utf8"
          })
        ).rejects.toMatchObject({ errorCode: "FILE_NOT_FOUND", status: 404 });
      }
      expect(sandboxRpcUrls).toEqual([]);
      expect(ensureSpy).not.toHaveBeenCalled();

      // 4. 群聊中真实由 botRunning 产出的文件：正确 fileId 可引用发送、预览与读取，伪造 id 仍被发送拦截，且不唤醒其它 Bot
      const groupReportPath = "/work/group-408/public-report.md";
      const groupReportDisk = path.join(
        tempDir,
        "sandboxes",
        runningSpace,
        "work/group-408/public-report.md"
      );
      await fs.mkdir(path.dirname(groupReportDisk), { recursive: true });
      await fs.writeFile(groupReportDisk, "# 公开群报\nGROUP_PUBLIC_REPORT_408\n", "utf8");

      await cp.superagentOrchestrator.eventStore.append(group.id, "run_bot_produced_408", {
        type: "bot.file.produced",
        file: {
          fileId: "file_group_408",
          path: groupReportPath,
          name: "public-report.md",
          category: "page",
          botId: botRunning.id,
          mimeType: "text/markdown",
          sizeBytes: 38,
          deliveryRole: "final",
          source: "bot_produced",
          createdAt: new Date().toISOString()
        }
      });

      await expect(
        rpcCall(baseUrl, bob.accessToken, "session.send", {
          sessionId: group.id,
          content: "用伪造 id 混充合法 Bot 产出路径",
          attachments: [
            {
              id: "att_forged_ref_id",
              kind: "file",
              name: "public-report.md",
              path: groupReportPath
            }
          ]
        })
      ).rejects.toMatchObject({ errorCode: "INVALID_ATTACHMENT", status: 400 });

      await rpcCall(baseUrl, bob.accessToken, "session.send", {
        sessionId: group.id,
        content: `@${alice.user.displayName} 引用群内 Bot 产出报告`,
        attachments: [
          {
            id: "file_group_408",
            kind: "file",
            name: "public-report.md",
            path: groupReportPath
          }
        ]
      });

      const reportPreview = await rpcCall<{ kind: string; textContent?: string }>(
        baseUrl,
        bob.accessToken,
        "workspace.previewFile",
        { sessionId: group.id, path: groupReportPath }
      );
      expect(reportPreview.kind).toBe("text");
      expect(reportPreview.textContent).toContain("GROUP_PUBLIC_REPORT_408");

      const reportRead = await rpcCall<{ content: string }>(
        baseUrl,
        bob.accessToken,
        "workspace.readFile",
        { sessionId: group.id, path: groupReportPath, encoding: "utf8" }
      );
      expect(reportRead.content).toContain("GROUP_PUBLIC_REPORT_408");

      expect(ensureSpy.mock.calls.every((call) => call[1] === runningSpace)).toBe(true);
      expect(ensureSpy.mock.calls.some((call) => call[1] === stoppedSpace)).toBe(false);
      expect(ensureSpy.mock.calls.some((call) => call[1] === disabledSpace)).toBe(false);
    } finally {
      fetchSpy.mockRestore();
      ensureSpy.mockRestore();
    }
  }, 45_000);

  it("falls back to legacy double-nested /work/<shortName>/work/<shortName> path when previewing historical bot deliverables", async () => {
    const { baseUrl, db, cp, tempDir, alice, bob } = await setupSuperagentCluster();
    const bot = (
      await rpcCall<{ bot: BotDetail }>(baseUrl, alice.accessToken, "bot.create", {
        name: "UX 历史嵌套兼容Bot",
        instructions: "验证群聊历史嵌套产物预览回退"
      })
    ).bot;
    const group = await rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.create", {
      kind: "group",
      title: "UX 历史产物回退群",
      participantUserIds: [bob.user.id],
      participantBotIds: [bot.id]
    });
    const privateGroup = await rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.create", {
      kind: "group",
      title: "仅管理员可见群",
      participantUserIds: [],
      participantBotIds: [bot.id]
    });

    const botSpaceRow = await db.query<{ runtime_space_id: string }>(
      "SELECT runtime_space_id FROM cc_bots WHERE id = $1",
      [bot.id]
    );
    const botSpaceId = botSpaceRow.rows[0]!.runtime_space_id;

    // 模拟历史事件记录为 /work/ux-inspiration-push/history.md，但实际文件落在旧版双重嵌套目录
    const recordedPath = "/work/ux-inspiration-push/history.md";
    const legacyDiskPath = path.join(
      tempDir,
      "sandboxes",
      botSpaceId,
      "work/ux-inspiration-push/work/ux-inspiration-push/history.md"
    );
    await fs.mkdir(path.dirname(legacyDiskPath), { recursive: true });
    await fs.writeFile(legacyDiskPath, "# UX 灵感分享查重台账\nApple HIG 手势规范\n", "utf8");

    await cp.superagentOrchestrator.eventStore.append(group.id, "run_legacy_nested", {
      type: "bot.file.produced",
      file: {
        fileId: "file_legacy_nested_1",
        path: recordedPath,
        name: "UX 灵感分享查重台账",
        category: "page",
        botId: bot.id,
        mimeType: "text/markdown",
        deliveryRole: "final",
        source: "bot_produced",
        createdAt: new Date().toISOString()
      }
    });

    // 群成员预览与读取均自动回退到同任务目录内的历史嵌套文件并成功返回
    const preview = await rpcCall<{ kind: string; textContent?: string }>(
      baseUrl,
      bob.accessToken,
      "workspace.previewFile",
      { sessionId: group.id, path: recordedPath }
    );
    expect(preview.kind).toBe("text");
    expect(preview.textContent).toContain("Apple HIG 手势规范");

    const readRes = await rpcCall<{ content: string }>(
      baseUrl,
      bob.accessToken,
      "workspace.readFile",
      { sessionId: group.id, path: recordedPath, encoding: "utf8" }
    );
    expect(readRes.content).toContain("Apple HIG 手势规范");

    // 非群成员访问私密群依然严格拒绝
    await expect(
      rpcCall(baseUrl, bob.accessToken, "workspace.previewFile", {
        sessionId: privateGroup.id,
        path: recordedPath
      })
    ).rejects.toThrow();
  }, 45_000);

  it("rejects excluded library paths in bot_dm and group previewFile/readFile without waking stopped sandboxes or leaking paths (#410)", async () => {
    const { cp, baseUrl, db, sandboxManager, tempDir, alice, bob } = await setupSuperagentCluster();

    const botRunning = (
      await rpcCall<{ bot: BotDetail }>(baseUrl, alice.accessToken, "bot.create", {
        name: "运行中Bot410",
        instructions: "包含内部记忆与技能文件的运行中 Bot"
      })
    ).bot;
    const botStopped = (
      await rpcCall<{ bot: BotDetail }>(baseUrl, alice.accessToken, "bot.create", {
        name: "休眠Bot410",
        instructions: "保持停止状态的对照组 Bot"
      })
    ).bot;

    const group = await rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.create", {
      kind: "group",
      title: "资料库屏蔽一致性验证群410",
      participantUserIds: [bob.user.id],
      participantBotIds: [botRunning.id, botStopped.id]
    });

    const spaceRows = await db.query<{ id: string; runtime_space_id: string }>(
      "SELECT id, runtime_space_id FROM cc_bots WHERE id = ANY($1::text[])",
      [[botRunning.id, botStopped.id]]
    );
    const spaceByBot = new Map(spaceRows.rows.map((r) => [r.id, r.runtime_space_id]));
    const runningSpace = spaceByBot.get(botRunning.id)!;
    const stoppedSpace = spaceByBot.get(botStopped.id)!;

    // 1. 通过 botRunning 的私聊上传一个合法附件，启动其沙箱并保持 running 状态
    const dmUpRes = await fetch(`${baseUrl}/upload`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${alice.accessToken}`
      },
      body: JSON.stringify({
        sessionId: botRunning.dmSessionId,
        name: "dm-legit-410.txt",
        mimeType: "text/plain",
        contentBase64: Buffer.from("DM_LEGIT_CONTENT_410", "utf8").toString("base64")
      })
    });
    expect(dmUpRes.status).toBe(200);
    const dmUploadAtt = (await dmUpRes.json()) as AttachmentRef;
    expect(dmUploadAtt.path).toContain("/.tracking-harness/uploads/");

    // 拒绝 ".." 异常文件名上传
    const dotDotUpRes = await fetch(`${baseUrl}/upload`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${alice.accessToken}`
      },
      body: JSON.stringify({
        sessionId: group.id,
        name: "..",
        mimeType: "text/plain",
        contentBase64: Buffer.from("BAD_NAME", "utf8").toString("base64")
      })
    });
    expect(dotDotUpRes.status).toBe(400);

    // 2. 在 botRunning 沙箱磁盘真实落盘各类内部屏蔽文件及一个合法交付物
    const runningRoot = path.join(tempDir, "sandboxes", runningSpace);
    const sensitiveDiskFiles: Array<[string, string]> = [
      ["memories/MEMORY.md", "SECRET_LONG_TERM_MEMORY_410"],
      ["memories/notes.md", "SECRET_MEMORY_NOTES_410"],
      ["skills/internal-skill/SKILL.md", "SECRET_SKILL_DEFINITION_410"],
      ["skills/internal-skill/references/policy.md", "SECRET_SKILL_REFERENCE_410"],
      [".agents/skills/internal-skill/references/guide.md", "SECRET_AGENT_SKILL_GUIDE_410"],
      [".tracking-harness/MEMORY.md", "SECRET_TH_MEMORY_410"],
      [".tracking-harness/bots/b1/MEMORY.md", "SECRET_BOT_INTERNAL_MEMORY_410"],
      [".tracking-harness/mcp.json", "{\"secret\":\"SECRET_MCP_TOKEN_410\"}"],
      [".tracking-harness/harness.db", "SQLITE_SECRET_BYTES_410"],
      ["work/t1/AGENTS.md", "SECRET_AGENTS_RULE_410"],
      ["work/t1/CLAUDE.md", "SECRET_CLAUDE_RULE_410"],
      ["work/t1/memory_profile.md", "SECRET_MEMORY_PROFILE_410"]
    ];
    for (const [relPath, content] of sensitiveDiskFiles) {
      const absPath = path.join(runningRoot, relPath);
      await fs.mkdir(path.dirname(absPath), { recursive: true });
      await fs.writeFile(absPath, content, "utf8");
    }

    const publicReportPath = "/work/t1/public-report.md";
    const publicReportDisk = path.join(runningRoot, "work/t1/public-report.md");
    await fs.mkdir(path.dirname(publicReportDisk), { recursive: true });
    await fs.writeFile(publicReportDisk, "# 公开交付\nPUBLIC_REPORT_410\n", "utf8");

    // 3. 模拟历史事件中存在被屏蔽路径以及合法交付物路径，核对资料库过滤一致
    await cp.superagentOrchestrator.eventStore.append(group.id, "run_excluded_mem_410", {
      type: "bot.file.produced",
      file: {
        fileId: "file_excluded_mem_410",
        path: "/memories/MEMORY.md",
        name: "MEMORY.md",
        category: "page",
        botId: botStopped.id,
        mimeType: "text/markdown",
        sizeBytes: 32,
        deliveryRole: "final",
        source: "bot_produced",
        createdAt: new Date().toISOString()
      }
    });
    await cp.superagentOrchestrator.eventStore.append(group.id, "run_excluded_skill_410", {
      type: "bot.file.produced",
      file: {
        fileId: "file_excluded_skill_410",
        path: "/skills/internal-skill/SKILL.md",
        name: "SKILL.md",
        category: "page",
        botId: botRunning.id,
        mimeType: "text/markdown",
        sizeBytes: 32,
        deliveryRole: "final",
        source: "bot_produced",
        createdAt: new Date().toISOString()
      }
    });
    await cp.superagentOrchestrator.eventStore.append(group.id, "run_public_report_410", {
      type: "bot.file.produced",
      file: {
        fileId: "file_public_report_410",
        path: publicReportPath,
        name: "public-report.md",
        category: "page",
        botId: botRunning.id,
        mimeType: "text/markdown",
        sizeBytes: 34,
        deliveryRole: "final",
        source: "bot_produced",
        createdAt: new Date().toISOString()
      }
    });

    const groupDetail = await rpcCall<SessionDetail>(baseUrl, bob.accessToken, "session.get", {
      sessionId: group.id
    });
    expect(groupDetail.libraryFiles?.map((f) => f.path)).toEqual([publicReportPath]);

    // 确认 botStopped 在测试期间始终未启动
    expect((await sandboxManager.getSandbox(stoppedSpace))?.status).not.toBe("running");

    // 4. 在 botRunning 私聊、botStopped 私聊与群聊中对所有被屏蔽路径调用 previewFile / readFile
    const blockedPaths: string[] = [
      "/memories/MEMORY.md",
      "/memories/notes.md",
      "/workspace/memories/MEMORY.md",
      "/skills/internal-skill/SKILL.md",
      "/skills/internal-skill/references/policy.md",
      "/workspace/skills/internal-skill/SKILL.md",
      "/.agents/skills/internal-skill/references/guide.md",
      "/workspace/.agents/skills/internal-skill/references/guide.md",
      "/.tracking-harness/MEMORY.md",
      "/.tracking-harness/bots/b1/MEMORY.md",
      "/.tracking-harness/mcp.json",
      "/.tracking-harness/harness.db",
      "/work/t1/AGENTS.md",
      "/work/t1/CLAUDE.md",
      "/work/t1/memory_profile.md",
      "/work/t1/MEMORY.md.",
      "/memories./notes.md",
      "/.tracking-harness./uploads/dm-legit-410.txt",
      "/work/t1/../../memories/MEMORY.md",
      "/work/t1/../../.tracking-harness/mcp.json",
      "/chat-attachments/att_fake/../../memories/MEMORY.md",
      "/.tracking-harness/uploads/../MEMORY.md",
      "C:/Users/secret.txt",
      "/C:/Users/secret.txt",
      "/",
      "/work/t1/a\0b.txt"
    ];

    const leakMarkers = [
      "MEMORY.md",
      "SKILL.md",
      "AGENTS.md",
      "CLAUDE.md",
      "memory_profile",
      ".tracking-harness",
      ".agents",
      "memories",
      "skills",
      "mcp.json",
      "harness.db",
      ".."
    ];

    const originalFetch = globalThis.fetch;
    const sandboxRpcUrls: string[] = [];
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input, init) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (!url.startsWith(baseUrl) && url.endsWith("/rpc")) {
          sandboxRpcUrls.push(url);
        }
        return originalFetch(input, init);
      });
    const ensureSpy = vi.spyOn(sandboxManager, "ensureSandbox");
    const getSpy = vi.spyOn(sandboxManager, "getSandbox");

    try {
      const targets: Array<{ sessionId: string; token: string }> = [
        { sessionId: botRunning.dmSessionId, token: alice.accessToken },
        { sessionId: botStopped.dmSessionId, token: alice.accessToken },
        { sessionId: group.id, token: bob.accessToken }
      ];

      for (const target of targets) {
        for (const blockedPath of blockedPaths) {
          let previewErr: (Error & { errorCode?: string; status?: number }) | null = null;
          try {
            await rpcCall(baseUrl, target.token, "workspace.previewFile", {
              sessionId: target.sessionId,
              path: blockedPath
            });
          } catch (err) {
            previewErr = err as Error & { errorCode?: string; status?: number };
          }
          expect(previewErr).toBeTruthy();
          expect(previewErr?.errorCode).toBe("FILE_NOT_FOUND");
          expect(previewErr?.status).toBe(404);
          expect(previewErr?.message).toBe("当前对话中未找到该文件记录。");
          for (const marker of leakMarkers) {
            expect(previewErr?.message).not.toContain(marker);
          }

          for (const encoding of ["utf8", "base64"] as const) {
            let readErr: (Error & { errorCode?: string; status?: number }) | null = null;
            try {
              await rpcCall(baseUrl, target.token, "workspace.readFile", {
                sessionId: target.sessionId,
                path: blockedPath,
                encoding
              });
            } catch (err) {
              readErr = err as Error & { errorCode?: string; status?: number };
            }
            expect(readErr).toBeTruthy();
            expect(readErr?.errorCode).toBe("FILE_NOT_FOUND");
            expect(readErr?.status).toBe(404);
            expect(readErr?.message).toBe("当前对话中未找到该文件记录。");
            for (const marker of leakMarkers) {
              expect(readErr?.message).not.toContain(marker);
            }
          }
        }

        // 空路径与非字符串对象参数同样不得触发沙箱唤醒或探测
        await expect(
          rpcCall(baseUrl, target.token, "workspace.readFile", {
            sessionId: target.sessionId,
            path: ""
          })
        ).rejects.toMatchObject({ errorCode: "FILE_NOT_FOUND", status: 404 });
        await expect(
          rpcCall(baseUrl, target.token, "workspace.previewFile", {
            sessionId: target.sessionId,
            path: { nested: "/memories/MEMORY.md" }
          })
        ).rejects.toMatchObject({ errorCode: "FILE_NOT_FOUND", status: 404 });
      }

      // 确认所有拒绝均未探测、未唤醒任何沙箱，也未向沙箱发起 /rpc 调用
      expect(ensureSpy).not.toHaveBeenCalled();
      expect(getSpy).not.toHaveBeenCalled();
      expect(sandboxRpcUrls).toEqual([]);

      // 5. 正向回归：合法交付物与合法用户上传附件仍可在私聊与群聊中正常预览与读取
      const dmAttPreview = await rpcCall<{ kind: string; textContent?: string }>(
        baseUrl,
        alice.accessToken,
        "workspace.previewFile",
        { sessionId: botRunning.dmSessionId, path: dmUploadAtt.path }
      );
      expect(dmAttPreview.kind).toBe("text");
      expect(dmAttPreview.textContent).toContain("DM_LEGIT_CONTENT_410");

      const dmReportRead = await rpcCall<{ content: string }>(
        baseUrl,
        alice.accessToken,
        "workspace.readFile",
        { sessionId: botRunning.dmSessionId, path: publicReportPath, encoding: "utf8" }
      );
      expect(dmReportRead.content).toContain("PUBLIC_REPORT_410");

      const groupReportPreview = await rpcCall<{ kind: string; textContent?: string }>(
        baseUrl,
        bob.accessToken,
        "workspace.previewFile",
        { sessionId: group.id, path: publicReportPath }
      );
      expect(groupReportPreview.kind).toBe("text");
      expect(groupReportPreview.textContent).toContain("PUBLIC_REPORT_410");

      const groupReportRead = await rpcCall<{ content: string }>(
        baseUrl,
        bob.accessToken,
        "workspace.readFile",
        { sessionId: group.id, path: publicReportPath, encoding: "utf8" }
      );
      expect(groupReportRead.content).toContain("PUBLIC_REPORT_410");
    } finally {
      getSpy.mockRestore();
      ensureSpy.mockRestore();
      fetchSpy.mockRestore();
    }
  }, 45_000);
});
