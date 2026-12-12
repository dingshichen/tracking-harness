import { Annotation, Command, MemorySaver, StateGraph } from "@langchain/langgraph";
import { describe, expect, it, vi } from "vitest";
import type { IBrowserDriver } from "@tracking-harness/protocol";
import { createBrowserTakeoverMiddleware } from "../middleware/browser-takeover.js";

function createMockDriver(options?: {
  failBeginTakeover?: boolean;
  blockedOnFirstNavigate?: boolean;
}): {
  driver: IBrowserDriver;
  beginCalls: Array<{ reason: string; url?: string }>;
  endCalls: Array<"resumed" | "aborted">;
  isTakeoverOpen: () => boolean;
} {
  let takeoverActive = false;
  let navCount = 0;
  const beginCalls: Array<{ reason: string; url?: string }> = [];
  const endCalls: Array<"resumed" | "aborted"> = [];

  const driver: IBrowserDriver = {
    isGuiCapable: true,
    getVncEndpoint: () => "ws://control-plane/vnc/lease/lease_direct_1",
    getTakeoverInfo: () => ({
      channel: "vnc",
      leaseId: "lease_direct_1",
      vncUrl: "ws://control-plane/vnc/lease/lease_direct_1"
    }),
    isTakeoverActive: () => takeoverActive,
    navigate: async (url) => {
      navCount += 1;
      const blocked = Boolean(options?.blockedOnFirstNavigate && navCount === 1);
      return {
        url,
        title: blocked ? "请扫码登录" : "数据看板",
        textSummary: blocked ? "扫码登录" : "看板已加载",
        blocker: blocked
          ? { blocked: true, reason: "login", url, message: "需要扫码登录" }
          : undefined
      };
    },
    click: async () => ({ url: "https://example.com", textSummary: "ok" }),
    type: async () => ({ url: "https://example.com", textSummary: "ok" }),
    screenshot: async () => ({
      base64: "ZmFrZQ==",
      url: "https://example.com",
      mimeType: "image/jpeg"
    }),
    snapshot: async () => ({
      url: "https://example.com",
      title: "Example",
      content: "body",
      blocker: { blocked: false, url: "https://example.com" }
    }),
    detectBlocker: async () => ({ blocked: false, url: "https://example.com" }),
    beginTakeover: async (reason, url) => {
      beginCalls.push({ reason, url });
      if (options?.failBeginTakeover) {
        throw new Error("槽位 VNC 启动失败");
      }
      takeoverActive = true;
      return {
        leaseId: "lease_direct_1",
        vncUrl: "ws://control-plane/vnc/lease/lease_direct_1",
        channel: "vnc",
        screenshotBase64: "ZmFrZQ==",
        expiresAt: "2026-12-12T12:00:00.000Z"
      };
    },
    endTakeover: async (resolution) => {
      if (!takeoverActive) return;
      takeoverActive = false;
      endCalls.push(resolution);
    },
    close: async () => {}
  };

  return { driver, beginCalls, endCalls, isTakeoverOpen: () => takeoverActive };
}

