// @vitest-environment happy-dom
import { act } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HarnessSettings, SessionSummary } from "@tracking-harness/protocol";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { registerUiWorkbenchHooks } from "./helpers/ui-test-helpers.js";

registerUiWorkbenchHooks();

describe("Side Chat 多轮追问历史传递与作用域重置 (#823)", () => {
  const realClient = useHarnessStore.getState().client;

  const makeSettings = (): HarnessSettings => ({
    activeModelId: "p-sc::mock-echo",
    providers: [
      {
        id: "p-sc",
        name: "Mock Provider",
        type: "mock",
        enabled: true,
        baseUrl: ""
      }
    ],
    models: [
      {
        id: "p-sc::mock-echo",
        providerId: "p-sc",
        provider: "mock",
        model: "mock-echo",
        label: "Mock Echo",
        enabled: true,
        reasoningEffort: "high",
        contextWindowTokens: 128_000,
        maxOutputTokens: 16_384,
        temperature: 0.2,
        fallbackModels: []
      }
    ],
    systemInstructions: "",
    permissionMode: "auto",
    autocompactThresholdRatio: 0.85,
    autocompactBufferRatio: 0.12,
    mcpServers: [],
    plugins: [],
    disabledSkillIds: [],
    disabledMemoryPaths: [],
    activeGatewayId: "local-daemon",
    gateways: []
  });

  const makeSession = (id: string, title: string): SessionSummary => ({
    id,
    title,
    status: "idle",
    permissionMode: "auto",
    workspaceRoot: "/workspace",
    modelId: "p-sc::mock-echo",
    lastSeq: 0,
    createdAt: "2026-12-30T10:00:00.000Z",
    updatedAt: "2026-12-30T10:00:00.000Z"
  });

  afterEach(() => {
    useHarnessStore.setState({ client: realClient });
  });

  it("追问自动携带已有侧边问答历史，跳过失败回合，并在清空抽屉或切换会话后重置作用域", async () => {
    const sessA = makeSession("sess-sc-a", "Session A");
    const sessB = makeSession("sess-sc-b", "Session B");
    const sideCalls: Array<{
      sessionId: string;
      sideChatId: string;
      prompt: string;
      history?: Array<{ role: "user" | "assistant"; content: string }>;
    }> = [];
    let failNextSideChat = false;

    const fakeClient = {
      call: vi.fn(async (method: string, params?: unknown) => {
        if (method === "session.get") {
          const id = (params as { sessionId: string }).sessionId;
          const target = id === sessB.id ? sessB : sessA;
          return {
            session: target,
            events: [],
            todos: [],
            diffs: [],
            artifacts: [],
            context: null
          };
        }
        if (method === "session.sideChat") {
          const p = params as {
            sessionId: string;
            sideChatId: string;
            prompt: string;
            history?: Array<{ role: "user" | "assistant"; content: string }>;
          };
          sideCalls.push(p);
          if (failNextSideChat) {
            failNextSideChat = false;
            throw new Error("simulated network failure");
          }
          if (p.prompt.includes("第一问")) {
            return { sideChatId: p.sideChatId, answer: "代号是 Orion-7。" };
          }
          return { sideChatId: p.sideChatId, answer: `收到：${p.prompt}` };
        }
        return {};
      }),
      subscribe: vi.fn(() => () => {}),
      uploadFile: vi.fn(),
      setBaseUrl: vi.fn(),
      getBaseUrl: () => "http://127.0.0.1:14310"
    };

    useHarnessStore.setState({
      client: fakeClient as never,
      init: vi.fn(async () => {}),
      connected: true,
      sessions: [sessA, sessB],
      activeSessionId: sessA.id,
      activeSessionStatus: "idle",
      settings: makeSettings(),
      sideChatOpen: true,
      sideChatMessages: [],
      sideChatLoading: false
    });

    // 1. 第一问：历史为空
    await act(async () => {
      await useHarnessStore.getState().sendSideChat("第一问：给一个名称");
    });
    expect(sideCalls).toHaveLength(1);
    expect(sideCalls[0]!.history).toBeUndefined();

    // 2. 追问：必须带上第一轮侧边问题和回答
    await act(async () => {
      await useHarnessStore.getState().sendSideChat("重复你上一条回答中的名称");
    });
    expect(sideCalls).toHaveLength(2);
    expect(sideCalls[1]!.history).toEqual([
      { role: "user", content: "第一问：给一个名称" },
      { role: "assistant", content: "代号是 Orion-7。" }
    ]);

    // 3. 失败回合标记 failed 后，下一轮追问不会把错误占位注入 history
    failNextSideChat = true;
    await act(async () => {
      await useHarnessStore.getState().sendSideChat("会失败的问题");
    });
    await act(async () => {
      await useHarnessStore.getState().sendSideChat("失败后的新追问");
    });
    expect(sideCalls).toHaveLength(4);
    expect(sideCalls[3]!.history).toEqual([
      { role: "user", content: "第一问：给一个名称" },
      { role: "assistant", content: "代号是 Orion-7。" },
      { role: "user", content: "重复你上一条回答中的名称" },
      { role: "assistant", content: "收到：重复你上一条回答中的名称" }
    ]);

    // 4. 清空抽屉后重置作用域
    act(() => {
      useHarnessStore.getState().clearSideChat();
    });
    await act(async () => {
      await useHarnessStore.getState().sendSideChat("清空后的新问题");
    });
    expect(sideCalls).toHaveLength(5);
    expect(sideCalls[4]!.history).toBeUndefined();

    // 5. 切换会话后重置作用域
    await act(async () => {
      await useHarnessStore.getState().selectSession(sessB.id, true);
    });
    await act(async () => {
      await useHarnessStore.getState().sendSideChat("会话 B 的侧边问题");
    });
    expect(sideCalls).toHaveLength(6);
    expect(sideCalls[5]!.sessionId).toBe(sessB.id);
    expect(sideCalls[5]!.history).toBeUndefined();
  });
});
