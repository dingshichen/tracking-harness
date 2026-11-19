import { tool } from "@langchain/core/tools";
import { interrupt } from "@langchain/langgraph";
import { createMiddleware } from "langchain";
import { z } from "zod";
import type { BrowserActionResult, IBrowserDriver } from "@tracking-harness/protocol";

export interface TakeoverInterruptPayload {
  kind: "takeover";
  reason: "captcha" | "login" | "mfa" | "manual";
  url: string;
  vncUrl?: string;
  message: string;
  screenshotBase64?: string;
}

function handlePossibleBlocker(
  driver: IBrowserDriver,
  res: BrowserActionResult
): BrowserActionResult {
  if (res.blocker?.blocked) {
    const payload: TakeoverInterruptPayload = {
      kind: "takeover",
      reason: res.blocker.reason ?? "captcha",
      url: res.blocker.url,
      vncUrl: driver.getVncEndpoint(),
      message:
        res.blocker.message ??
        "Browser automation encountered a verification or login gate requiring human takeover.",
      screenshotBase64: res.screenshotBase64
    };
    const resolution = interrupt(payload);
    return {
      ...res,
      textSummary: `Human takeover completed (${JSON.stringify(resolution)}). You may continue interacting with ${res.url}.`
    };
  }
  return res;
}

/**
 * Registers browser automation tools delegating to IBrowserDriver and transparently
 * pausing the LangGraph run via interrupt() whenever CAPTCHA/login Human Takeover is needed.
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
    async ({ reason, url, message }) => {
      let screenshotBase64: string | undefined;
      if (browserDriver) {
        const shot = await browserDriver.screenshot().catch(() => undefined);
        screenshotBase64 = shot?.base64;
      }
      const payload: TakeoverInterruptPayload = {
        kind: "takeover",
        reason,
        url,
        vncUrl: browserDriver?.getVncEndpoint(),
        message,
        screenshotBase64
      };
      const resolution = interrupt(payload);
      return JSON.stringify({
        status: "takeover_completed",
        resolution
      });
    },
    {
      name: "browser_request_takeover",
      description:
        "Pause agent execution and open remote desktop Human Takeover (noVNC) when encountering CAPTCHA, MFA, or login barriers.",
      schema: z.object({
        reason: z.enum(["captcha", "login", "mfa", "manual"]).default("captcha"),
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
