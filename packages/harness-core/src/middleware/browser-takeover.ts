import { tool } from "@langchain/core/tools";
import { interrupt, isGraphBubbleUp, isGraphInterrupt } from "@langchain/langgraph";
import { createMiddleware } from "langchain";
import { z } from "zod";
import {
  assertSafeBrowserNavigationUrl,
  type BrowserActionResult,
  type IBrowserDriver
} from "@tracking-harness/protocol";

/** 浏览器或桌面遇到验证码、登录或人工操作时，交给用户接管的信息。 */
export interface TakeoverInterruptPayload {
  kind: "takeover";
  reason: "captcha" | "login" | "mfa" | "manual";
  target?: "browser" | "desktop";
  url: string;
  leaseId?: string;
  channel?: "vnc" | "cdp_screencast";
  vncUrl?: string;
  expiresAt?: string;
  message: string;
  screenshotBase64?: string;
}

export interface BrowserTakeoverMiddlewareOptions {
  /**
   * 自定义接管处理器（用于 Super-agent Bot Worker 非阻塞挂起并推送人工接管卡片）；
   * 未提供时默认使用 LangGraph interrupt() 暂停直连会话等待接管。
   */
  onRequestTakeover?: (payload: TakeoverInterruptPayload) => Promise<unknown>;
}

function isTakeoverAborted(resolution: unknown): boolean {
  return (
    typeof resolution === "object" &&
    resolution !== null &&
    (resolution as { resolution?: unknown }).resolution === "aborted"
  );
}

const activeHumanWaitCounts = new WeakMap<IBrowserDriver, number>();

async function settleLingeringTakeoverBeforeAction(
  driver: IBrowserDriver | undefined,
  options?: BrowserTakeoverMiddlewareOptions
): Promise<void> {
  // Bot Worker 路径走 onRequestTakeover 同步等待并在 performTakeover 内自带收尾，无需在工具入口提前关闭；
  // 正在等待人工接管的驱动也不得被并行工具调用误关。
  if (!driver || options?.onRequestTakeover) return;
  if ((activeHumanWaitCounts.get(driver) ?? 0) > 0) return;
  if (driver.isTakeoverActive?.()) {
    await driver.endTakeover?.("resumed").catch(() => {});
  }
}

