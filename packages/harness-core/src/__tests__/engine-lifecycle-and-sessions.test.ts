import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { HarnessEvent, RoutineDefinition } from "@tracking-harness/protocol";
import { buildContextSnapshot, DeterministicMockChatModel, HarnessEngine } from "../index.js";
import { enableMockProviderAndModel, createInMemoryDriver, waitForStatus } from "./helpers/harness-core-helpers.js";

describe("HarnessEngine session lifecycle, interrupts, artifacts & routines", () => {
  it("runs a turn, emits context whitebox snapshot, and preserves main thread in Side Chat", async () => {
    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({ driver });
    await enableMockProviderAndModel(engine);
    const session = await engine.createSession({ title: "Core Test" });

    await engine.sendMessage({ sessionId: session.id, content: "Hello Deep Agents" });
    await waitForStatus(engine, session.id, "idle");

    const detail = await engine.getSessionDetail(session.id);
    const contextSnapshots = detail.events.filter((e) => e.event.type === "context.snapshot");
    const completed = detail.events.filter((e) => e.event.type === "message.completed");

    expect(contextSnapshots.length).toBeGreaterThan(0);
    expect(contextSnapshots[0]!.event.type === "context.snapshot" && contextSnapshots[0]!.event.snapshot.categories.length).toBe(8);
    expect(completed.length).toBe(1);

    const beforeCount = detail.events.filter((e) => e.event.type === "message.user" || e.event.type === "message.completed").length;
    const sideRes = await engine.runSideChat({
      sessionId: session.id,
      sideChatId: "side-1",
      prompt: "Quick clarification?"
    });
    expect(sideRes.answer).toContain("Deterministic Mock Agent");

    const afterDetail = await engine.getSessionDetail(session.id);
    const afterCount = afterDetail.events.filter((e) => e.event.type === "message.user" || e.event.type === "message.completed").length;
    expect(afterCount).toBe(beforeCount);
  });

  it("handles Clarifying Cards interrupt & resume, Live Todos, Artifacts, and Diff tracking", async () => {
    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({ driver });
    await enableMockProviderAndModel(engine);
    const session = await engine.createSession();

    // 1. 澄清卡片流程
    await engine.sendMessage({ sessionId: session.id, content: "[clarify] generate report" });
    await waitForStatus(engine, session.id, "awaiting_clarification");

    const clarifyDetail = await engine.getSessionDetail(session.id);
    const clarifyEvent = clarifyDetail.events.find((e) => e.event.type === "clarification.requested");
    expect(clarifyEvent).toBeDefined();
    if (clarifyEvent?.event.type === "clarification.requested") {
      expect(clarifyEvent.event.questions[0]?.options.map((o) => o.id)).toEqual(["md", "json"]);
      await engine.resumeClarification({
        sessionId: session.id,
        interruptId: clarifyEvent.event.interruptId,
        answers: { output_format: "md" }
      });
    }
    await waitForStatus(engine, session.id, "idle");

    // 2. Live Todos + 文件写入 Diff + Artifact 生成
    await engine.sendMessage({ sessionId: session.id, content: "[todo] plan work" });
    await waitForStatus(engine, session.id, "idle");

    await engine.sendMessage({ sessionId: session.id, content: "[write:/notes.md] save notes" });
    await waitForStatus(engine, session.id, "idle");

    await engine.sendMessage({ sessionId: session.id, content: "[artifact] show summary" });
    await waitForStatus(engine, session.id, "idle");

    const full = await engine.getSessionDetail(session.id);
    expect(full.todos.length).toBe(2);
    expect(full.diffs.some((d) => d.filePath === "/notes.md" && d.additions > 0)).toBe(true);
    expect(full.artifacts.some((a) => a.title === "Architecture Summary")).toBe(true);
  });

  it("enforces HITL approval in ask mode and accepts mid-flight steering", async () => {
    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({ driver });
    await enableMockProviderAndModel(engine);
    const session = await engine.createSession({ permissionMode: "manual" });

    await engine.sendMessage({ sessionId: session.id, content: "[write:/guarded.txt] test" });
    await waitForStatus(engine, session.id, "awaiting_approval");

    const detail = await engine.getSessionDetail(session.id);
    const approval = detail.events.find((e) => e.event.type === "approval.requested");
    expect(approval).toBeDefined();
    if (approval?.event.type === "approval.requested") {
      expect(approval.event.toolName).toBe("write_file");
      await engine.resumeApproval({
        sessionId: session.id,
        interruptId: approval.event.interruptId,
        decision: "approve"
      });
    }
    await waitForStatus(engine, session.id, "idle");
    expect(driver.files.get("/guarded.txt")).toContain("[write:/guarded.txt]");

    // Steering 在下一轮开始前排队
    const steerRes = await engine.steerTurn(session.id, "Focus on security checks");
    expect(steerRes.queued).toBe(true);
    await engine.sendMessage({ sessionId: session.id, content: "Continue audit" });
    await waitForStatus(engine, session.id, "idle");

    const steeredDetail = await engine.getSessionDetail(session.id);
    expect(steeredDetail.events.some((e) => e.event.type === "steer.accepted")).toBe(true);
    const lastCompleted = [...steeredDetail.events]
      .reverse()
      .find((e) => e.event.type === "message.completed");
    expect(
      lastCompleted?.event.type === "message.completed" &&
        lastCompleted.event.content.includes("incorporating your live steering update")
    ).toBe(true);
  });

  it("rejects Diff comment submission while a session is active", async () => {
    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({ driver });
    await enableMockProviderAndModel(engine);
    const session = await engine.createSession({ title: "Review turn mutex" });
    const comments = [{ filePath: "/notes.md", line: 1, side: "after" as const, comment: "Expand this" }];

    await engine.sendMessage({ sessionId: session.id, content: "[clarify] review notes" });
    await waitForStatus(engine, session.id, "awaiting_clarification");
    await expect(engine.submitDiffComments(session.id, comments)).rejects.toThrow(
      "当前回合进行中"
    );

    const detail = await engine.getSessionDetail(session.id);
    expect(detail.events.filter((event) => event.event.type === "message.user")).toHaveLength(1);
    expect(detail.session.status).toBe("awaiting_clarification");
  });

  it("supports session metadata updates (unread/pin/rename/group/archive) and deletion", async () => {
    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({ driver });
    const group = await engine.createSessionGroup("研发项目");
    const session = await engine.createSession({ title: "初始会话" });

    const updated = await engine.updateSession({
      sessionId: session.id,
      title: "重构右键菜单",
      isUnread: true,
      isPinned: true,
      isArchived: false,
      groupId: group.id
    });
    expect(updated.title).toBe("重构右键菜单");
    expect(updated.isUnread).toBe(true);
    expect(updated.isPinned).toBe(true);
    expect(updated.groupId).toBe(group.id);

    const renamedGroup = await engine.renameSessionGroup(group.id, "核心工作流");
    expect(renamedGroup.name).toBe("核心工作流");

    await engine.deleteSessionGroup(group.id);
    const afterGroupDelete = await engine.getSessionDetail(session.id);
    expect(afterGroupDelete.session.groupId).toBeUndefined();

    const deleted = await engine.deleteSession(session.id);
    expect(deleted.deleted).toBe(true);
    expect(await engine.listSessions()).toHaveLength(0);

    // 验证运行前排队 steer 的会话删除后不会残留事件记录
    const s2 = await engine.createSession({ title: "待清理运行会话" });
    await engine.steerTurn(s2.id, "pending steer");
    const del2 = await engine.deleteSession(s2.id);
    expect(del2.deleted).toBe(true);
    expect(await driver.persistence.events.readAfter(s2.id, 0)).toEqual([]);
  });

  it("computes consistent context allocation metrics and provides baseline snapshot for empty sessions", async () => {
    const snap = buildContextSnapshot(142, {
      totalTokens: 1_000_000,
      autocompactBufferRatio: 0.15,
      systemPromptText: "System prompt baseline text",
      mcpAssets: [],
      skills: [],
      memoryFiles: [],
      systemToolDefsText: "ls read_file write_file"
    });

    expect(snap.usedTokens).toBeGreaterThan(142);
    expect(snap.usedPercent).toBeGreaterThan(0);
    expect(snap.reservedTokens).toBe(150_000);
    expect(snap.reservedPercent).toBe(15);
    expect(snap.allocatedTokens).toBe(snap.usedTokens + 150_000);
    expect(snap.freeTokens).toBe(1_000_000 - snap.allocatedTokens!);
    expect(Number((snap.allocatedPercent! + snap.freePercent!).toFixed(1))).toBe(100);

    const driver = createInMemoryDriver();
    driver.env.listMemoryFiles = async () => [
      {
        path: "/memories/AGENTS.md",
        title: "Project AGENTS.md",
        scope: "project",
        enabled: true,
        tokensEstimate: 120
      }
    ];
    driver.env.listSkills = async () => [
      {
        id: "qa-skill",
        name: "qa-skill",
        description: "QA skill",
        path: "/skills/qa-skill/SKILL.md",
        scope: "project",
        enabled: true,
        tokensEstimate: 80
      }
    ];
    const engine = new HarnessEngine({ driver });
    await engine.updateSettings({ systemInstructions: "Always verify context budget." });

    const emptySession = await engine.createSession({ title: "Fresh Session" });
    const detail = await engine.getSessionDetail(emptySession.id);

    expect(detail.context).toBeDefined();
    expect(detail.context?.categories).toHaveLength(8);
    expect(detail.context?.totalTokens).toBe(1_000_000);
    expect(detail.context?.usedTokens).toBeGreaterThan(200);
    expect(detail.context?.allocatedTokens).toBe(detail.context!.usedTokens + 150_000);
    expect(detail.context?.memoryFilesList).toHaveLength(1);
    expect(detail.context?.skillsList).toHaveLength(1);
    expect(
      detail.context?.categories.find((c) => c.key === "autocompact_buffer")?.percent
    ).toBe(15);
    expect(detail.context?.categories.find((c) => c.key === "free_space")?.percent).toBe(
      detail.context?.freePercent
    );
  });

  it("supports attachment-only sendMessage and derives default session title from attachments", async () => {
    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({ driver });
    await enableMockProviderAndModel(engine);

    const session = await engine.createSession();
    expect(session.title).toBe("新对话");

    const att = {
      id: "att-core-1",
      kind: "image" as const,
      name: "ui-screenshot.png",
      path: "/.tracking-harness/uploads/ui-screenshot.png",
      mimeType: "image/png",
      sizeBytes: 68
    };
    const tinyPngB64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    driver.files.set(att.path, `[base64:image/png]\n${tinyPngB64}`);

    const res = await engine.sendMessage({
      sessionId: session.id,
      content: "",
      attachments: [att]
    });
    expect(res.accepted).toBe(true);
    await waitForStatus(engine, session.id, "idle");

    const detail = await engine.getSessionDetail(session.id);
    expect(detail.session.title).toBe("ui-screenshot.png");
    const userEvents = detail.events.filter((e) => e.event.type === "message.user");
    expect(userEvents).toHaveLength(1);
    expect(userEvents[0]?.event.type === "message.user" && userEvents[0].event.attachments).toEqual([
      att
    ]);
  });

  it("defers message.completed on interrupt and rejects concurrent sendMessage while running or awaiting user decision", async () => {
    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({ driver });
    await enableMockProviderAndModel(engine);

    // 1. awaiting_clarification: 不提前发出 message.completed，拒绝 sendMessage，且恢复后正常完结
    const clarifySess = await engine.createSession({ title: "Clarify Mutex" });
    await engine.sendMessage({ sessionId: clarifySess.id, content: "[clarify] audit workspace" });
    await waitForStatus(engine, clarifySess.id, "awaiting_clarification");

    const clarifyDetail = await engine.getSessionDetail(clarifySess.id);
    expect(clarifyDetail.events.some((e) => e.event.type === "message.completed")).toBe(false);
    expect(clarifyDetail.events.some((e) => e.event.type === "tool.completed")).toBe(false);
    expect(
      clarifyDetail.events.some(
        (e) => e.event.type === "tool.started" && e.event.toolName === "request_clarification"
      )
    ).toBe(true);

    await expect(
      engine.sendMessage({ sessionId: clarifySess.id, content: "bypass clarification" })
    ).rejects.toThrow(/正在等待用户澄清/);

    const afterRejectedClarify = await engine.getSessionDetail(clarifySess.id);
    expect(afterRejectedClarify.session.status).toBe("awaiting_clarification");
    expect(afterRejectedClarify.events.filter((e) => e.event.type === "message.user")).toHaveLength(1);

    const clarifyEvent = clarifyDetail.events.find((e) => e.event.type === "clarification.requested");
    expect(clarifyEvent).toBeDefined();
    if (clarifyEvent?.event.type === "clarification.requested") {
      await engine.resumeClarification({
        sessionId: clarifySess.id,
        interruptId: clarifyEvent.event.interruptId,
        answers: { output_format: "md" }
      });
    }
    await waitForStatus(engine, clarifySess.id, "idle");
    const completedClarify = await engine.getSessionDetail(clarifySess.id);
    expect(
      completedClarify.events.some(
        (e) => e.event.type === "tool.completed" && e.event.toolName === "request_clarification"
      )
    ).toBe(true);
    expect(completedClarify.events.some((e) => e.event.type === "message.completed")).toBe(true);

    // 2. awaiting_approval: 不提前发出 message.completed，拒绝 sendMessage，且审批后正常完结
    const approvalSess = await engine.createSession({
      title: "Approval Mutex",
      permissionMode: "manual"
    });
    await engine.sendMessage({ sessionId: approvalSess.id, content: "[write:/ask-guard.txt] content" });
    await waitForStatus(engine, approvalSess.id, "awaiting_approval");

    const approvalDetail = await engine.getSessionDetail(approvalSess.id);
    expect(approvalDetail.events.some((e) => e.event.type === "message.completed")).toBe(false);
    expect(approvalDetail.events.some((e) => e.event.type === "tool.completed")).toBe(false);

    await expect(
      engine.sendMessage({ sessionId: approvalSess.id, content: "bypass approval" })
    ).rejects.toThrow(/正在等待用户审批/);

    const approvalEvent = approvalDetail.events.find((e) => e.event.type === "approval.requested");
    expect(approvalEvent).toBeDefined();
    if (approvalEvent?.event.type === "approval.requested") {
      await engine.resumeApproval({
        sessionId: approvalSess.id,
        interruptId: approvalEvent.event.interruptId,
        decision: "approve"
      });
    }
    await waitForStatus(engine, approvalSess.id, "idle");

    // 3. awaiting_takeover: 不提前发出 message.completed，拒绝 sendMessage，且接管后正常完结
    const takeoverSess = await engine.createSession({ title: "Takeover Mutex" });
    await engine.sendMessage({ sessionId: takeoverSess.id, content: "[takeover] portal login" });
    await waitForStatus(engine, takeoverSess.id, "awaiting_takeover");

    const takeoverDetail = await engine.getSessionDetail(takeoverSess.id);
    expect(takeoverDetail.events.some((e) => e.event.type === "message.completed")).toBe(false);
    await expect(
      engine.sendMessage({ sessionId: takeoverSess.id, content: "bypass takeover" })
    ).rejects.toThrow(/正在等待用户接管/);

    const takeoverEvent = takeoverDetail.events.find((e) => e.event.type === "takeover.requested");
    expect(takeoverEvent).toBeDefined();
    if (takeoverEvent?.event.type === "takeover.requested") {
      await engine.resumeTakeover({
        sessionId: takeoverSess.id,
        interruptId: takeoverEvent.event.interruptId,
        resolution: "resumed"
      });
    }
    await waitForStatus(engine, takeoverSess.id, "idle");

    // 4. running 期间并发 sendMessage 同样被拒绝
    const runningSess = await engine.createSession({ title: "Running Mutex" });
    const firstSend = await engine.sendMessage({ sessionId: runningSess.id, content: "first turn" });
    expect(firstSend.accepted).toBe(true);
    await expect(
      engine.sendMessage({ sessionId: runningSess.id, content: "concurrent second turn" })
    ).rejects.toThrow(/当前回合仍在运行/);
    await waitForStatus(engine, runningSess.id, "idle");
    const runningDetail = await engine.getSessionDetail(runningSess.id);
    expect(runningDetail.events.filter((e) => e.event.type === "message.user")).toHaveLength(1);
  });

  it("increments artifact versions monotonically across turns and engine restarts (#75)", async () => {
    const driver = createInMemoryDriver();
    const engine1 = new HarnessEngine({ driver });
    await enableMockProviderAndModel(engine1);

    const session = await engine1.createSession({ title: "Artifact Versioning" });

    // 第 1 回合：生成 v1
    await engine1.sendMessage({ sessionId: session.id, content: "[artifact] first draft" });
    await waitForStatus(engine1, session.id, "idle");

    // 第 2 回合：同会话再次生成同名产物 -> 必须递增为 v2
    await engine1.sendMessage({ sessionId: session.id, content: "[artifact] second revision" });
    await waitForStatus(engine1, session.id, "idle");

    const detailAfterTwoTurns = await engine1.getSessionDetail(session.id);
    expect(detailAfterTwoTurns.artifacts.map((a) => `${a.title}:v${a.version}`)).toEqual([
      "Architecture Summary:v1",
      "Architecture Summary:v2"
    ]);

    // 模拟守护进程重启：使用同一持久化驱动重建 HarnessEngine 实例，第 3 回合必须继续递增为 v3
    const engine2 = new HarnessEngine({ driver });
    await engine2.sendMessage({ sessionId: session.id, content: "[artifact] third revision after restart" });
    await waitForStatus(engine2, session.id, "idle");

    const detailAfterRestart = await engine2.getSessionDetail(session.id);
    expect(detailAfterRestart.artifacts.map((a) => `${a.title}:v${a.version}`)).toEqual([
      "Architecture Summary:v1",
      "Architecture Summary:v2",
      "Architecture Summary:v3"
    ]);
    expect(detailAfterRestart.artifacts[0]?.content).toContain("first draft");
    expect(detailAfterRestart.artifacts[1]?.content).toContain("second revision");
    expect(detailAfterRestart.artifacts[2]?.content).toContain("third revision after restart");

    // 验证 buildArtifactVersionMap 与 createArtifactEmitterMiddleware 对同名跨 kind 产物保持单调递增
    const { buildArtifactVersionMap, createArtifactEmitterMiddleware } = await import(
      "../middleware/artifact-emitter.js"
    );
    const seedVersions = buildArtifactVersionMap(detailAfterRestart.events);
    expect(seedVersions.get("Architecture Summary")).toBe(3);

    const emittedEvents: HarnessEvent[] = [];
    const mw = createArtifactEmitterMiddleware((ev) => emittedEvents.push(ev), seedVersions);
    const emitTool = mw.tools?.[0];
    expect(emitTool).toBeDefined();
    await emitTool!.invoke({
      title: "Architecture Summary",
      kind: "html",
      content: "<div>HTML v4</div>"
    });
    expect(emittedEvents).toHaveLength(1);
    expect(emittedEvents[0]?.type).toBe("artifact.emitted");
    if (emittedEvents[0]?.type === "artifact.emitted") {
      expect(emittedEvents[0].artifact.version).toBe(4);
    }
  });

  it("enforces enabled and webhookEnabled flags in triggerRoutine without creating sessions (#77)", async () => {
    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({ driver });
    await enableMockProviderAndModel(engine);

    const pausedRoutine: RoutineDefinition = {
      id: "rtn-paused",
      name: "Paused Routine",
      prompt: "Should not run on webhook or cron",
      scheduleCron: "0 9 * * *",
      webhookEnabled: true,
      enabled: false,
      workspaceId: "default",
      lastStatus: "idle"
    };
    const webhookDisabledRoutine: RoutineDefinition = {
      id: "rtn-no-hook",
      name: "Cron Only Routine",
      prompt: "Should not run on webhook",
      scheduleCron: "0 9 * * *",
      webhookEnabled: false,
      enabled: true,
      workspaceId: "default",
      lastStatus: "idle"
    };

    await expect(engine.triggerRoutine(pausedRoutine, "webhook")).rejects.toThrow(/paused|disabled/i);
    await expect(engine.triggerRoutine(pausedRoutine, "cron")).rejects.toThrow(/paused|disabled/i);
    await expect(engine.triggerRoutine(webhookDisabledRoutine, "webhook")).rejects.toThrow(
      /webhook trigger is disabled/i
    );

    const sessionsAfterRejected = await driver.persistence.sessions.list();
    expect(sessionsAfterRejected).toHaveLength(0);

    // 显式手动触发与开启开关的 Webhook 触发应正常放行
    const validRes = await engine.triggerRoutine(
      { ...pausedRoutine, enabled: true, webhookEnabled: true },
      "webhook"
    );
    expect(validRes.sessionId).toMatch(/^sess_/);
    await waitForStatus(engine, validRes.sessionId, "idle");
  });

  it("supports session export, auto-archive policy with unarchive bump, and ephemeral session restrictions", async () => {
    const driver = createInMemoryDriver();
    const deleteThreadSpy = vi.spyOn(
      driver.persistence.checkpointer as unknown as { deleteThread: (threadId: string) => Promise<void> },
      "deleteThread"
    );
    const engine = new HarnessEngine({ driver });
    await enableMockProviderAndModel(engine);

    const oldIso = new Date(Date.now() - 40 * 86_400_000).toISOString();
    const recentIso = new Date(Date.now() - 2 * 86_400_000).toISOString();

    const sOld = await engine.createSession({ title: "超期普通会话" });
    await driver.persistence.sessions.update(sOld.id, { updatedAt: oldIso });

    const sPinned = await engine.createSession({ title: "超期置顶会话" });
    await driver.persistence.sessions.update(sPinned.id, { isPinned: true, updatedAt: oldIso });

    const sFresh = await engine.createSession({ title: "近期活跃会话" });
    await driver.persistence.sessions.update(sFresh.id, { updatedAt: recentIso });

    const eph = await engine.createSession({ title: "内核临时会话", isEphemeral: true });
    expect(eph.isEphemeral).toBe(true);
    expect((await engine.listSessions()).map((s) => s.id)).not.toContain(eph.id);

    // 临时会话禁止置顶、归档与分组
    await expect(engine.updateSession({ sessionId: eph.id, isPinned: true })).rejects.toThrow();
    await expect(engine.updateSession({ sessionId: eph.id, isArchived: true })).rejects.toThrow();
    await expect(engine.updateSession({ sessionId: eph.id, groupId: "grp-1" })).rejects.toThrow();

    // 自动归档仅归档超期且未置顶的普通会话
    await engine.updateSettings({
      autoArchivePolicy: { enabled: true, inactiveDays: 30, skipPinned: true }
    });
    expect((await engine.getSessionDetail(sOld.id, 0)).session.isArchived).toBe(true);
    expect((await engine.getSessionDetail(sPinned.id, 0)).session.isArchived).toBeFalsy();
    expect((await engine.getSessionDetail(sFresh.id, 0)).session.isArchived).toBeFalsy();

    // 手动取消归档后刷新 updatedAt，再次触发自动归档不会立即重新归档
    const unarchived = await engine.updateSession({ sessionId: sOld.id, isArchived: false });
    expect(unarchived.isArchived).toBe(false);
    expect(Date.now() - Date.parse(unarchived.updatedAt)).toBeLessThan(60_000);
    const secondRun = await engine.runAutoArchive();
    expect(secondRun.archivedCount).toBe(0);

    // 对话导出 Markdown / JSON 与临时会话删除清理检查点
    await engine.sendMessage({ sessionId: sFresh.id, content: "验证导出消息" });
    await waitForStatus(engine, sFresh.id, "idle");
    const mdRes = await engine.exportSession({ sessionId: sFresh.id, format: "markdown" });
    expect(mdRes.mimeType).toBe("text/markdown;charset=utf-8");
    expect(mdRes.content).toContain("验证导出消息");
    const jsonRes = await engine.exportSession({ sessionId: sFresh.id, format: "json" });
    expect(JSON.parse(jsonRes.content).schemaVersion).toBe(1);

    const delEph = await engine.deleteSession(eph.id);
    expect(delEph.deleted).toBe(true);
    expect(delEph.wasEphemeral).toBe(true);
    expect(deleteThreadSpy).toHaveBeenCalledWith(eph.id);
  });

  it("resumes multiple sequential execute approvals on one assistantMessageId without duplicate tool.started or duplicated text (#415)", async () => {
    const driver = createInMemoryDriver();
    const scriptedModel = new DeterministicMockChatModel({
      scriptedResponses: [
        {
          content: "我先执行第一个检查命令。",
          reasoning: "Step 1: run echo one",
          toolCalls: [{ id: "tc_415_1", name: "execute", args: { command: "echo one" } }]
        },
        {
          content: "接着执行第二个检查命令。",
          reasoning: "Step 2: run echo two",
          toolCalls: [{ id: "tc_415_2", name: "execute", args: { command: "echo two" } }]
        },
        {
          content: "两个命令均已执行完成。",
          reasoning: "All done."
        }
      ]
    });
    const engine = new HarnessEngine({
      driver,
      modelFactoryOptions: { mockModelFactory: () => scriptedModel }
    });
    await enableMockProviderAndModel(engine);
    const session = await engine.createSession({ title: "Sequential Approvals #415", permissionMode: "manual" });

    await engine.sendMessage({ sessionId: session.id, content: "请依次执行两个命令" });
    await waitForStatus(engine, session.id, "awaiting_approval");

    const d1 = await engine.getSessionDetail(session.id);
    const app1 = [...d1.events].reverse().find((e) => e.event.type === "approval.requested");
    expect(app1?.event.type).toBe("approval.requested");
    if (app1?.event.type === "approval.requested") {
      await engine.resumeApproval({
        sessionId: session.id,
        interruptId: app1.event.interruptId,
        decision: "approve"
      });
    }

    await waitForStatus(engine, session.id, "awaiting_approval");
    const d2 = await engine.getSessionDetail(session.id);
    const app2 = [...d2.events].reverse().find((e) => e.event.type === "approval.requested");
    expect(app2?.event.type).toBe("approval.requested");
    if (app2?.event.type === "approval.requested") {
      await engine.resumeApproval({
        sessionId: session.id,
        interruptId: app2.event.interruptId,
        decision: "approve"
      });
    }

    await waitForStatus(engine, session.id, "idle");
    const full = await engine.getSessionDetail(session.id);

    const startedIds = full.events
      .filter((e) => e.event.type === "tool.started")
      .map((e) => (e.event.type === "tool.started" ? e.event.toolCallId : ""));
    expect(startedIds).toEqual(["tc_415_1", "tc_415_2"]);

    const completedIds = full.events
      .filter((e) => e.event.type === "tool.completed")
      .map((e) => (e.event.type === "tool.completed" ? e.event.toolCallId : ""));
    expect(completedIds).toEqual(["tc_415_1", "tc_415_2"]);

    const astMsgIds = new Set(
      full.events.flatMap((e) => {
        const ev = e.event;
        if (
          ev.type === "reasoning.delta" ||
          ev.type === "token.delta" ||
          ev.type === "tool.started" ||
          ev.type === "tool.completed" ||
          ev.type === "message.completed"
        ) {
          return ev.messageId ? [ev.messageId] : [];
        }
        return [];
      })
    );
    expect(astMsgIds.size).toBe(1);

    const completedMsgs = full.events.filter((e) => e.event.type === "message.completed");
    expect(completedMsgs).toHaveLength(1);
    const finalMsg =
      completedMsgs[0]?.event.type === "message.completed" ? completedMsgs[0].event : undefined;
    expect(finalMsg?.content.match(/我先执行第一个检查命令。/g)).toHaveLength(1);
    expect(finalMsg?.content.match(/接着执行第二个检查命令。/g)).toHaveLength(1);
    expect(finalMsg?.content.match(/两个命令均已执行完成。/g)).toHaveLength(1);
    expect(finalMsg?.reasoning?.match(/Step 1: run echo one/g)).toHaveLength(1);
    expect(finalMsg?.reasoning?.match(/Step 2: run echo two/g)).toHaveLength(1);
  });

  it("handles edit/reject decisions and restart-restored approval resume without duplicate tool.started (#415)", async () => {
    const driver = createInMemoryDriver();

    // 1. 审批 edit 与 reject 场景
    const editRejectModel = new DeterministicMockChatModel({
      scriptedResponses: [
        {
          content: "尝试运行命令 1。",
          toolCalls: [{ id: "tc_edit_1", name: "execute", args: { command: "echo old" } }]
        },
        {
          content: "尝试运行命令 2。",
          toolCalls: [{ id: "tc_reject_2", name: "execute", args: { command: "echo dangerous" } }]
        },
        {
          content: "已按审批意见完成。"
        }
      ]
    });
    const engine1 = new HarnessEngine({
      driver,
      modelFactoryOptions: { mockModelFactory: () => editRejectModel }
    });
    await enableMockProviderAndModel(engine1);
    const sess1 = await engine1.createSession({ title: "Edit/Reject #415", permissionMode: "manual" });

    await engine1.sendMessage({ sessionId: sess1.id, content: "测试修改与拒绝" });
    await waitForStatus(engine1, sess1.id, "awaiting_approval");
    const s1d1 = await engine1.getSessionDetail(sess1.id);
    const int1 = [...s1d1.events].reverse().find((e) => e.event.type === "approval.requested");
    if (int1?.event.type === "approval.requested") {
      await engine1.resumeApproval({
        sessionId: sess1.id,
        interruptId: int1.event.interruptId,
        decision: "edit",
        editedArgs: { command: "echo edited" }
      });
    }

    await waitForStatus(engine1, sess1.id, "awaiting_approval");
    const s1d2 = await engine1.getSessionDetail(sess1.id);
    const int2 = [...s1d2.events].reverse().find((e) => e.event.type === "approval.requested");
    if (int2?.event.type === "approval.requested") {
      await engine1.resumeApproval({
        sessionId: sess1.id,
        interruptId: int2.event.interruptId,
        decision: "reject",
        note: "User denied dangerous command"
      });
    }

    await waitForStatus(engine1, sess1.id, "idle");
    const s1Full = await engine1.getSessionDetail(sess1.id);
    const s1Started = s1Full.events
      .filter((e) => e.event.type === "tool.started")
      .map((e) => (e.event.type === "tool.started" ? e.event.toolCallId : ""));
    expect(s1Started).toEqual(["tc_edit_1", "tc_reject_2"]);

    const s1UpdatedEdit = s1Full.events.find(
      (e) => e.event.type === "tool.updated" && e.event.toolCallId === "tc_edit_1"
    );
    expect(
      s1UpdatedEdit?.event.type === "tool.updated" ? s1UpdatedEdit.event.args : {}
    ).toEqual({ command: "echo edited" });

    const s1RejectCompleted = s1Full.events.find(
      (e) => e.event.type === "tool.completed" && e.event.toolCallId === "tc_reject_2"
    );
    expect(
      s1RejectCompleted?.event.type === "tool.completed" && s1RejectCompleted.event.isError
    ).toBe(true);

    // 2. 模拟服务重启：以同一 driver 创建全新 HarnessEngine 实例恢复审批
    const restartModel = new DeterministicMockChatModel({
      scriptedResponses: [
        {
          content: "重启前发起命令。",
          toolCalls: [{ id: "tc_restart_1", name: "execute", args: { command: "echo reboot" } }]
        },
        {
          content: "重启恢复执行完成。"
        }
      ]
    });
    const engineBeforeRestart = new HarnessEngine({
      driver,
      modelFactoryOptions: { mockModelFactory: () => restartModel }
    });
    const sess2 = await engineBeforeRestart.createSession({
      title: "Restart Resume #415",
      permissionMode: "manual"
    });
    await engineBeforeRestart.sendMessage({ sessionId: sess2.id, content: "测试重启恢复" });
    await waitForStatus(engineBeforeRestart, sess2.id, "awaiting_approval");

    const preRestartDetail = await engineBeforeRestart.getSessionDetail(sess2.id);
    const pendingApp = [...preRestartDetail.events]
      .reverse()
      .find((e) => e.event.type === "approval.requested");
    expect(pendingApp?.event.type).toBe("approval.requested");

    const engineAfterRestart = new HarnessEngine({
      driver,
      modelFactoryOptions: { mockModelFactory: () => restartModel }
    });
    if (pendingApp?.event.type === "approval.requested") {
      await engineAfterRestart.resumeApproval({
        sessionId: sess2.id,
        interruptId: pendingApp.event.interruptId,
        decision: "approve"
      });
    }
    await waitForStatus(engineAfterRestart, sess2.id, "idle");
    const postRestartDetail = await engineAfterRestart.getSessionDetail(sess2.id);
    const restartStarted = postRestartDetail.events
      .filter((e) => e.event.type === "tool.started")
      .map((e) => (e.event.type === "tool.started" ? e.event.toolCallId : ""));
    expect(restartStarted).toEqual(["tc_restart_1"]);
    const restartMsgIds = new Set(
      postRestartDetail.events.flatMap((e) => {
        const ev = e.event;
        if (
          ev.type === "token.delta" ||
          ev.type === "tool.started" ||
          ev.type === "tool.completed" ||
          ev.type === "message.completed"
        ) {
          return ev.messageId ? [ev.messageId] : [];
        }
        return [];
      })
    );
    expect(restartMsgIds.size).toBe(1);
  });

  it("reuses assistantMessageId across repeated HITL command approvals without duplicating tool.started or reasoning (#415)", async () => {
    const driver = createInMemoryDriver();
    let step = 0;

    const sseResponse = (chunks: unknown[]) => {
      const body = `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`;
      return new Response(body, {
        status: 200,
        headers: { "content-type": "text/event-stream" }
      });
    };

    const mockFetch = vi.fn(async () => {
      step += 1;
      if (step === 1) {
        return sseResponse([
          {
            id: "chatcmpl-step-1",
            object: "chat.completion.chunk",
            choices: [
              {
                index: 0,
                delta: { role: "assistant", content: "<think>Planning first command.</think>" },
                finish_reason: null
              }
            ]
          },
          {
            id: "chatcmpl-step-1",
            object: "chat.completion.chunk",
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_exec_1",
                      type: "function",
                      function: { name: "execute", arguments: JSON.stringify({ command: "git status" }) }
                    },
                    {
                      index: 1,
                      id: "call_exec_2",
                      type: "function",
                      function: { name: "execute", arguments: JSON.stringify({ command: "git log -n 1" }) }
                    }
                  ]
                },
                finish_reason: null
              }
            ]
          },
          {
            id: "chatcmpl-step-1",
            object: "chat.completion.chunk",
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
            usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 }
          }
        ]);
      }

      if (step === 2) {
        return sseResponse([
          {
            id: "chatcmpl-step-2",
            object: "chat.completion.chunk",
            choices: [
              {
                index: 0,
                delta: { role: "assistant", content: "<think>Checking follow-up command.</think>" },
                finish_reason: null
              }
            ]
          },
          {
            id: "chatcmpl-step-2",
            object: "chat.completion.chunk",
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_exec_3",
                      type: "function",
                      function: { name: "execute", arguments: JSON.stringify({ command: "pwd" }) }
                    }
                  ]
                },
                finish_reason: null
              }
            ]
          },
          {
            id: "chatcmpl-step-2",
            object: "chat.completion.chunk",
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
            usage: { prompt_tokens: 150, completion_tokens: 18, total_tokens: 168 }
          }
        ]);
      }

      return sseResponse([
        {
          id: "chatcmpl-step-3",
          object: "chat.completion.chunk",
          choices: [
            {
              index: 0,
              delta: { role: "assistant", content: "All approved commands completed." },
              finish_reason: null
            }
          ]
        },
        {
          id: "chatcmpl-step-3",
          object: "chat.completion.chunk",
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 180, completion_tokens: 12, total_tokens: 192 }
        }
      ]);
    });

    const engine = new HarnessEngine({
      driver,
      modelFactoryOptions: { fetchImpl: mockFetch as unknown as typeof fetch }
    });
    await engine.updateSettings({
      activeModelId: "m-hitl-415",
      providers: [
        {
          id: "p-hitl-415",
          name: "OpenAI Test",
          type: "openai",
          baseUrl: "http://127.0.0.1:19999/v1",
          apiKey: "sk-test-415",
          enabled: true
        }
      ],
      models: [
        {
          id: "m-hitl-415",
          providerId: "p-hitl-415",
          provider: "openai",
          model: "gpt-4o-mini",
          label: "GPT-4o Mini",
          enabled: true,
          supportsVision: false,
          reasoningEffort: "off",
          contextWindowTokens: 128_000,
          maxOutputTokens: 4_096,
          temperature: 0,
          fallbackModels: []
        }
      ]
    });

    const session = await engine.createSession({ permissionMode: "manual", title: "Issue 415" });
    await engine.sendMessage({ sessionId: session.id, content: "Run multiple guarded commands" });
    await waitForStatus(engine, session.id, "awaiting_approval");

    const firstDetail = await engine.getSessionDetail(session.id);
    const firstApproval = [...firstDetail.events]
      .reverse()
      .find((e) => e.event.type === "approval.requested");
    expect(firstApproval?.event.type).toBe("approval.requested");
    if (firstApproval?.event.type === "approval.requested") {
      await engine.resumeApproval({
        sessionId: session.id,
        interruptId: firstApproval.event.interruptId,
        decision: "approve"
      });
    }

    await waitForStatus(engine, session.id, "awaiting_approval");
    const secondDetail = await engine.getSessionDetail(session.id);
    const secondApproval = [...secondDetail.events]
      .reverse()
      .find((e) => e.event.type === "approval.requested");
    expect(secondApproval?.event.type).toBe("approval.requested");
    if (secondApproval?.event.type === "approval.requested") {
      await engine.resumeApproval({
        sessionId: session.id,
        interruptId: secondApproval.event.interruptId,
        decision: "edit",
        editedArgs: { command: "pwd -P" }
      });
    }

    await waitForStatus(engine, session.id, "idle");
    const finalDetail = await engine.getSessionDetail(session.id);

    const startedEvents = finalDetail.events.filter((e) => e.event.type === "tool.started");
    const updatedEvents = finalDetail.events.filter((e) => e.event.type === "tool.updated");
    const completedEvents = finalDetail.events.filter((e) => e.event.type === "tool.completed");
    const reasoningEvents = finalDetail.events.filter((e) => e.event.type === "reasoning.delta");
    const messageCompletedEvents = finalDetail.events.filter((e) => e.event.type === "message.completed");

    for (const id of ["call_exec_1", "call_exec_2", "call_exec_3"]) {
      expect(
        startedEvents.filter((e) => e.event.type === "tool.started" && e.event.toolCallId === id)
      ).toHaveLength(1);
      expect(
        completedEvents.filter((e) => e.event.type === "tool.completed" && e.event.toolCallId === id)
      ).toHaveLength(1);
    }

    const editedCompleted = completedEvents.find(
      (e) => e.event.type === "tool.completed" && e.event.toolCallId === "call_exec_3"
    );
    expect(editedCompleted?.event.type === "tool.completed" && editedCompleted.event.result).toContain(
      "executed:pwd -P"
    );
    expect(
      updatedEvents.some(
        (e) =>
          e.event.type === "tool.updated" &&
          e.event.toolCallId === "call_exec_3" &&
          e.event.args.command === "pwd -P"
      )
    ).toBe(true);

    const assistantMessageIds = new Set(
      finalDetail.events
        .map((e) => ("messageId" in e.event ? e.event.messageId : undefined))
        .filter((id): id is string => typeof id === "string" && id.startsWith("msg_ast"))
    );
    expect(assistantMessageIds.size).toBe(1);

    const joinedReasoning = reasoningEvents
      .map((e) => (e.event.type === "reasoning.delta" ? e.event.delta : ""))
      .join("");
    expect(joinedReasoning).toBe("Planning first command.Checking follow-up command.");

    expect(messageCompletedEvents).toHaveLength(1);
    if (messageCompletedEvents[0]?.event.type === "message.completed") {
      expect(messageCompletedEvents[0].event.content).toBe("All approved commands completed.");
      expect(messageCompletedEvents[0].event.reasoning).toBe(
        "Planning first command.Checking follow-up command."
      );
    }
  });

  it("sorts recommended clarifying options to the top when emitted out of order (#481)", async () => {
    const driver = createInMemoryDriver();
    let step = 0;

    const sseResponse = (chunks: unknown[]) => {
      const body = `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`;
      return new Response(body, {
        status: 200,
        headers: { "content-type": "text/event-stream" }
      });
    };

    const clarificationArgs = {
      title: "确认生成策略",
      questions: [
        {
          id: "storage",
          question: "选择存储方案",
          multiSelect: false,
          allowFreeText: true,
          options: [
            { id: "sqlite", label: "SQLite" },
            { id: "memory", label: "内存存储" },
            { id: "postgres", label: "PostgreSQL", recommended: true }
          ]
        },
        {
          id: "targets",
          question: "选择导出格式",
          multiSelect: true,
          allowFreeText: false,
          options: [
            { id: "csv", label: "CSV" },
            { id: "md", label: "Markdown", recommended: true },
            { id: "txt", label: "纯文本" },
            { id: "json", label: "JSON", recommended: true }
          ]
        }
      ]
    };

    const mockFetch = vi.fn(async () => {
      step += 1;
      if (step === 1) {
        return sseResponse([
          {
            id: "chatcmpl-clarify-1",
            object: "chat.completion.chunk",
            choices: [
              {
                index: 0,
                delta: {
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_clarify_481",
                      type: "function",
                      function: {
                        name: "request_clarification",
                        arguments: JSON.stringify(clarificationArgs)
                      }
                    }
                  ]
                },
                finish_reason: null
              }
            ]
          },
          {
            id: "chatcmpl-clarify-1",
            object: "chat.completion.chunk",
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
            usage: { prompt_tokens: 80, completion_tokens: 20, total_tokens: 100 }
          }
        ]);
      }

      return sseResponse([
        {
          id: "chatcmpl-clarify-2",
          object: "chat.completion.chunk",
          choices: [
            {
              index: 0,
              delta: { role: "assistant", content: "已按推荐方案继续处理。" },
              finish_reason: null
            }
          ]
        },
        {
          id: "chatcmpl-clarify-2",
          object: "chat.completion.chunk",
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 120, completion_tokens: 15, total_tokens: 135 }
        }
      ]);
    });

    const engine = new HarnessEngine({
      driver,
      modelFactoryOptions: { fetchImpl: mockFetch as unknown as typeof fetch }
    });
    await engine.updateSettings({
      activeModelId: "m-clarify-481",
      providers: [
        {
          id: "p-clarify-481",
          name: "OpenAI Test",
          type: "openai",
          baseUrl: "http://127.0.0.1:19999/v1",
          apiKey: "sk-test-481",
          enabled: true
        }
      ],
      models: [
        {
          id: "m-clarify-481",
          providerId: "p-clarify-481",
          provider: "openai",
          model: "gpt-4o-mini",
          label: "GPT-4o Mini",
          enabled: true,
          supportsVision: false,
          reasoningEffort: "off",
          contextWindowTokens: 128_000,
          maxOutputTokens: 4_096,
          temperature: 0,
          fallbackModels: []
        }
      ]
    });

    const session = await engine.createSession({ title: "Issue 481" });
    await engine.sendMessage({ sessionId: session.id, content: "帮我初始化持久化方案" });
    await waitForStatus(engine, session.id, "awaiting_clarification");

    const detail = await engine.getSessionDetail(session.id);
    const clarifyEv = detail.events.find((e) => e.event.type === "clarification.requested");
    expect(clarifyEv?.event.type).toBe("clarification.requested");
    if (clarifyEv?.event.type === "clarification.requested") {
      expect(clarifyEv.event.questions[0]?.options.map((o) => o.id)).toEqual([
        "postgres",
        "sqlite",
        "memory"
      ]);
      expect(clarifyEv.event.questions[1]?.options.map((o) => o.id)).toEqual([
        "md",
        "json",
        "csv",
        "txt"
      ]);
      await engine.resumeClarification({
        sessionId: session.id,
        interruptId: clarifyEv.event.interruptId,
        answers: {
          storage: "postgres",
          targets: ["md", "json"]
        }
      });
    }

    await waitForStatus(engine, session.id, "idle");
  });
});