describe("Browser takeover middleware LangGraph interrupt & failure handling (P0-2 & P1-10)", () => {
  it("keeps VNC takeover open across GraphInterrupt pause and closes once without re-opening on resume", async () => {
    const mock = createMockDriver();
    const mw = createBrowserTakeoverMiddleware(mock.driver);
    const reqTool = (mw.tools ?? []).find((t) => t.name === "browser_request_takeover") as unknown as {
      invoke: (input: Record<string, unknown>) => Promise<unknown>;
    };

    const State = Annotation.Root({
      result: Annotation<string>({ reducer: (_a, b) => b, default: () => "" })
    });

    const graph = new StateGraph(State)
      .addNode("takeover_node", async () => {
        const out = await reqTool.invoke({
          reason: "login",
          url: "https://example.com/login",
          message: "请扫码登录"
        });
        return { result: typeof out === "string" ? out : JSON.stringify(out) };
      })
      .addEdge("__start__", "takeover_node")
      .addEdge("takeover_node", "__end__")
      .compile({ checkpointer: new MemorySaver() });

    const cfg = { configurable: { thread_id: "direct_takeover_1" } };

    // 1. 首次执行触发 LangGraph interrupt 暂停：VNC 必须保持开启，严禁在 catch 中误调 endTakeover("aborted")！
    const paused = (await graph.invoke({}, cfg)) as {
      __interrupt__?: Array<{ value: Record<string, unknown> }>;
    };
    expect(paused.__interrupt__?.length).toBe(1);
    expect(paused.__interrupt__![0]!.value.kind).toBe("takeover");
    expect(paused.__interrupt__![0]!.value.leaseId).toBe("lease_direct_1");
    expect(mock.beginCalls).toHaveLength(1);
    expect(mock.endCalls).toHaveLength(0);
    expect(mock.isTakeoverOpen()).toBe(true);

    // 2. 用户接管完成点击恢复：不应重复拉起 beginTakeover，且只调用一次 endTakeover("resumed")
    const resumed = (await graph.invoke(
      new Command({ resume: { resolution: "resumed" } }),
      cfg
    )) as { result: string };
    expect(mock.beginCalls).toHaveLength(1);
    expect(mock.endCalls).toEqual(["resumed"]);
    expect(mock.isTakeoverOpen()).toBe(false);
    expect(JSON.parse(resumed.result)).toMatchObject({ status: "takeover_completed" });
  });

  it("closes lingering takeover when resumed browser_navigate succeeds after human login", async () => {
    const mock = createMockDriver({ blockedOnFirstNavigate: true });
    const mw = createBrowserTakeoverMiddleware(mock.driver);
    const navTool = (mw.tools ?? []).find((t) => t.name === "browser_navigate") as unknown as {
      invoke: (input: Record<string, unknown>) => Promise<unknown>;
    };

    const State = Annotation.Root({
      result: Annotation<string>({ reducer: (_a, b) => b, default: () => "" })
    });

    const graph = new StateGraph(State)
      .addNode("nav_node", async () => {
        const out = await navTool.invoke({ url: "https://example.com/dashboard" });
        return { result: typeof out === "string" ? out : JSON.stringify(out) };
      })
      .addEdge("__start__", "nav_node")
      .addEdge("nav_node", "__end__")
      .compile({ checkpointer: new MemorySaver() });

    const cfg = { configurable: { thread_id: "direct_nav_takeover_1" } };

    const paused = (await graph.invoke({}, cfg)) as {
      __interrupt__?: Array<{ value: Record<string, unknown> }>;
    };
    expect(paused.__interrupt__?.length).toBe(1);
    expect(mock.beginCalls).toHaveLength(1);
    expect(mock.endCalls).toHaveLength(0);
    expect(mock.isTakeoverOpen()).toBe(true);

    // 用户完成登录后恢复：重跑 navigate 已不再 blocked，入口应自动关闭 VNC 并返回最新页面
    const resumed = (await graph.invoke(
      new Command({ resume: { resolution: "resumed" } }),
      cfg
    )) as { result: string };
    expect(mock.endCalls).toEqual(["resumed"]);
    expect(mock.isTakeoverOpen()).toBe(false);
    expect(JSON.parse(resumed.result)).toMatchObject({ title: "数据看板" });
  });

  it("does not emit fake takeover callback when beginTakeover fails (P1-10)", async () => {
    const mock = createMockDriver({ failBeginTakeover: true });
    const onRequestTakeover = vi.fn(async () => ({ resolution: "resumed" }));
    const mw = createBrowserTakeoverMiddleware(mock.driver, { onRequestTakeover });
    const reqTool = (mw.tools ?? []).find((t) => t.name === "browser_request_takeover") as unknown as {
      invoke: (input: Record<string, unknown>) => Promise<unknown>;
    };

    await expect(
      reqTool.invoke({
        reason: "login",
        url: "https://example.com/login",
        message: "请扫码"
      })
    ).rejects.toThrow(/VNC 启动失败/);
    expect(onRequestTakeover).not.toHaveBeenCalled();
  });

  it("serializes parallel browser_navigate + browser_screenshot calls so Bot takeover is never prematurely closed (P1-12)", async () => {
    const mock = createMockDriver({ blockedOnFirstNavigate: true });
    let releaseHuman!: (v: { resolution: "resumed" }) => void;
    const waitingPromise = new Promise<{ resolution: "resumed" }>((r) => {
      releaseHuman = r;
    });
    let takeoverStarted!: () => void;
    const startedPromise = new Promise<void>((r) => {
      takeoverStarted = r;
    });
    const onRequestTakeover = vi.fn(async () => {
      takeoverStarted();
      return waitingPromise;
    });

    const mw = createBrowserTakeoverMiddleware(mock.driver, { onRequestTakeover });
    const navTool = (mw.tools ?? []).find((t) => t.name === "browser_navigate") as unknown as {
      invoke: (input: Record<string, unknown>) => Promise<unknown>;
    };
    const shotTool = (mw.tools ?? []).find((t) => t.name === "browser_screenshot") as unknown as {
      invoke: (input: Record<string, unknown>) => Promise<unknown>;
    };

    const navPromise = navTool.invoke({ url: "https://example.com/qr" });
    await startedPromise;
    // 在人工接管等待期间并发调用 browser_screenshot，绝不能提前关闭接管 VNC
    const shotPromise = shotTool.invoke({ fullPage: false });
    await new Promise((r) => setTimeout(r, 30));
    expect(mock.isTakeoverOpen()).toBe(true);
    expect(mock.endCalls).toHaveLength(0);

    releaseHuman({ resolution: "resumed" });
    await Promise.all([navPromise, shotPromise]);
    expect(mock.endCalls).toEqual(["resumed"]);
  });

  it("re-captures fresh snapshot content after human completes takeover in browser_snapshot (P2-2)", async () => {
    let snapCall = 0;
    const mock = createMockDriver();
    mock.driver.snapshot = async () => {
      snapCall += 1;
      if (snapCall === 1) {
        return {
          url: "https://example.com/login",
          title: "登录页",
          content: "请扫码登录",
          blocker: { blocked: true, reason: "login", url: "https://example.com/login" }
        };
      }
      return {
        url: "https://example.com/dashboard",
        title: "营收看板",
        content: "本月总营收 1280 万",
        blocker: { blocked: false, url: "https://example.com/dashboard" }
      };
    };

    const mw = createBrowserTakeoverMiddleware(mock.driver, {
      onRequestTakeover: async () => ({ resolution: "resumed" })
    });
    const snapTool = (mw.tools ?? []).find((t) => t.name === "browser_snapshot") as unknown as {
      invoke: (input: Record<string, unknown>) => Promise<unknown>;
    };

    const out = JSON.parse(String(await snapTool.invoke({}))) as { title: string; content: string };
    expect(out.title).toBe("营收看板");
    expect(out.content).toContain("1280 万");
  });
});
