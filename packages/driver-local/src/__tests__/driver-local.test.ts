import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createLocalDriver } from "../index.js";

const tempDirs: string[] = [];

async function makeTempWorkspace(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "th-local-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("driver-local", () => {
  it("performs safe FS read/write/edit/grep/tree and blocks traversal", async () => {
    const root = await makeTempWorkspace();
    const driver = createLocalDriver({
      workspaceRoot: root,
      dbPath: ":memory:",
      enableBrowser: false
    });

    try {
      await driver.fs.write("/src/hello.ts", "export const msg = 'hello';\n");
      const content = await driver.fs.read("/src/hello.ts");
      expect(content).toContain("hello");

      const editRes = await driver.fs.edit("/src/hello.ts", "'hello'", "'world'");
      expect(editRes.occurrences).toBe(1);

      const grepRes = await driver.fs.grepRaw("world", "/");
      expect(Array.isArray(grepRes)).toBe(true);
      if (Array.isArray(grepRes)) {
        expect(grepRes[0]?.path).toBe("/src/hello.ts");
      }

      const tree = await driver.fs.tree("/", 3);
      expect(tree.some((n) => n.name === "src" && n.kind === "directory")).toBe(true);

      await expect(driver.fs.read("../outside.txt")).rejects.toThrow(
        /Path traversal denied/
      );
    } finally {
      await driver.close();
    }
  });

  it("executes shell commands and persists sessions + replayable events in SQLite", async () => {
    const root = await makeTempWorkspace();
    const dbPath = path.join(root, ".tracking-harness", "test.db");

    const driver1 = createLocalDriver({
      workspaceRoot: root,
      dbPath,
      enableBrowser: false
    });
    const shellRes = await driver1.shell.execute("node -e \"console.log(2+2)\"");
    expect(shellRes.exitCode).toBe(0);
    expect(shellRes.output.trim()).toBe("4");

    const now = new Date().toISOString();
    await driver1.persistence.sessions.create({
      id: "sess-persist",
      title: "Persistent Session",
      status: "idle",
      workbenchMode: "cowork",
      permissionMode: "auto",
      workspaceRoot: root,
      lastSeq: 0,
      createdAt: now,
      updatedAt: now
    });
    await driver1.persistence.events.append("sess-persist", "run-1", {
      type: "message.user",
      messageId: "m1",
      content: "hi",
      attachments: []
    });
    await driver1.persistence.events.append("sess-persist", "run-1", {
      type: "message.completed",
      messageId: "m2",
      content: "hello back"
    });
    await driver1.close();

    // Re-open SQLite DB to verify persistence & seq replay cursor
    const driver2 = createLocalDriver({
      workspaceRoot: root,
      dbPath,
      enableBrowser: false
    });
    try {
      const loaded = await driver2.persistence.sessions.get("sess-persist");
      expect(loaded?.title).toBe("Persistent Session");
      const replayed = await driver2.persistence.events.readAfter("sess-persist", 1);
      expect(replayed.length).toBe(1);
      expect(replayed[0]?.seq).toBe(2);
      expect(replayed[0]?.event.type).toBe("message.completed");
    } finally {
      await driver2.close();
    }
  });
});