async function performTakeover(
  driver: IBrowserDriver | undefined,
  params: {
    reason: "captcha" | "login" | "mfa" | "manual";
    target?: "browser" | "desktop";
    url: string;
    message: string;
    screenshotBase64?: string;
  },
  options?: BrowserTakeoverMiddlewareOptions
): Promise<unknown> {
  let screenshotBase64 = params.screenshotBase64;
  let vncUrl = driver?.getVncEndpoint();
  let leaseId = driver?.getTakeoverInfo?.()?.leaseId;
  let channel = driver?.getTakeoverInfo?.()?.channel;
  let expiresAt: string | undefined;

  const alreadyInTakeover = driver?.isTakeoverActive?.() === true;

  if (driver?.beginTakeover && !alreadyInTakeover) {
    // 绝不静默吞掉 beginTakeover 错误：开启远程接管失败时必须向上反馈，严禁发出不可用的接管卡片
    const opened = await driver.beginTakeover(params.reason, params.url);
    if (opened) {
      if (opened.leaseId) leaseId = opened.leaseId;
      if (opened.vncUrl) vncUrl = opened.vncUrl;
      if (opened.channel) channel = opened.channel;
      if (opened.expiresAt) expiresAt = opened.expiresAt;
      if (!screenshotBase64 && opened.screenshotBase64) {
        screenshotBase64 = opened.screenshotBase64;
      }
    }
  } else if (!screenshotBase64 && driver && !alreadyInTakeover) {
    const shot = await driver.screenshot().catch(() => undefined);
    screenshotBase64 = shot?.base64;
  }

  if (options?.onRequestTakeover && driver?.beginTakeover && !leaseId) {
    await driver.endTakeover?.("aborted").catch(() => {});
    throw new Error("未能获取有效的浏览器接管租约（leaseId），无法发起人工接管。");
  }

  const payload: TakeoverInterruptPayload = {
    kind: "takeover",
    reason: params.reason,
    ...(params.target ? { target: params.target } : {}),
    url: params.url,
    ...(leaseId ? { leaseId } : {}),
    ...(channel ? { channel } : {}),
    vncUrl,
    ...(expiresAt ? { expiresAt } : {}),
    message: params.message,
    screenshotBase64
  };

  let resolution: unknown;
  if (driver && options?.onRequestTakeover) {
    activeHumanWaitCounts.set(driver, (activeHumanWaitCounts.get(driver) ?? 0) + 1);
  }
  try {
    resolution = options?.onRequestTakeover
      ? await options.onRequestTakeover(payload)
      : interrupt(payload);
  } catch (err) {
    // LangGraph interrupt() 首次执行一定会抛出 GraphInterrupt 暂停图执行；
    // 此时严禁调用 endTakeover 关闭 VNC，必须原样上抛以保持接管画面与租约存活！
    if (isGraphInterrupt(err) || isGraphBubbleUp(err)) {
      throw err;
    }
    await driver?.endTakeover?.("aborted").catch(() => {});
    throw err;
  } finally {
    if (driver && options?.onRequestTakeover) {
      const next = Math.max(0, (activeHumanWaitCounts.get(driver) ?? 1) - 1);
      if (next === 0) activeHumanWaitCounts.delete(driver);
      else activeHumanWaitCounts.set(driver, next);
    }
  }

  const aborted = isTakeoverAborted(resolution);
  await driver?.endTakeover?.(aborted ? "aborted" : "resumed").catch(() => {});
  return resolution;
}

async function handlePossibleBlocker(
  driver: IBrowserDriver,
  res: BrowserActionResult,
  options?: BrowserTakeoverMiddlewareOptions
): Promise<BrowserActionResult> {
  if (res.blocker?.blocked) {
    const resolution = await performTakeover(
      driver,
      {
        reason: res.blocker.reason ?? "captcha",
        target: "browser",
        url: res.blocker.url,
        message:
          res.blocker.message ??
          "浏览器自动化遇到人机验证或登录拦截，需要人工接管处理。",
        screenshotBase64: res.screenshotBase64
      },
      options
    );
    if (isTakeoverAborted(resolution)) {
      return {
        ...res,
        textSummary: `Human takeover aborted by user (${JSON.stringify(resolution)}). Stop retrying the blocked action on ${res.url} unless the user instructs otherwise.`
      };
    }
    return {
      ...res,
      textSummary: `Human takeover completed (${JSON.stringify(resolution)}). You may continue interacting with ${res.url}.`
    };
  }
  return res;
}

/**
 * 注册委托给 IBrowserDriver 的浏览器自动化与多模态视觉阅读工具，并在遇到 CAPTCHA / 扫码登录 / MFA 时
 * 支持直连会话 interrupt 暂停或 Bot Worker 非阻塞接管卡片回调，实现原地无缝人工接管。
 * @author ding.shichen
 */
