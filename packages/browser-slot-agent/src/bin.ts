import { BrowserSlotAgent } from "./slot-agent.js";

/**
 * 独立弹性浏览器池槽位守护进程入口（browser-slot-agent）。
 * @author ding.shichen
 */
async function main() {
  const agent = new BrowserSlotAgent();
  const { url } = await agent.listen();
  console.log(`[browser-slot-agent] Listening at ${url}`);

  let closing = false;
  const shutdown = async (signal: string) => {
    if (closing) return;
    closing = true;
    console.log(`[browser-slot-agent] Received ${signal}, shutting down...`);
    const forceTimer = setTimeout(() => {
      console.error("[browser-slot-agent] Shutdown timed out after 10s, forcing exit.");
      process.exit(1);
    }, 10_000);
    forceTimer.unref?.();
    await agent.close().catch((err) => {
      console.error("[browser-slot-agent] Shutdown error:", err);
    });
    clearTimeout(forceTimer);
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error("[browser-slot-agent] Fatal error:", err);
  process.exit(1);
});
