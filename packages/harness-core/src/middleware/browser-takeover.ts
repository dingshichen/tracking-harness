import { tool } from "@langchain/core/tools";
import { interrupt } from "@langchain/langgraph";
import { createMiddleware } from "langchain";
import { z } from "zod";
import type { BrowserActionResult, IBrowserDriver } from "@tracking-harness/protocol";

/** 浏览器或桌面遇到验证码、登录或人工操作时，交给用户接管的信息。 */
export interface TakeoverInterruptPayload {
  kind: "takeover";
  reason: "captcha" | "login" | "mfa" | "manual";
  target?: "browser" | "desktop";
  url: string;
  vncUrl?: string;
  message: string;
  screenshotBase64?: string;
}

function isTakeoverAborted(resolution: unknown): boolean {
  return (
    typeof resolution === "object" &&
    resolution !== null &&
    (resolution as { resolution?: unknown }).resolution === "aborted"
  );
}

function handlePossibleBlocker(
  driver: IBrowserDriver,
  res: BrowserActionResult
): BrowserActionResult {
  if (res.blocker?.blocked) {
    const payload: TakeoverInterruptPayload = {
      kind: "takeover",
      reason: res.blocker.reason ?? "captcha",
      target: "browser",
      url: res.blocker.url,
      vncUrl: driver.getVncEndpoint(),
      message:
        res.blocker.message ??
        "浏览器自动化遇到人机验证或登录拦截，需要人工接管处理。",
      screenshotBase64: res.screenshotBase64
    };
    const resolution = interrupt(payload);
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
 * 注册委托给 IBrowserDriver 的浏览器自动化工具，并在需要时透明地
 * 通过 interrupt() 暂停 LangGraph 运行，以便在 CAPTCHA/登录场景下由人工接管。
 */
export function createBrowserTakeoverMiddleware(browserDriver?: IBrowserDriver) {
  const browserNavigate = tool(
    async ({ url }) => {
      if (!browserDriver) {
        return "Browser driver is not enabled in this runtime.";
      }
      const res = handlePossibleBlocker(browserDriver, await browserDriver.navigate(url));
      return JSON.stringify({ url: res.url, title: res.title, summary: res.textSummary });
    },
    {
      name: "browser_navigate",
      description: "Navigate the controlled browser to a URL and check page contents.",
      schema: z.object({ url: z.string() })
    }
  );

  const browserClick = tool(
    async ({ selector }) => {
      if (!browserDriver) return "Browser driver is not enabled in this runtime.";
      const res = handlePossibleBlocker(browserDriver, await browserDriver.click(selector));
      return JSON.stringify({ url: res.url, summary: res.textSummary });
    },
    {
      name: "browser_click",
      description: "Click a CSS selector in the controlled browser.",
      schema: z.object({ selector: z.string() })
    }
  );

  const browserType = tool(
    async ({ selector, text }) => {
      if (!browserDriver) return "Browser driver is not enabled in this runtime.";
      const res = handlePossibleBlocker(browserDriver, await browserDriver.type(selector, text));
      return JSON.stringify({ url: res.url, summary: res.textSummary });
    },
    {
      name: "browser_type",
      description: "Type text into an input selector in the controlled browser.",
      schema: z.object({ selector: z.string(), text: z.string() })
    }
  );

  const browserSnapshot = tool(
    async () => {
      if (!browserDriver) return "Browser driver is not enabled in this runtime.";
      const snap = await browserDriver.snapshot();
      if (snap.blocker.blocked) {
        const shot = await browserDriver.screenshot().catch(() => undefined);
        handlePossibleBlocker(browserDriver, {
          url: snap.url,
          screenshotBase64: shot?.base64,
          blocker: snap.blocker
        });
      }
      return JSON.stringify({
        url: snap.url,
        title: snap.title,
        content: snap.content.slice(0, 8000)
      });
    },
    {
      name: "browser_snapshot",
      description: "Capture current browser URL, title, and readable page text.",
      schema: z.object({})
    }
  );

  const browserRequestTakeover = tool(
    async ({ reason, target, url, message }) => {
      let screenshotBase64: string | undefined;
      if (browserDriver) {
        const shot = await browserDriver.screenshot().catch(() => undefined);
        screenshotBase64 = shot?.base64;
      }
      const payload: TakeoverInterruptPayload = {
        kind: "takeover",
        reason,
        ...(target ? { target } : {}),
        url,
        vncUrl: browserDriver?.getVncEndpoint(),
        message,
        screenshotBase64
      };
      const resolution = interrupt(payload);
      return JSON.stringify({
        status: isTakeoverAborted(resolution) ? "takeover_aborted" : "takeover_completed",
        resolution
      });
    },
    {
      name: "browser_request_takeover",
      description:
        "Pause agent execution and open remote browser or sandbox desktop Human Takeover (noVNC) when encountering CAPTCHA, MFA, or login barriers.",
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
      browserSnapshot,
      browserRequestTakeover
    ]
  });
}
