/**
 * 会话级 Plan 存储单元测试：验证惰性建目录、多会话隔离、脱敏展示路径、符号链接逃逸阻断及会话清理。
 * @author ding.shichen
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalEnvMetadataDriver } from "../env-driver.js";
import {
  createDiskSessionPlanStorage,
  deleteDiskSessionPlans,
  formatSessionPlanDisplayPath,
  validatePlanSessionId
} from "../session-plan-storage.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn().catch(() => {});
  }
});

describe("Session plan disk storage", () => {
  it("lazily creates ~/.tracking-harness/plans/<sessionId>, isolates sessions, and cleans up on delete", async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-plan-storage-"));
    cleanups.push(() => fs.rm(baseDir, { recursive: true, force: true }));

    const fakeHome = path.join(baseDir, "home");
    const workspaceDir = path.join(baseDir, "workspace");
    await fs.mkdir(fakeHome, { recursive: true });
    await fs.mkdir(workspaceDir, { recursive: true });

    const env = new LocalEnvMetadataDriver(fakeHome);
    const storageA = env.getSessionPlanStorage("sess_alpha", workspaceDir);
    const storageB = env.getSessionPlanStorage("sess_beta", workspaceDir);
    expect(storageA).toBeDefined();
    expect(storageB).toBeDefined();

    // 惰性建目录：未写入前不会在家目录提前创建空目录
    const plansRoot = path.join(fakeHome, ".tracking-harness", "plans");
    await expect(fs.access(plansRoot)).rejects.toThrow();
    expect(await storageA!.fs.lsInfo("/")).toEqual([]);
    expect(await storageA!.fs.exists("/auth.md")).toBe(false);
    expect(await storageA!.fs.globInfo("*.md", "/")).toEqual([]);
    expect(await storageA!.fs.grepRaw("auth", "/")).toEqual([]);
    await expect(fs.access(plansRoot)).rejects.toThrow();

    // 两个会话写入同名文件 /auth.md，各自隔离且不污染工作区
    const writeA = await storageA!.fs.write("/auth.md", "# Alpha Plan\nStep 1\n");
    expect(writeA.error).toBeUndefined();
    const writeB = await storageB!.fs.write("/auth.md", "# Beta Plan\nStep 2\n");
    expect(writeB.error).toBeUndefined();

    expect(
      await fs.readFile(path.join(plansRoot, "sess_alpha", "auth.md"), "utf8")
    ).toBe("# Alpha Plan\nStep 1\n");
    expect(
      await fs.readFile(path.join(plansRoot, "sess_beta", "auth.md"), "utf8")
    ).toBe("# Beta Plan\nStep 2\n");
    await expect(fs.access(path.join(workspaceDir, "plans"))).rejects.toThrow();

    // 编辑、列举与搜索均严格隔离在各会话目录内
    const editA = await storageA!.fs.edit("/auth.md", "Step 1", "Step 1 (revised)");
    expect(editA.error).toBeUndefined();
    expect((await storageA!.fs.readRaw("/auth.md")).content.join("\n")).toContain("Step 1 (revised)");
    expect((await storageB!.fs.readRaw("/auth.md")).content.join("\n")).not.toContain("revised");

    // 脱敏展示路径（本地家目录）
    expect(storageA!.formatDisplayPath("/plans/auth.md")).toBe(
      "~/.tracking-harness/plans/sess_alpha/auth.md"
    );

    // 清理 sess_alpha 不影响 sess_beta
    expect(await env.deleteSessionPlans("sess_alpha")).toBe(true);
    expect(await env.deleteSessionPlans("sess_alpha")).toBe(false);
    await expect(fs.access(path.join(plansRoot, "sess_alpha"))).rejects.toThrow();
    expect(
      await fs.readFile(path.join(plansRoot, "sess_beta", "auth.md"), "utf8")
    ).toContain("Beta Plan");
  });

  it("formats display paths for local home, local-process sandbox workspace, and docker /data volume", () => {
    const homeDir = path.resolve("/mock-home/alice");
    const wsDir = path.resolve("/mock-sandboxes/sbx_1");

    expect(
      formatSessionPlanDisplayPath({
        dataDir: path.join(homeDir, ".tracking-harness"),
        homeDir,
        workspaceRoot: path.resolve("/projects/demo"),
        sessionId: "sess_local",
        virtualPlanPath: "/plans/sub/refactor.md"
      })
    ).toBe("~/.tracking-harness/plans/sess_local/sub/refactor.md");

    expect(
      formatSessionPlanDisplayPath({
        dataDir: path.join(wsDir, ".tracking-harness"),
        homeDir,
        workspaceRoot: wsDir,
        sessionId: "sess_proc",
        virtualPlanPath: "/plans/auth.md"
      })
    ).toBe(".tracking-harness/plans/sess_proc/auth.md");

    const dockerDisplay = formatSessionPlanDisplayPath({
      dataDir: "/data",
      homeDir: "/root",
      workspaceRoot: "/workspace",
      sessionId: "sess_docker",
      virtualPlanPath: "/plans/deploy.md"
    });
    expect(dockerDisplay.endsWith("/data/plans/sess_docker/deploy.md")).toBe(true);
  });

  it("returns undefined in pure in-memory mode and rejects invalid sessionId or symlink escape", async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-plan-sec-"));
    cleanups.push(() => fs.rm(baseDir, { recursive: true, force: true }));

    const memEnv = new LocalEnvMetadataDriver(path.join(baseDir, "home"), ":memory:");
    expect(memEnv.getSessionPlanStorage("sess_mem")).toBeUndefined();
    expect(await memEnv.deleteSessionPlans("sess_mem")).toBe(false);

    expect(() => validatePlanSessionId("../escape")).toThrow(/Invalid sessionId/);
    expect(() => validatePlanSessionId("a/b")).toThrow(/Invalid sessionId/);
    expect(() => validatePlanSessionId(".hidden")).toThrow(/Invalid sessionId/);

    const dataDir = path.join(baseDir, "data");
    const outsideDir = path.join(baseDir, "outside");
    await fs.mkdir(dataDir, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });
    await fs.writeFile(path.join(outsideDir, "keep.txt"), "safe", "utf8");

    // 将 plans 根目录替换为指向外部目录的符号链接/junction，读写与删除都必须拒绝且不碰外部文件
    await fs.symlink(
      outsideDir,
      path.join(dataDir, "plans"),
      process.platform === "win32" ? "junction" : "dir"
    );

    const handle = createDiskSessionPlanStorage({ dataDir, sessionId: "sess_evil" });
    const writeRes = await handle.fs.write("/pwn.md", "bad");
    expect(writeRes.error).toMatch(/symlink/i);
    await expect(handle.fs.lsInfo("/")).rejects.toThrow(/symlink/i);
    await expect(deleteDiskSessionPlans(dataDir, "sess_evil")).rejects.toThrow(/symlink/i);
    expect(await fs.readFile(path.join(outsideDir, "keep.txt"), "utf8")).toBe("safe");
    await expect(fs.access(path.join(outsideDir, "pwn.md"))).rejects.toThrow();
  });
});