export function createBrowserTakeoverMiddleware(
  browserDriver?: IBrowserDriver,
  options?: BrowserTakeoverMiddlewareOptions
) {
  // 同一 Agent 实例内的浏览器工具调用串行化执行，防止模型同一回合并行调用 navigate + screenshot 互相竞态或误关进行中的人工接管
  let actionQueue: Promise<void> = Promise.resolve();
  const runSerialized = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = actionQueue.then(fn, fn);
    actionQueue = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  };

  const browserNavigate = tool(
    async ({ url }) =>
      runSerialized(async () => {
        if (!browserDriver) {
          return "Browser driver is not enabled in this runtime.";
        }
        const safeUrl = assertSafeBrowserNavigationUrl(url);
        await settleLingeringTakeoverBeforeAction(browserDriver, options);
        const navRes = await browserDriver.navigate(safeUrl);
        if (navRes.url) {
          assertSafeBrowserNavigationUrl(navRes.url);
        }
        const res = await handlePossibleBlocker(browserDriver, navRes, options);
        return JSON.stringify({ url: res.url, title: res.title, summary: res.textSummary });
      }),
    {
      name: "browser_navigate",
      description: "Navigate the controlled browser to a URL and check page contents.",
      schema: z.object({ url: z.string() })
    }
  );

  const browserClick = tool(
    async ({ selector }) =>
      runSerialized(async () => {
        if (!browserDriver) return "Browser driver is not enabled in this runtime.";
        await settleLingeringTakeoverBeforeAction(browserDriver, options);
        const res = await handlePossibleBlocker(
          browserDriver,
          await browserDriver.click(selector),
          options
        );
        return JSON.stringify({ url: res.url, summary: res.textSummary });
      }),
    {
      name: "browser_click",
      description: "Click a CSS selector in the controlled browser.",
      schema: z.object({ selector: z.string() })
    }
  );

  const browserType = tool(
    async ({ selector, text }) =>
      runSerialized(async () => {
        if (!browserDriver) return "Browser driver is not enabled in this runtime.";
        await settleLingeringTakeoverBeforeAction(browserDriver, options);
        const res = await handlePossibleBlocker(
          browserDriver,
          await browserDriver.type(selector, text),
          options
        );
        return JSON.stringify({ url: res.url, summary: res.textSummary });
      }),
    {
      name: "browser_type",
      description: "Type text into an input selector in the controlled browser.",
      schema: z.object({ selector: z.string(), text: z.string() })
    }
  );

  const browserScroll = tool(
    async ({ deltaY, deltaX }) =>
      runSerialized(async () => {
        if (!browserDriver) return "Browser driver is not enabled in this runtime.";
        if (!browserDriver.scroll) {
          return "Scroll is not supported by the current browser driver.";
        }
        const res = await browserDriver.scroll(deltaY, deltaX ?? 0);
        return JSON.stringify({ url: res.url, summary: res.textSummary });
      }),
    {
      name: "browser_scroll",
      description: "Scroll the current browser page vertically or horizontally to inspect more visual content.",
      schema: z.object({
        deltaY: z.number().describe("Vertical scroll pixels (positive scrolls down, negative scrolls up)."),
        deltaX: z.number().optional().describe("Optional horizontal scroll pixels.")
      })
    }
  );

  const browserPressKey = tool(
    async ({ key }) =>
      runSerialized(async () => {
        if (!browserDriver) return "Browser driver is not enabled in this runtime.";
        if (!browserDriver.pressKey) {
          return "Keyboard key press is not supported by the current browser driver.";
        }
        await settleLingeringTakeoverBeforeAction(browserDriver, options);
        const res = await handlePossibleBlocker(
          browserDriver,
          await browserDriver.pressKey(key),
          options
        );
        return JSON.stringify({ url: res.url, summary: res.textSummary });
      }),
    {
      name: "browser_press_key",
      description: "Press a keyboard key in the controlled browser (e.g. Enter, Escape, Tab, ArrowDown).",
      schema: z.object({ key: z.string().min(1) })
    }
  );

  const browserWait = tool(
    async ({ ms }) =>
      runSerialized(async () => {
        if (!browserDriver) return "Browser driver is not enabled in this runtime.";
        if (!browserDriver.waitFor) {
          const clamped = Math.max(100, Math.min(10_000, Math.trunc(ms)));
          await new Promise((r) => setTimeout(r, clamped));
          return JSON.stringify({ waitedMs: clamped });
        }
        const res = await browserDriver.waitFor(ms);
        return JSON.stringify({ url: res.url, summary: res.textSummary });
      }),
    {
      name: "browser_wait",
      description: "Wait briefly (100ms - 10000ms) for dynamic page rendering or asynchronous data loads.",
      schema: z.object({
        ms: z.number().int().min(100).max(10000).default(1500)
      })
    }
  );

  const browserSnapshot = tool(
    async () =>
      runSerialized(async () => {
        if (!browserDriver) return "Browser driver is not enabled in this runtime.";
        await settleLingeringTakeoverBeforeAction(browserDriver, options);
        let snap = await browserDriver.snapshot();
        if (snap.blocker.blocked) {
          const shot = await browserDriver.screenshot().catch(() => undefined);
          const blockerRes = await handlePossibleBlocker(
            browserDriver,
            {
              url: snap.url,
              screenshotBase64: shot?.base64,
              blocker: snap.blocker
            },
            options
          );
          if (blockerRes.textSummary?.includes("Human takeover aborted")) {
            return JSON.stringify({
              url: snap.url,
              title: snap.title,
              summary: blockerRes.textSummary,
              content: snap.content.slice(0, 8000)
            });
          }
          // 人工接管完成后重新采集页面快照，避免返回登录前的旧页面文本
          snap = await browserDriver.snapshot().catch(() => snap);
        }
        return JSON.stringify({
          url: snap.url,
          title: snap.title,
          content: snap.content.slice(0, 8000)
        });
      }),
    {
      name: "browser_snapshot",
      description: "Capture current browser URL, title, and readable page text.",
      schema: z.object({})
    }
  );

  const browserScreenshot = tool(
    async ({ fullPage }) =>
      runSerialized(async () => {
        if (!browserDriver) return "Browser driver is not enabled in this runtime.";
        await settleLingeringTakeoverBeforeAction(browserDriver, options);
        const shot = await browserDriver.screenshot({
          fullPage: fullPage === true,
          format: "jpeg",
          quality: 80
        });
        const mimeType = shot.mimeType ?? "image/jpeg";
        const blocker = await browserDriver.detectBlocker().catch(() => ({
          blocked: false as const,
          url: shot.url
        }));
        return [
          {
            type: "text",
            text: JSON.stringify({
              url: shot.url,
              ...(shot.title ? { title: shot.title } : {}),
              fullPage: fullPage === true,
              ...(blocker.blocked ? { blocker } : {})
            })
          },
          {
            type: "image_url",
            image_url: {
              url: `data:${mimeType};base64,${shot.base64}`
            }
          }
        ];
      }),
    {
      name: "browser_screenshot",
      description:
        "Capture a visual screenshot of the current browser page and return it as an image so you can visually inspect UI layout, charts, dialogs, buttons, or QR codes.",
      schema: z.object({
        fullPage: z
          .boolean()
          .optional()
          .describe("Capture the entire scrollable page when true; defaults to current viewport.")
      })
    }
  );

  const browserRequestTakeover = tool(
    async ({ reason, target, url, message }) =>
      runSerialized(async () => {
        const resolution = await performTakeover(
          browserDriver,
          {
            reason,
            ...(target ? { target } : {}),
            url,
            message
          },
          options
        );
        return JSON.stringify({
          status: isTakeoverAborted(resolution) ? "takeover_aborted" : "takeover_completed",
          resolution
        });
      }),
    {
      name: "browser_request_takeover",
      description:
        "Pause agent execution and open remote browser Human Takeover (noVNC) in-place when encountering QR login, CAPTCHA, MFA, or interactive login barriers.",
      schema: z.object({
        reason: z.enum(["captcha", "login", "mfa", "manual"]).default("captcha"),
        target: z.enum(["browser", "desktop"]).optional(),
        url: z.string(),
        message: z.string()
      })
    }
  );

  return createMiddleware({
    name: "BrowserTakeoverMiddleware",
    tools: [
      browserNavigate,
      browserClick,
      browserType,
      browserScroll,
      browserPressKey,
      browserWait,
      browserSnapshot,
      browserScreenshot,
      browserRequestTakeover
    ]
  });
}
