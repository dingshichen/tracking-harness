import { describe, expect, it } from "vitest";
import { HarnessEvent } from "@tracking-harness/protocol";
import { HarnessEngine } from "../index.js";
import { enableMockProviderAndModel, createInMemoryDriver, waitForStatus } from "./helpers/harness-core-helpers.js";

describe("HarnessEngine browser/desktop takeover & remote control transfer", () => {
  it("handles Browser Takeover interrupt & resume", async () => {
    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({ driver });
    await enableMockProviderAndModel(engine);
    const session = await engine.createSession();

    await engine.sendMessage({ sessionId: session.id, content: "[takeover] log into portal" });
    await waitForStatus(engine, session.id, "awaiting_takeover");

    const detail = await engine.getSessionDetail(session.id);
    const takeoverReq = detail.events.find((e) => e.event.type === "takeover.requested");
    expect(takeoverReq).toBeDefined();
    if (takeoverReq?.event.type === "takeover.requested") {
      expect(takeoverReq.event.vncUrl).toContain("6080");
      await engine.resumeTakeover({
        sessionId: session.id,
        interruptId: takeoverReq.event.interruptId,
        resolution: "resumed",
        note: "CAPTCHA solved"
      });
    }
    await waitForStatus(engine, session.id, "idle");

    const finalDetail = await engine.getSessionDetail(session.id);
    expect(finalDetail.events.some((e) => e.event.type === "takeover.resolved")).toBe(true);
  });

  it("handles Browser/Desktop Takeover abort resolution and target forwarding (#166)", async () => {
    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({ driver });
    await enableMockProviderAndModel(engine);
    const session = await engine.createSession();

    await engine.sendMessage({
      sessionId: session.id,
      content: "[takeover:desktop] handle desktop confirmation"
    });
    await waitForStatus(engine, session.id, "awaiting_takeover");

    const detail = await engine.getSessionDetail(session.id);
    const takeoverReq = detail.events.find((e) => e.event.type === "takeover.requested");
    expect(takeoverReq).toBeDefined();
    if (takeoverReq?.event.type === "takeover.requested") {
      expect(takeoverReq.event.reason).toBe("manual");
      expect(takeoverReq.event.target).toBe("desktop");
      expect(takeoverReq.event.url).toBe("desktop://sandbox");
      await engine.resumeTakeover({
        sessionId: session.id,
        interruptId: takeoverReq.event.interruptId,
        resolution: "aborted",
        note: "User cancelled takeover"
      });
    }
    await waitForStatus(engine, session.id, "idle");

    const finalDetail = await engine.getSessionDetail(session.id);
    const resolved = finalDetail.events.find((e) => e.event.type === "takeover.resolved");
    expect(resolved).toBeDefined();
    if (resolved?.event.type === "takeover.resolved") {
      expect(resolved.event.resolution).toBe("aborted");
    }
    const toolDone = finalDetail.events.find(
      (e) => e.event.type === "tool.completed" && e.event.toolName === "browser_request_takeover"
    );
    expect(toolDone?.event.type === "tool.completed" ? toolDone.event.result : "").toContain(
      "takeover_aborted"
    );
  });

  it("allows another client of the same user to complete or abort awaiting_takeover directly with control transfer (#171)", async () => {
    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({ driver });
    await enableMockProviderAndModel(engine);
    const session = await engine.createSession();

    // 设备 A 发起并触发验证码中断
    await engine.sendMessage({
      sessionId: session.id,
      content: "[takeover] cross-device captcha handoff",
      clientId: "client-a",
      deviceLabel: "设备 A"
    });
    await waitForStatus(engine, session.id, "awaiting_takeover");

    const detail1 = await engine.getSessionDetail(session.id);
    const req1 = detail1.events.find((e) => e.event.type === "takeover.requested");
    expect(req1?.event.type).toBe("takeover.requested");
    if (req1?.event.type === "takeover.requested") {
      // 设备 B 直接交还（无需先调用 takeoverControl）
      await engine.resumeTakeover({
        sessionId: session.id,
        interruptId: req1.event.interruptId,
        resolution: "resumed",
        note: "Handled on device B",
        clientId: "client-b",
        deviceLabel: "设备 B"
      });
    }
    await waitForStatus(engine, session.id, "idle");

    const afterResume = await engine.getSessionDetail(session.id);
    expect(
      afterResume.events.some(
        (e) =>
          e.event.type === "control.transferred" &&
          e.event.controllerClientId === "client-b" &&
          e.event.controlEpoch === 2 &&
          e.event.reason === "remote_takeover"
      )
    ).toBe(true);
    expect(
      afterResume.events.some(
        (e) => e.event.type === "takeover.resolved" && e.event.resolution === "resumed"
      )
    ).toBe(true);

    // 同一会话切回设备 A 再次触发登录接管，验证设备 B 直接取消（aborted）
    await engine.sendMessage({
      sessionId: session.id,
      content: "[takeover:login] login wall on device A",
      clientId: "client-a",
      deviceLabel: "设备 A"
    });
    await waitForStatus(engine, session.id, "awaiting_takeover");
    const detail2 = await engine.getSessionDetail(session.id);
    const req2 = [...detail2.events].reverse().find((e) => e.event.type === "takeover.requested");
    expect(req2?.event.type).toBe("takeover.requested");
    if (req2?.event.type === "takeover.requested") {
      await engine.resumeTakeover({
        sessionId: session.id,
        interruptId: req2.event.interruptId,
        resolution: "aborted",
        clientId: "client-b",
        deviceLabel: "设备 B"
      });
    }
    await waitForStatus(engine, session.id, "idle");

    const afterAbort = await engine.getSessionDetail(session.id);
    const resolvedAbort = [...afterAbort.events]
      .reverse()
      .find((e) => e.event.type === "takeover.resolved");
    expect(resolvedAbort?.event.type === "takeover.resolved" ? resolvedAbort.event.resolution : "").toBe(
      "aborted"
    );
  });

  it("blocks remote takeover and control claims when defaultAllowRemoteControl is disabled (#210)", async () => {
    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({ driver });
    await enableMockProviderAndModel(engine);

    const initialSettings = await engine.getSettings();
    expect(initialSettings.worktreePreferences?.defaultAllowRemoteControl).toBe(true);

    const updatedSettings = await engine.updateSettings({
      worktreePreferences: { defaultAllowRemoteControl: false }
    });
    expect(updatedSettings.worktreePreferences?.defaultAllowRemoteControl).toBe(false);

    const session = await engine.createSession({ title: "No Remote Control Session" });

    await engine.sendMessage({
      sessionId: session.id,
      content: "[slow-tool:1500] 关闭远程接管核心单测",
      clientId: "client-a",
      deviceLabel: "设备 A"
    });
    await waitForStatus(engine, session.id, "running");

    const runningDetail = await engine.getSessionDetail(session.id);
    const listedSessions = await engine.listSessions();
    const listedTarget = listedSessions.find((item) => item.id === session.id);

    expect(runningDetail.session.control?.controllerClientId).toBe("client-a");
    expect(runningDetail.session.control?.allowRemoteControl).toBe(false);
    expect(runningDetail.session.control?.controlEpoch).toBe(1);
    expect(listedTarget?.control?.controllerClientId).toBe("client-a");
    expect(listedTarget?.control?.allowRemoteControl).toBe(false);
    expect(listedTarget?.control?.controlEpoch).toBe(1);

    const initialControlEvents = runningDetail.events.filter(
      (e) => e.event.type === "control.transferred"
    );
    expect(initialControlEvents).toHaveLength(1);
    expect(initialControlEvents[0]?.event).toMatchObject({
      type: "control.transferred",
      controllerClientId: "client-a",
      controlEpoch: 1,
      allowRemoteControl: false
    });

    const deniedMsg = "该会话未开启远程接管，无法从其他窗口接手。";
    await expect(
      engine.takeoverSessionControl({
        sessionId: session.id,
        clientId: "client-b",
        deviceLabel: "设备 B"
      })
    ).rejects.toThrow(deniedMsg);
    await expect(
      engine.steerTurn(session.id, "非法跨窗纠偏", {
        clientId: "client-b",
        deviceLabel: "设备 B"
      })
    ).rejects.toThrow(deniedMsg);
    await expect(
      engine.abortRun(session.id, {
        clientId: "client-b",
        deviceLabel: "设备 B"
      })
    ).rejects.toThrow(deniedMsg);

    const afterDenyDetail = await engine.getSessionDetail(session.id);
    expect(afterDenyDetail.session.status).toBe("running");
    expect(afterDenyDetail.session.control?.controllerClientId).toBe("client-a");
    expect(afterDenyDetail.session.control?.controlEpoch).toBe(1);
    expect(afterDenyDetail.session.control?.allowRemoteControl).toBe(false);
    expect(
      afterDenyDetail.events.filter((e) => e.event.type === "control.transferred")
    ).toHaveLength(1);

    // 原控制器仍保有控制权且可正常纠偏完成
    const selfCheck = await engine.takeoverSessionControl({
      sessionId: session.id,
      clientId: "client-a"
    });
    expect(selfCheck.takenOver).toBe(false);
    expect(selfCheck.control.controlEpoch).toBe(1);
    expect(selfCheck.control.allowRemoteControl).toBe(false);

    const steerRes = await engine.steerTurn(session.id, "原设备合法纠偏", {
      clientId: "client-a"
    });
    expect(steerRes.queued).toBe(true);

    await waitForStatus(engine, session.id, "idle", 10_000);
    const finishedDetail = await engine.getSessionDetail(session.id);
    const completedMsgs = finishedDetail.events
      .map((e) => e.event)
      .filter(
        (ev): ev is Extract<HarnessEvent, { type: "message.completed" }> =>
          ev.type === "message.completed"
      );
    expect(completedMsgs[completedMsgs.length - 1]?.content).toContain("原设备合法纠偏");
    expect(completedMsgs[completedMsgs.length - 1]?.content).not.toContain("非法跨窗纠偏");

    // 回到 idle 后第二客户端仍无法在未开放接管的会话上发送消息或抢权
    await expect(
      engine.sendMessage({
        sessionId: session.id,
        content: "空窗期跨窗口发送",
        clientId: "client-b",
        deviceLabel: "设备 B"
      })
    ).rejects.toThrow(deniedMsg);
    expect((await engine.getSessionDetail(session.id)).session.control?.controlEpoch).toBe(1);

    // 模拟冷启动重建引擎后从事件流恢复 allowRemoteControl === false，仍拒绝第二设备接管
    const recoveredEngine = new HarnessEngine({ driver });
    await expect(
      recoveredEngine.takeoverSessionControl({
        sessionId: session.id,
        clientId: "client-b",
        deviceLabel: "设备 B"
      })
    ).rejects.toThrow(deniedMsg);
    const recoveredDetail = await recoveredEngine.getSessionDetail(session.id);
    expect(recoveredDetail.session.control?.allowRemoteControl).toBe(false);
    expect(recoveredDetail.session.control?.controlEpoch).toBe(1);
  }, 20_000);

  it("allows another client to resume or abort awaiting_takeover when allowRemoteControl is disabled without opening running takeover (#211)", async () => {
    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({ driver });
    await enableMockProviderAndModel(engine);

    await engine.updateSettings({
      worktreePreferences: { defaultAllowRemoteControl: false }
    });

    const session = await engine.createSession({ title: "Closed Remote Takeover Handoff" });

    // 1. 设备 A 发起并触发验证码 Human Takeover，策略关闭远程接管
    await engine.sendMessage({
      sessionId: session.id,
      content: "[takeover] 远程接管关闭下的人工接管交还",
      clientId: "client-a",
      deviceLabel: "设备 A"
    });
    await waitForStatus(engine, session.id, "awaiting_takeover");

    const awaitingDetail = await engine.getSessionDetail(session.id);
    expect(awaitingDetail.session.control?.controllerClientId).toBe("client-a");
    expect(awaitingDetail.session.control?.controlEpoch).toBe(1);
    expect(awaitingDetail.session.control?.allowRemoteControl).toBe(false);

    const req1 = awaitingDetail.events.find((e) => e.event.type === "takeover.requested");
    expect(req1?.event.type).toBe("takeover.requested");
    const interrupt1Id = req1?.event.type === "takeover.requested" ? req1.event.interruptId : "";

    // awaiting_takeover 期间其他非人工接管动作仍严格受 allowRemoteControl=false 拒绝
    const deniedMsg = "该会话未开启远程接管，无法从其他窗口接手。";
    await expect(
      engine.takeoverSessionControl({
        sessionId: session.id,
        clientId: "client-b",
        deviceLabel: "设备 B"
      })
    ).rejects.toThrow(deniedMsg);
    await expect(
      engine.steerTurn(session.id, "非法纠偏211", {
        clientId: "client-b",
        deviceLabel: "设备 B"
      })
    ).rejects.toThrow(deniedMsg);
    await expect(
      engine.abortRun(session.id, {
        clientId: "client-b",
        deviceLabel: "设备 B"
      })
    ).rejects.toThrow(deniedMsg);

    // 2. 设备 B 直接交还（resumed）必须成功，且不转移会话控制权、不递增 controlEpoch
    const resumedRes = await engine.resumeTakeover({
      sessionId: session.id,
      interruptId: interrupt1Id,
      resolution: "resumed",
      note: "设备 B 完成人机验证",
      clientId: "client-b",
      deviceLabel: "设备 B"
    });
    expect(resumedRes.resumed).toBe(true);
    await waitForStatus(engine, session.id, "idle");

    const afterResume = await engine.getSessionDetail(session.id);
    expect(afterResume.session.control?.controllerClientId).toBe("client-a");
    expect(afterResume.session.control?.controlEpoch).toBe(1);
    expect(afterResume.session.control?.allowRemoteControl).toBe(false);
    expect(afterResume.events.filter((e) => e.event.type === "control.transferred")).toHaveLength(1);
    expect(
      afterResume.events.some(
        (e) =>
          e.event.type === "takeover.resolved" &&
          e.event.interruptId === interrupt1Id &&
          e.event.resolution === "resumed"
      )
    ).toBe(true);

    // 3. 设备 A 再次触发登录接管，设备 B 取消接管（aborted）同样必须成功
    await engine.sendMessage({
      sessionId: session.id,
      content: "[takeover:login] 远程接管关闭下的登录墙取消",
      clientId: "client-a",
      deviceLabel: "设备 A"
    });
    await waitForStatus(engine, session.id, "awaiting_takeover");

    const detail2 = await engine.getSessionDetail(session.id);
    const req2 = [...detail2.events].reverse().find((e) => e.event.type === "takeover.requested");
    expect(req2?.event.type).toBe("takeover.requested");
    const interrupt2Id = req2?.event.type === "takeover.requested" ? req2.event.interruptId : "";

    const abortedRes = await engine.resumeTakeover({
      sessionId: session.id,
      interruptId: interrupt2Id,
      resolution: "aborted",
      clientId: "client-b",
      deviceLabel: "设备 B"
    });
    expect(abortedRes.resumed).toBe(true);
    await waitForStatus(engine, session.id, "idle");

    const afterAbort = await engine.getSessionDetail(session.id);
    const resolvedAbort = [...afterAbort.events]
      .reverse()
      .find((e) => e.event.type === "takeover.resolved");
    expect(
      resolvedAbort?.event.type === "takeover.resolved" ? resolvedAbort.event.resolution : ""
    ).toBe("aborted");
    const toolDone = [...afterAbort.events]
      .reverse()
      .find((e) => e.event.type === "tool.completed" && e.event.toolName === "browser_request_takeover");
    expect(toolDone?.event.type === "tool.completed" ? toolDone.event.result : "").toContain(
      "takeover_aborted"
    );
    expect(afterAbort.session.control?.controllerClientId).toBe("client-a");
    expect(afterAbort.session.control?.controlEpoch).toBe(1);
    expect(afterAbort.session.control?.allowRemoteControl).toBe(false);

    // 4. 运行态仍严格禁止第二设备远程抢权
    await engine.sendMessage({
      sessionId: session.id,
      content: "[slow-tool:800] 确认运行中仍禁止远程抢权",
      clientId: "client-a",
      deviceLabel: "设备 A"
    });
    await waitForStatus(engine, session.id, "running");

    await expect(
      engine.takeoverSessionControl({
        sessionId: session.id,
        clientId: "client-b",
        deviceLabel: "设备 B"
      })
    ).rejects.toThrow(deniedMsg);
    await expect(
      engine.steerTurn(session.id, "运行态非法纠偏211", {
        clientId: "client-b",
        deviceLabel: "设备 B"
      })
    ).rejects.toThrow(deniedMsg);
    await expect(
      engine.abortRun(session.id, {
        clientId: "client-b",
        deviceLabel: "设备 B"
      })
    ).rejects.toThrow(deniedMsg);

    await waitForStatus(engine, session.id, "idle", 10_000);
  }, 20_000);

  it("allows original device to reclaim control from second device and enforces mutual exclusion across running and awaiting_approval (#212)", async () => {
    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({ driver });
    await enableMockProviderAndModel(engine);

    await engine.updateSettings({
      worktreePreferences: { defaultAllowRemoteControl: true }
    });

    const session = await engine.createSession({ title: "Reclaim Mutex Session 212" });

    // 1. 设备 A 发起运行中任务（epoch 1）
    await engine.sendMessage({
      sessionId: session.id,
      content: "[slow-tool:2000] 原设备收回控制权核心单测",
      clientId: "client-a",
      deviceLabel: "设备 A"
    });
    await waitForStatus(engine, session.id, "running");

    // 2. 设备 B 接管控制权（epoch 2）
    const takeoverB = await engine.takeoverSessionControl({
      sessionId: session.id,
      clientId: "client-b",
      deviceLabel: "设备 B"
    });
    expect(takeoverB.takenOver).toBe(true);
    expect(takeoverB.control.controllerClientId).toBe("client-b");
    expect(takeoverB.control.controlEpoch).toBe(2);

    // 3. 设备 A 收回控制权（epoch 3）
    const reclaimA = await engine.takeoverSessionControl({
      sessionId: session.id,
      clientId: "client-a",
      deviceLabel: "设备 A"
    });
    expect(reclaimA.takenOver).toBe(true);
    expect(reclaimA.control.controllerClientId).toBe("client-a");
    expect(reclaimA.control.controlEpoch).toBe(3);
    expect(reclaimA.previousController?.controllerClientId).toBe("client-b");

    // 重复收回幂等，epoch 不再递增
    const idempotentA = await engine.takeoverSessionControl({
      sessionId: session.id,
      clientId: "client-a",
      deviceLabel: "设备 A"
    });
    expect(idempotentA.takenOver).toBe(false);
    expect(idempotentA.control.controlEpoch).toBe(3);

    // 4. 失权设备 B 的纠偏、中止与发送均被拒绝且 epoch 保持 3
    const mutexMsg = "当前会话正由其他设备控制，请先接管此会话后再操作。";
    await expect(
      engine.steerTurn(session.id, "失权设备非法纠偏212", {
        clientId: "client-b",
        deviceLabel: "设备 B"
      })
    ).rejects.toThrow(mutexMsg);
    await expect(
      engine.abortRun(session.id, {
        clientId: "client-b",
        deviceLabel: "设备 B"
      })
    ).rejects.toThrow(mutexMsg);
    await expect(
      engine.sendMessage({
        sessionId: session.id,
        content: "失权设备运行中非法发送212",
        clientId: "client-b",
        deviceLabel: "设备 B"
      })
    ).rejects.toThrow("当前回合仍在运行，请等待完成或先停止后再发送新消息。");

    const afterReclaimDetail = await engine.getSessionDetail(session.id);
    expect(afterReclaimDetail.session.control?.controllerClientId).toBe("client-a");
    expect(afterReclaimDetail.session.control?.controlEpoch).toBe(3);
    const controlEvents = afterReclaimDetail.events.filter((e) => e.event.type === "control.transferred");
    expect(controlEvents).toHaveLength(3);
    expect(controlEvents[2]?.event).toMatchObject({
      type: "control.transferred",
      controllerClientId: "client-a",
      previousControllerClientId: "client-b",
      controlEpoch: 3
    });

    // 5. 设备 A 发送纠偏成功并完成回合，结果含 A 纠偏、不含 B 非法纠偏
    const steerA = await engine.steerTurn(session.id, "原设备收回后合法纠偏212", {
      clientId: "client-a"
    });
    expect(steerA.queued).toBe(true);
    await waitForStatus(engine, session.id, "idle", 10_000);

    const finishedDetail = await engine.getSessionDetail(session.id);
    const completedMsgs = finishedDetail.events
      .map((e) => e.event)
      .filter(
        (ev): ev is Extract<HarnessEvent, { type: "message.completed" }> =>
          ev.type === "message.completed"
      );
    expect(completedMsgs[completedMsgs.length - 1]?.content).toContain("原设备收回后合法纠偏212");
    expect(completedMsgs[completedMsgs.length - 1]?.content).not.toContain("失权设备非法纠偏212");

    // 6. awaiting_approval 下往返收回控制权：B 接管 -> A 收回 -> B 审批被拒 -> A 审批完成
    const approvalSess = await engine.createSession({
      title: "Reclaim Approval Mutex 212",
      permissionMode: "manual"
    });
    await engine.sendMessage({
      sessionId: approvalSess.id,
      content: "[write:/reclaim-212.txt] 原设备收回审批验证",
      clientId: "client-a",
      deviceLabel: "设备 A"
    });
    await waitForStatus(engine, approvalSess.id, "awaiting_approval");

    const approvalDetail = await engine.getSessionDetail(approvalSess.id);
    const approvalReq = approvalDetail.events.find((e) => e.event.type === "approval.requested");
    expect(approvalReq?.event.type).toBe("approval.requested");
    const interruptId =
      approvalReq?.event.type === "approval.requested" ? approvalReq.event.interruptId : "";

    const approvalTakeoverB = await engine.takeoverSessionControl({
      sessionId: approvalSess.id,
      clientId: "client-b",
      deviceLabel: "设备 B"
    });
    expect(approvalTakeoverB.control.controlEpoch).toBe(2);

    const approvalReclaimA = await engine.takeoverSessionControl({
      sessionId: approvalSess.id,
      clientId: "client-a",
      deviceLabel: "设备 A"
    });
    expect(approvalReclaimA.takenOver).toBe(true);
    expect(approvalReclaimA.control.controllerClientId).toBe("client-a");
    expect(approvalReclaimA.control.controlEpoch).toBe(3);

    await expect(
      engine.resumeApproval({
        sessionId: approvalSess.id,
        interruptId,
        decision: "reject",
        clientId: "client-b",
        deviceLabel: "设备 B"
      })
    ).rejects.toThrow(mutexMsg);

    const approveRes = await engine.resumeApproval({
      sessionId: approvalSess.id,
      interruptId,
      decision: "approve",
      clientId: "client-a",
      deviceLabel: "设备 A"
    });
    expect(approveRes.resumed).toBe(true);
    await waitForStatus(engine, approvalSess.id, "idle", 10_000);
    expect(driver.files.get("/reclaim-212.txt")).toContain("原设备收回审批验证");
  }, 25_000);
});
