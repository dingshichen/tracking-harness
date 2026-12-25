import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createLocalDriver } from "@tracking-harness/driver-local";
import { HarnessEngine } from "@tracking-harness/harness-core";
import type { Project, SessionSummary } from "@tracking-harness/protocol";
import { dispatchJsonRpc } from "../rpc-dispatcher.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("Project RPC & session project switching", () => {
  it("supports project CRUD, no-project scratch session, and switching project on existing session", async () => {
    const tmp = await makeTempDir("th-proj-rpc-");
    const dirA = path.join(tmp, "dir-a");
    const dirB = path.join(tmp, "dir-b");
    await fs.mkdir(dirA, { recursive: true });
    await fs.mkdir(dirB, { recursive: true });

    const driver = createLocalDriver({
      workspaceRoot: dirA,
      dbPath: path.join(tmp, "harness.db"),
      dataDir: tmp,
      enableBrowser: false
    });
    const engine = new HarnessEngine({ driver });
    let idSeq = 1;
    const call = async <T = unknown>(method: string, params?: unknown): Promise<T> => {
      const res = await dispatchJsonRpc(
        { jsonrpc: "2.0", id: idSeq++, method, params },
        { engine, driver }
      );
      if (res.error) {
        throw new Error(`RPC ${method} failed: ${res.error.message}`);
      }
      return res.result as T;
    };

    try {
      // 创建带多目录的项目
      const projA = await call<Project>("project.create", {
        name: "核心项目",
        directoryPaths: [dirA, dirB]
      });
      expect(projA.name).toBe("核心项目");
      expect(projA.directories).toHaveLength(2);

      // 创建无项目会话（使用会话隔离临时空间）
      const noProjSession = await call<SessionSummary>("session.create", {
        title: "无项目对话",
        projectId: null
      });
      expect(noProjSession.projectId).toBeUndefined();
      expect(noProjSession.isScratchWorkspace).toBe(true);
      expect(noProjSession.workspaceRoot).toContain("scratch");

      // 在已有会话上切换到项目 A
      const switched = await call<{ session: SessionSummary }>("session.setProject", {
        sessionId: noProjSession.id,
        projectId: projA.id
      });
      expect(switched.session.projectId).toBe(projA.id);
      expect(switched.session.isScratchWorkspace).toBeFalsy();
      expect(path.resolve(switched.session.workspaceRoot)).toBe(path.resolve(dirA));

      // 切换主目录为 dirB，关联会话自动同步主目录
      const updatedProj = await call<Project>("project.setPrimaryDirectory", {
        projectId: projA.id,
        directoryId: projA.directories[1]!.id
      });
      expect(updatedProj.directories[0]!.path).toBe(path.resolve(dirB));

      // 删除项目后历史会话保留并转为无项目临时空间
      const delRes = await call<{ deleted: boolean; detachedSessionCount: number }>(
        "project.delete",
        { projectId: projA.id }
      );
      expect(delRes.deleted).toBe(true);
      expect(delRes.detachedSessionCount).toBe(1);

      const sessions = await call<SessionSummary[]>("session.list");
      const afterDelete = sessions.find((s) => s.id === noProjSession.id);
      expect(afterDelete).toBeDefined();
      expect(afterDelete?.projectId).toBeUndefined();
      expect(afterDelete?.isScratchWorkspace).toBe(true);
    } finally {
      await driver.close();
    }
  });
});
