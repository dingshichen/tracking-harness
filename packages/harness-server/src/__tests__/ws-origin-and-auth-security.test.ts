import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import WebSocket from "ws";
import { createLocalDriver } from "@tracking-harness/driver-local";
import { createHarnessServer } from "../index.js";
import { cleanups, registerServerCleanup } from "./helpers/harness-server-helpers.js";

registerServerCleanup();

function waitForWsOutcome(
  url: string,
  headers?: Record<string, string>
): Promise<{ opened: boolean; statusCode?: number; closeCode?: number; closeReason?: string }> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { headers });
    let settled = false;
    const finish = (res: { opened: boolean; statusCode?: number; closeCode?: number; closeReason?: string }) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };
    ws.on("open", () => {
      finish({ opened: true });
      ws.close();
    });
    ws.on("unexpected-response", (_req, res) => {
      finish({ opened: false, statusCode: res.statusCode });
    });
    ws.on("close", (code, reason) => {
      finish({ opened: false, closeCode: code, closeReason: reason.toString() });
    });
    ws.on("error", () => {
      finish({ opened: false });
    });
  });
}

describe("harness-server WebSocket Origin & internalToken security (#645)", () => {
  it("rejects untrusted, null, and file:// Origins on /ws and /ws/terminal/* while allowing trusted Origins", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-ws-origin-"));
    const driver = createLocalDriver({ workspaceRoot: tmpDir, dbPath: ":memory:", enableBrowser: false });
    driver.shell.spawnPty = async () => ({
      id: "fake-pty-1",
      write: () => {},
      resize: () => {},
      kill: () => {},
      onData: () => () => {},
      onExit: () => () => {}
    });
    const server = await createHarnessServer({ driver });
    cleanups.push(async () => {
      await server.close();
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    });

    const url = await server.listen(0, "127.0.0.1");
    const wsBase = url.replace(/^http/, "ws");
    const session = await server.engine.createSession({ title: "ws-origin-test" });

    for (const badOrigin of ["https://evil.example", "null", "file:///tmp/evil.html"]) {
      const wsRes = await waitForWsOutcome(`${wsBase}/ws`, { Origin: badOrigin });
      expect(wsRes.opened).toBe(false);
      expect(wsRes.statusCode).toBe(403);

      const termRes = await waitForWsOutcome(`${wsBase}/ws/terminal/${session.id}`, { Origin: badOrigin });
      expect(termRes.opened).toBe(false);
      expect(termRes.statusCode).toBe(403);
    }

    for (const okOrigin of ["http://127.0.0.1:17723", "https://tauri.localhost"]) {
      const wsRes = await waitForWsOutcome(`${wsBase}/ws`, { Origin: okOrigin });
      expect(wsRes.opened).toBe(true);
    }

    // 不存在的 sessionId 禁止派生临时 PTY，关闭码 4404
    const missingSessionClose = await new Promise<{ code: number; reason: string }>((resolve) => {
      const ws = new WebSocket(`${wsBase}/ws/terminal/nonexistent-session-id`);
      ws.on("close", (code, reason) => resolve({ code, reason: reason.toString() }));
    });
    expect(missingSessionClose.code).toBe(4404);
  });

  it("enforces internalToken and one-time /internal/ws-ticket on /ws and /ws/terminal/*", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-ws-token-"));
    const driver = createLocalDriver({ workspaceRoot: tmpDir, dbPath: ":memory:", enableBrowser: false });
    driver.shell.spawnPty = async () => ({
      id: "fake-pty-2",
      write: () => {},
      resize: () => {},
      kill: () => {},
      onData: () => () => {},
      onExit: () => () => {}
    });
    const token = "local-daemon-secret-token";
    const server = await createHarnessServer({ driver, internalToken: token });
    cleanups.push(async () => {
      await server.close();
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    });

    const url = await server.listen(0, "127.0.0.1");
    const wsBase = url.replace(/^http/, "ws");
    const session = await server.engine.createSession({ title: "ws-token-test" });

    // 无令牌拒绝
    const unauthWs = await waitForWsOutcome(`${wsBase}/ws`);
    expect(unauthWs.opened).toBe(false);
    expect(unauthWs.statusCode).toBe(401);

    const unauthTicket = await fetch(`${url}/internal/ws-ticket`, { method: "POST" });
    expect(unauthTicket.status).toBe(401);

    // 申请一次性 ticket 并连接成功
    const ticketRes = await fetch(`${url}/internal/ws-ticket`, {
      method: "POST",
      headers: { "X-Harness-Internal-Token": token }
    });
    expect(ticketRes.status).toBe(200);
    const { ticket } = (await ticketRes.json()) as { ticket: string };
    expect(ticket).toBeTruthy();

    const okWs = await waitForWsOutcome(`${wsBase}/ws?ticket=${encodeURIComponent(ticket)}`);
    expect(okWs.opened).toBe(true);

    // 票据一次性消费，重放拒绝
    const replayWs = await waitForWsOutcome(`${wsBase}/ws?ticket=${encodeURIComponent(ticket)}`);
    expect(replayWs.opened).toBe(false);
    expect(replayWs.statusCode).toBe(401);

    // 终端同样支持一次性 ticket
    const termTicketRes = await fetch(`${url}/internal/ws-ticket`, {
      method: "POST",
      headers: { "X-Harness-Internal-Token": token }
    });
    const { ticket: termTicket } = (await termTicketRes.json()) as { ticket: string };
    const termWs = await waitForWsOutcome(
      `${wsBase}/ws/terminal/${session.id}?ticket=${encodeURIComponent(termTicket)}`
    );
    expect(termWs.opened).toBe(true);
  });
});
