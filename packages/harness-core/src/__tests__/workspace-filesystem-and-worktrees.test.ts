import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  EnvironmentInfo,
  GrepMatch,
  HarnessEvent,
  IFileSystemDriver,
  IHarnessDriver,
  IShellDriver,
  SessionWorktreeInfo,
  SessionWorktreeStatus
} from "@tracking-harness/protocol";
import {
  createDiffTrackerMiddleware,
  createEnhancedFilesystemMiddleware,
  createHarnessCompositeBackend,
  DeterministicMockChatModel,
  DriverSandboxBackend,
  HarnessEngine,
  prepareImageForModel,
  preparePdfForModel,
  SkillVirtualBackend
} from "../index.js";
import { enableMockProviderAndModel, createInMemoryDriver, waitForStatus } from "./helpers/harness-core-helpers.js";

describe("HarnessEngine workspace mounting, binary files, FS guards & Git worktrees", () => {
  it("supports mounting workspace without an active session and generating baseline context preview", async () => {
    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({ driver });
    await enableMockProviderAndModel(engine);

    const env = await engine.mountWorkspace(undefined, "/workspace/delayed-draft");
    expect(env.activeRoot).toBe("/workspace/delayed-draft");
    expect(await engine.listSessions()).toHaveLength(0);

    const preview = await engine.getBaselineContextPreview({
      workspaceRoot: "/workspace/delayed-draft"
    });
    expect(preview.categories).toHaveLength(8);
    expect(preview.usedTokens).toBeGreaterThanOrEqual(0);
    expect(preview.totalTokens).toBeGreaterThan(0);
  });

  it("mounts workspace gracefully when provided sessionId does not exist in persistence", async () => {
    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({ driver });
    await enableMockProviderAndModel(engine);

    const env = await engine.mountWorkspace("sess-missing-id", "/workspace/fallback-dir");
    expect(env.activeRoot).toBe("/workspace/fallback-dir");
    expect(driver.fs.getRootPath()).toBe("/workspace/fallback-dir");
  });

  it("isolates parallel Code Worktree sessions across FS, diffs, fork, and safe cleanup (#105)", async () => {
    const baseDriver = createInMemoryDriver();
    const filesByRoot = new Map<string, Map<string, string>>([
      ["/workspace", new Map<string, string>([["/README.md", "# Base Repo\n"]])]
    ]);
    const worktrees = new Map<string, SessionWorktreeInfo>();
    const dirtyRoots = new Map<string, number>();

    const makeFsForRoot = (root: string): IFileSystemDriver => {
      let currentRoot = root;
      const getFiles = () => {
        let bucket = filesByRoot.get(currentRoot);
        if (!bucket) {
          bucket = new Map<string, string>([["/README.md", "# Base Repo\n"]]);
          filesByRoot.set(currentRoot, bucket);
        }
        return bucket;
      };
      const fsDriver: IFileSystemDriver = {
        id: `mem-fs:${root}`,
        getRootPath: () => currentRoot,
        setRootPath: async (p) => {
          currentRoot = p;
        },
        withRootPath: (p) => makeFsForRoot(p),
        lsInfo: async (dirPath) => {
          const prefix = dirPath.endsWith("/") ? dirPath : `${dirPath}/`;
          return Array.from(getFiles().entries())
            .filter(([k]) => k.startsWith(prefix === "//" ? "/" : prefix))
            .map(([k, v]) => ({
              path: k,
              name: k.split("/").pop() ?? k,
              isDir: false,
              size: v.length
            }));
        },
        read: async (filePath) => {
          const v = getFiles().get(filePath);
          if (v === undefined) throw new Error(`File not found: ${filePath}`);
          return v;
        },
        readRaw: async (filePath) => {
          const v = getFiles().get(filePath);
          if (v === undefined) throw new Error(`File not found: ${filePath}`);
          const now = new Date().toISOString();
          return { content: v.split("\n"), createdAt: now, modifiedAt: now };
        },
        write: async (filePath, content) => {
          getFiles().set(filePath, content);
          dirtyRoots.set(currentRoot, (dirtyRoots.get(currentRoot) ?? 0) + 1);
          return { path: filePath };
        },
        edit: async (filePath, oldString, newString) => {
          const bucket = getFiles();
          const prev = bucket.get(filePath);
          if (prev === undefined) return { error: `File not found: ${filePath}` };
          if (!prev.includes(oldString)) return { error: "oldString not found" };
          bucket.set(filePath, prev.replace(oldString, newString));
          dirtyRoots.set(currentRoot, (dirtyRoots.get(currentRoot) ?? 0) + 1);
          return { path: filePath, occurrences: 1 };
        },
        globInfo: async () => [],
        grepRaw: async () => [],
        exists: async (filePath) => getFiles().has(filePath),
        delete: async (filePath) => {
          getFiles().delete(filePath);
          return { path: filePath };
        },
        tree: async () =>
          Array.from(getFiles().keys()).map((p) => ({
            name: p.slice(1),
            path: p,
            kind: "file"
          }))
      };
      return fsDriver;
    };

    const sharedFs = makeFsForRoot("/workspace");
    const driver: IHarnessDriver = {
      ...baseDriver,
      fs: sharedFs,
      env: {
        getEnvironmentInfo: async (activeRoot): Promise<EnvironmentInfo> => ({
          hostLabel: "In-Memory Worktree Host",
          mode: "local",
          platform: "test",
          workspaceRoots: ["/workspace"],
          activeRoot,
          isGitRepo: true,
          gitRepoRoot: "/workspace",
          gitBranch: worktrees.get(activeRoot)?.branch ?? "main",
          gitDirtyCount: dirtyRoots.get(activeRoot) ?? 0,
          vncAvailable: true
        }),
        listSkills: async () => [],
        listMemoryFiles: async () => [],
        createGitWorktree: async (opts) => {
          const prefix = opts.branchPrefix ?? "th/";
          const branch = opts.branchName ?? `${prefix}${opts.sessionId}`;
          const wtPath = `/worktrees/${opts.sessionId}`;
          const info: SessionWorktreeInfo = {
            path: wtPath,
            branch,
            repoRoot: opts.workspaceRoot,
            baseBranch: "main",
            createdAt: new Date().toISOString()
          };
          worktrees.set(wtPath, info);
          filesByRoot.set(wtPath, new Map(filesByRoot.get(opts.workspaceRoot) ?? []));
          return info;
        },
        inspectGitWorktree: async (wt): Promise<SessionWorktreeStatus> => {
          const dirtyCount = dirtyRoots.get(wt.path) ?? 0;
          return {
            hasWorktree: true,
            existsOnDisk: filesByRoot.has(wt.path),
            path: wt.path,
            branch: wt.branch,
            repoRoot: wt.repoRoot,
            baseBranch: wt.baseBranch,
            dirty: dirtyCount > 0,
            dirtyCount,
            unmergedCommits: 0,
            mergeCommand: `git checkout main && git merge --no-ff ${wt.branch}`
          };
        },
        removeGitWorktree: async (opts) => {
          const wt = opts.worktree;
          const dirtyCount = dirtyRoots.get(wt.path) ?? 0;
          if (dirtyCount > 0 && !opts.force) {
            return {
              removed: false,
              branchDeleted: false,
              error: `Worktree 存在 ${dirtyCount} 项未提交变更`
            };
          }
          worktrees.delete(wt.path);
          filesByRoot.delete(wt.path);
          dirtyRoots.delete(wt.path);
          return { removed: true, branchDeleted: Boolean(opts.deleteBranch) };
        }
      }
    };

    const engine = new HarnessEngine({ driver });
    await enableMockProviderAndModel(engine);
    await engine.updateSettings({
      worktreePreferences: { worktreeBranchPrefix: "feat/", defaultUseWorktree: false }
    });

    // 统一工作台下不再区分模式，挂载 Git 仓库后可直接创建独立 Git Worktree 会话
    const s1 = await engine.createSession({
      title: "Worker Alpha",
      useWorktree: true
    });
    const s2 = await engine.createSession({
      title: "Worker Beta",
      useWorktree: true
    });

    expect(s1.worktree?.branch.startsWith("feat/")).toBe(true);
    expect(s2.worktree?.branch.startsWith("feat/")).toBe(true);
    expect(s1.workspaceRoot).toBe(`/worktrees/${s1.id}`);
    expect(s2.workspaceRoot).toBe(`/worktrees/${s2.id}`);
    // 创建 worktree 会话不能污染共享主仓库 rootPath
    expect(sharedFs.getRootPath()).toBe("/workspace");

    await Promise.all([
      engine.sendMessage({ sessionId: s1.id, content: "[write:/shared.txt] alpha content" }),
      engine.sendMessage({ sessionId: s2.id, content: "[write:/shared.txt] beta content" })
    ]);
    await waitForStatus(engine, s1.id, "idle");
    await waitForStatus(engine, s2.id, "idle");

    expect(filesByRoot.get(s1.workspaceRoot)?.get("/shared.txt")).toContain("alpha content");
    expect(filesByRoot.get(s2.workspaceRoot)?.get("/shared.txt")).toContain("beta content");
    expect(filesByRoot.get("/workspace")?.has("/shared.txt")).toBe(false);

    const d1 = await engine.getSessionDetail(s1.id);
    const d2 = await engine.getSessionDetail(s2.id);
    expect(d1.diffs.some((d) => d.filePath === "/shared.txt")).toBe(true);
    expect(d2.diffs.some((d) => d.filePath === "/shared.txt")).toBe(true);

    // fork 继承主仓库 repoRoot，不继承原 worktree 专属所有权
    const forked = await engine.forkSession({ sessionId: s2.id });
    expect(forked.session.worktree).toBeUndefined();
    expect(forked.session.workspaceRoot).toBe("/workspace");

    // 存在未提交变更时安全删除守卫先拦截，勾选强制后彻底删除
    await expect(
      engine.deleteSession(s1.id, {
        removeWorktree: true,
        forceRemoveWorktree: false
      })
    ).rejects.toThrow(/未提交/);
    expect(await driver.persistence.sessions.get(s1.id)).not.toBeNull();

    const forcedDelete = await engine.deleteSession(s1.id, {
      removeWorktree: true,
      forceRemoveWorktree: true,
      deleteWorktreeBranch: true
    });
    expect(forcedDelete.deleted).toBe(true);
    expect(forcedDelete.worktreeRemoved).toBe(true);
    expect(filesByRoot.has(`/worktrees/${s1.id}`)).toBe(false);

    // 主动清理仍存在的会话 worktree 后，会话保留且 workspaceRoot 还原至主仓库
    const cleanupRes = await engine.cleanupSessionWorktree({
      sessionId: s2.id,
      force: true,
      deleteBranch: true
    });
    expect(cleanupRes.removed).toBe(true);
    expect(cleanupRes.branchDeleted).toBe(true);
    expect(cleanupRes.session.worktree).toBeUndefined();
    expect(cleanupRes.session.workspaceRoot).toBe("/workspace");
  });

  it("encodes desktop-picked jpeg/png uploaded without client mimeType into vision image_url (#176)", async () => {
    const driver = createInMemoryDriver();
    const fakeJpgB64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).toString("base64");
    driver.files.set(
      "/.tracking-harness/uploads/desktop-photo.jpg",
      `[base64:image/jpeg]\n${fakeJpgB64}`
    );

    const capturedMessages: unknown[] = [];
    const origStream = DeterministicMockChatModel.prototype._streamResponseChunks;
    const streamSpy = vi
      .spyOn(DeterministicMockChatModel.prototype, "_streamResponseChunks")
      .mockImplementation(async function* (
        this: DeterministicMockChatModel,
        messages,
        options,
        runManager
      ) {
        capturedMessages.push(messages);
        yield* origStream.call(this, messages, options, runManager);
      });

    try {
      const engine = new HarnessEngine({ driver });
      await engine.updateSettings({
        activeModelId: "prov-m::vision-ok",
        providers: [{ id: "prov-m", name: "Mock", type: "mock", enabled: true }],
        models: [
          {
            id: "prov-m::text-only",
            providerId: "prov-m",
            provider: "mock",
            model: "mock-echo-agent",
            label: "纯文本模型",
            enabled: true,
            supportsVision: false,
            supportsReasoning: false,
            supportedReasoningEfforts: [],
            reasoningEffort: "low",
            contextWindowTokens: 32_000,
            maxOutputTokens: 4096,
            temperature: 0.2,
            fallbackModels: []
          },
          {
            id: "prov-m::vision-ok",
            providerId: "prov-m",
            provider: "mock",
            model: "mock-echo-agent",
            label: "视觉模型",
            enabled: true,
            supportsVision: true,
            supportsReasoning: false,
            supportedReasoningEfforts: [],
            reasoningEffort: "low",
            contextWindowTokens: 128_000,
            maxOutputTokens: 4096,
            temperature: 0.2,
            fallbackModels: []
          }
        ]
      });

      const sess = await engine.createSession({ title: "Desktop JPG Vision Test" });
      const jpgAtt = {
        id: "att-jpg-176",
        kind: "image" as const,
        name: "desktop-photo.jpg",
        path: "/.tracking-harness/uploads/desktop-photo.jpg",
        mimeType: "image/jpeg",
        sizeBytes: 6
      };

      await expect(
        engine.sendMessage({
          sessionId: sess.id,
          modelId: "prov-m::text-only",
          content: "请描述这张图片",
          attachments: [jpgAtt]
        })
      ).rejects.toThrow(/不支持读图能力/);

      await engine.sendMessage({
        sessionId: sess.id,
        modelId: "prov-m::vision-ok",
        content: "请描述这张图片",
        attachments: [jpgAtt]
      });
      await waitForStatus(engine, sess.id, "idle");

      const firstTurnMsgs = capturedMessages[0] as Array<{
        content: unknown;
        getType?: () => string;
        _getType?: () => string;
      }>;
      const humanMsg = firstTurnMsgs.find(
        (m) =>
          (m.getType?.() === "human" || m._getType?.() === "human") &&
          Array.isArray(m.content)
      );
      expect(humanMsg).toBeDefined();
      expect(JSON.stringify(humanMsg?.content)).toContain(`data:image/jpeg;base64,${fakeJpgB64}`);
    } finally {
      streamSpy.mockRestore();
    }
  });

  it("supports raw binary read/readRaw/downloadFiles/uploadFiles, vision raw PNG, and worktree upload sync (#175)", async () => {
    const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), "th-core-bin-175-"));
    const mainRoot = path.join(tmpBase, "main");
    const wtRoot = path.join(tmpBase, "worktree");
    await fs.mkdir(mainRoot, { recursive: true });
    await fs.mkdir(wtRoot, { recursive: true });

    const createDiskFs = (root: string): IFileSystemDriver => {
      const resolveTarget = (filePath: string) => {
        const rel = filePath.replaceAll("\\", "/").replace(/^\/+/, "");
        const abs = path.resolve(root, rel);
        const normRoot = path.resolve(root);
        if (abs !== normRoot && !abs.startsWith(normRoot + path.sep)) {
          throw new Error(`Path traversal denied: ${filePath}`);
        }
        return { abs, relPosix: `/${rel}` };
      };
      return {
        id: `disk-fs:${root}`,
        getRootPath: () => root,
        setRootPath: async () => {},
        withRootPath: (next) => createDiskFs(next),
        lsInfo: async () => [],
        read: async (filePath, offset = 0, limit = 500) => {
          const { abs } = resolveTarget(filePath);
          const text = await fs.readFile(abs, "utf8");
          return text.split(/\r?\n/).slice(offset, offset + limit).join("\n");
        },
        readRaw: async (filePath) => {
          const { abs } = resolveTarget(filePath);
          const [text, st] = await Promise.all([fs.readFile(abs, "utf8"), fs.stat(abs)]);
          return {
            content: text.split(/\r?\n/),
            createdAt: st.birthtime.toISOString(),
            modifiedAt: st.mtime.toISOString()
          };
        },
        readBinary: async (filePath) => {
          const { abs } = resolveTarget(filePath);
          const buf = await fs.readFile(abs);
          return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
        },
        write: async (filePath, content) => {
          const { abs, relPosix } = resolveTarget(filePath);
          await fs.mkdir(path.dirname(abs), { recursive: true });
          await fs.writeFile(abs, content, "utf8");
          return { path: relPosix };
        },
        writeBinary: async (filePath, content) => {
          const { abs, relPosix } = resolveTarget(filePath);
          await fs.mkdir(path.dirname(abs), { recursive: true });
          await fs.writeFile(abs, content);
          return { path: relPosix };
        },
        edit: async () => ({ error: "not implemented" }),
        globInfo: async () => [],
        grepRaw: async () => [],
        exists: async (filePath) => {
          try {
            await fs.access(resolveTarget(filePath).abs);
            return true;
          } catch {
            return false;
          }
        },
        tree: async () => []
      };
    };

    try {
      const diskFs = createDiskFs(mainRoot);
      const baseDriver = createInMemoryDriver();
      const shell: IShellDriver = {
        id: "noop-shell",
        execute: async () => ({ output: "", exitCode: 0, truncated: false })
      };

      // 1) DriverSandboxBackend 对 PNG / PDF / ZIP 返回原始 Uint8Array；对 .md / .yaml 返回文本
      const rawPngBytes = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        "base64"
      );
      const rawPdfBytes = Buffer.from("%PDF-1.4\n%\xe2\xe3\xcf\xd3\n1 0 obj<<>>endobj\n%%EOF", "latin1");
      const rawZipBytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
      await diskFs.writeBinary!("/.tracking-harness/uploads/shot.png", rawPngBytes);
      await diskFs.writeBinary!("/.tracking-harness/uploads/manual.pdf", rawPdfBytes);
      await diskFs.write("/.tracking-harness/uploads/note.md", "# Raw Note\nLine B\n");
      await diskFs.write("/config.yaml", "key: value\n");

      const backend = new DriverSandboxBackend(diskFs, shell);
      const pngRead = await backend.read("/.tracking-harness/uploads/shot.png");
      expect(pngRead.mimeType).toBe("image/png");
      expect(pngRead.content).toBeInstanceOf(Uint8Array);
      expect(Buffer.from(pngRead.content as Uint8Array).equals(rawPngBytes)).toBe(true);

      const pdfReadRaw = await backend.readRaw("/.tracking-harness/uploads/manual.pdf");
      expect(pdfReadRaw.data && "mimeType" in pdfReadRaw.data ? pdfReadRaw.data.mimeType : "").toBe(
        "application/pdf"
      );
      expect(
        Buffer.from((pdfReadRaw.data?.content ?? new Uint8Array()) as Uint8Array).equals(rawPdfBytes)
      ).toBe(true);

      const yamlRead = await backend.read("/config.yaml");
      expect(yamlRead.mimeType).toBe("text/plain");
      expect(yamlRead.content).toBe("key: value\n");

      const upRes = await backend.uploadFiles([["/.tracking-harness/uploads/bundle.zip", rawZipBytes]]);
      expect(upRes).toEqual([{ path: "/.tracking-harness/uploads/bundle.zip", error: null }]);
      const dlRes = await backend.downloadFiles([
        "/.tracking-harness/uploads/bundle.zip",
        "/.tracking-harness/uploads/missing.bin"
      ]);
      expect(dlRes[0]?.error).toBeNull();
      expect(Buffer.from(dlRes[0]?.content ?? []).equals(rawZipBytes)).toBe(true);
      expect(dlRes[1]?.error).toBe("file_not_found");

      // 2) HarnessEngine 视觉模型读取原始 PNG 字节（无 [base64:...] 包装）并支持草稿上传同步到 Worktree
      const capturedMessages: unknown[] = [];
      const origStream = DeterministicMockChatModel.prototype._streamResponseChunks;
      const streamSpy = vi
        .spyOn(DeterministicMockChatModel.prototype, "_streamResponseChunks")
        .mockImplementation(async function* (
          this: DeterministicMockChatModel,
          messages,
          options,
          runManager
        ) {
          capturedMessages.push(messages);
          yield* origStream.call(this, messages, options, runManager);
        });

      const driver: IHarnessDriver = {
        ...baseDriver,
        fs: diskFs,
        shell,
        env: {
          ...baseDriver.env,
          getEnvironmentInfo: async (activeRoot) => ({
            hostLabel: "Disk Host",
            mode: "local",
            platform: process.platform,
            workspaceRoots: [mainRoot],
            activeRoot,
            isGitRepo: true,
            gitRepoRoot: mainRoot,
            gitBranch: "main",
            vncAvailable: false
          }),
          createGitWorktree: async (opts) => ({
            path: wtRoot,
            branch: opts.branchName ?? "th/wt-175",
            repoRoot: opts.workspaceRoot,
            baseBranch: "main",
            createdAt: new Date().toISOString()
          })
        }
      };

      try {
        const engine = new HarnessEngine({ driver });
        await enableMockProviderAndModel(engine);
        const wtSess = await engine.createSession({ title: "Raw Binary WT", useWorktree: true });
        expect(wtSess.workspaceRoot).toBe(wtRoot);

        // 模拟用户先在默认工作区根上传了 PNG（草稿态），再于 Worktree 会话发送
        const preUploadPath = "/.tracking-harness/uploads/shot.png";
        const imgAtt = {
          id: "att-raw-png",
          kind: "image" as const,
          name: "shot.png",
          path: preUploadPath,
          mimeType: "image/png",
          sizeBytes: rawPngBytes.byteLength
        };

        await engine.sendMessage({
          sessionId: wtSess.id,
          content: `[read:${preUploadPath}] 请读取原图`,
          attachments: [imgAtt]
        });
        await waitForStatus(engine, wtSess.id, "idle");

        // 同步到 Worktree 目录且字节无损
        const copiedBytes = await fs.readFile(path.join(wtRoot, preUploadPath));
        expect(copiedBytes.equals(rawPngBytes)).toBe(true);

        // 视觉模型收到标准 data:image/png;base64,...
        const firstTurnMsgs = capturedMessages[0] as Array<{
          content: unknown;
          getType?: () => string;
          _getType?: () => string;
        }>;
        const humanMsg = firstTurnMsgs.find(
          (m) => (m.getType?.() === "human" || m._getType?.() === "human") && Array.isArray(m.content)
        );
        expect(JSON.stringify(humanMsg?.content)).toContain(
          `data:image/png;base64,${rawPngBytes.toString("base64")}`
        );

        // 会话内 read_file 读取到真实二进制文件
        const det = await engine.getSessionDetail(wtSess.id, 0);
        const readToolEv = det.events.find(
          (e) => e.event.type === "tool.completed" && e.event.toolName === "read_file"
        );
        expect(readToolEv?.event.type === "tool.completed" ? readToolEv.event.result : "").toContain(
          `image/png，${rawPngBytes.byteLength} 字节`
        );
      } finally {
        streamSpy.mockRestore();
      }
    } finally {
      await fs.rm(tmpBase, { recursive: true, force: true });
    }
  }, 25_000);

  it("#235 增强文件系统中间件护栏：PARTIAL view 不得误放行 edit_file、图片缩放压缩与 PDF 按页读取", async () => {
    const driver = createInMemoryDriver();
    const lines = Array.from({ length: 650 }, (_, i) => `line-${i + 1}: value=${i + 1}`);
    driver.files.set("/big.ts", lines.join("\n"));

    const composite = createHarnessCompositeBackend(driver.fs, driver.shell);
    const mw = createEnhancedFilesystemMiddleware({ backend: composite });
    const toolsByName = new Map((mw.tools ?? []).map((t) => [t.name, t]));

    const readTool = toolsByName.get("read_file")!;
    const editTool = toolsByName.get("edit_file")!;
    const writeTool = toolsByName.get("write_file")!;
    const grepTool = toolsByName.get("grep")!;

    // 1. 工具描述与实际行为一致
    expect(grepTool.description).toContain("ripgrep");
    expect(grepTool.description).toContain("regular expression");
    expect(writeTool.description).toContain("edit_file");
    expect(editTool.description).toContain("replace_all=false");

    const runtime = { toolCall: { id: "tc_1" }, state: {}, config: {}, context: {}, store: null, writer: null };

    // 2. 超限读取返回 PARTIAL VIEW，且不得被 edit_file 当成已完整读取
    const partialMsg = await readTool.invoke({ file_path: "/big.ts" }, runtime);
    const partialText = JSON.stringify(partialMsg);
    expect(partialText).toContain("[PARTIAL VIEW]");
    expect(partialText).toContain("offset=500");

    const blockedEdit = await editTool.invoke(
      { file_path: "/big.ts", old_string: "line-2: value=2", new_string: "line-2: value=200", replace_all: false },
      runtime
    );
    expect(String((blockedEdit as { content?: unknown }).content)).toContain("PARTIAL view");

    // 3. 显式分页读取目标区段后，仅该区段允许 edit_file
    await readTool.invoke({ file_path: "/big.ts", offset: 0, limit: 20 }, runtime);
    const outOfRangeEdit = await editTool.invoke(
      { file_path: "/big.ts", old_string: "line-620: value=620", new_string: "line-620: fixed", replace_all: false },
      runtime
    );
    expect(String((outOfRangeEdit as { content?: unknown }).content)).toContain("outside the line ranges");

    const allowedEdit = await editTool.invoke(
      { file_path: "/big.ts", old_string: "line-2: value=2", new_string: "line-2: value=200", replace_all: false },
      runtime
    );
    expect(String((allowedEdit as { content?: unknown }).content)).toContain("Successfully replaced 1");
    expect(driver.files.get("/big.ts")).toContain("line-2: value=200");

    // 4. 大尺寸 PNG 自动缩放压缩（使用 zlib 构造 1800x1200 RGBA PNG）
    const zlib = await import("node:zlib");
    const width = 1800;
    const height = 1200;
    const stride = width * 4;
    const scanlines = Buffer.alloc((stride + 1) * height);
    for (let y = 0; y < height; y += 1) {
      scanlines[y * (stride + 1)] = 0;
    }
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8;
    ihdr[9] = 6;
    const crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
    const makeChunk = (t: string, data: Buffer) => {
      const out = Buffer.alloc(12 + data.length);
      out.writeUInt32BE(data.length, 0);
      out.write(t, 4, 4, "ascii");
      data.copy(out, 8);
      let c = 0xffffffff;
      for (let i = 4; i < 8 + data.length; i += 1) c = crcTable[(c ^ out[i]!) & 0xff]! ^ (c >>> 8);
      out.writeUInt32BE((c ^ 0xffffffff) >>> 0, 8 + data.length);
      return out;
    };
    const bigPng = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      makeChunk("IHDR", ihdr),
      makeChunk("IDAT", zlib.deflateSync(scanlines)),
      makeChunk("IEND", Buffer.alloc(0))
    ]);

    const imgPrepared = await prepareImageForModel(bigPng, "image/png", "/hero.png");
    expect(imgPrepared.ok).toBe(true);
    if (imgPrepared.ok) {
      expect(imgPrepared.notices[0]).toContain("1800x1200");
      const outBuf = Buffer.from(imgPrepared.blocks[0]!.data, "base64");
      expect(outBuf.readUInt32BE(16)).toBe(1568);
    }

    const hugeOversize = await prepareImageForModel(new Uint8Array(21 * 1024 * 1024), "image/jpeg", "/huge.jpg");
    expect(hugeOversize.ok).toBe(false);
    if (!hugeOversize.ok) {
      expect(hugeOversize.error).toContain("resize or compress");
    }

    // 5. PDF 短文档整读、长文档引导 pages、页区间超限与缺少 pdftoppm 提示
    const shortPdf = Buffer.from("%PDF-1.4\n1 0 obj << /Type /Page >> endobj\n2 0 obj << /Type /Page >> endobj\n%%EOF");
    const shortRes = await preparePdfForModel({ rawBytes: shortPdf, filePath: "/short.pdf" });
    expect(shortRes.ok).toBe(true);
    if (shortRes.ok) {
      expect(shortRes.blocks[0]?.mimeType).toBe("application/pdf");
    }

    const longPdf = Buffer.from(
      `%PDF-1.4\n${Array.from({ length: 12 }, (_, i) => `${i + 1} 0 obj << /Type /Page >> endobj`).join("\n")}\n%%EOF`
    );
    const longNoPages = await preparePdfForModel({ rawBytes: longPdf, filePath: "/long.pdf" });
    expect(longNoPages.ok).toBe(false);
    if (!longNoPages.ok) {
      expect(longNoPages.error).toContain("pages=");
    }

    const tooManyPages = await preparePdfForModel({
      rawBytes: Buffer.from(`%PDF-1.4\n${Array.from({ length: 30 }, (_, i) => `${i + 1} 0 obj << /Type /Page >> endobj`).join("\n")}`),
      filePath: "/manual.pdf",
      pages: "1-25"
    });
    expect(tooManyPages.ok).toBe(false);
    if (!tooManyPages.ok) {
      expect(tooManyPages.error).toContain("20 pages");
    }

    const missingPdftoppm = await preparePdfForModel({
      rawBytes: longPdf,
      filePath: "/long.pdf",
      pages: "1-3",
      pdftoppmCommand: "non-existent-pdftoppm-binary-235"
    });
    expect(missingPdftoppm.ok).toBe(false);
    if (!missingPdftoppm.ok) {
      expect(missingPdftoppm.error).toContain("poppler-utils");
    }
  });

  it("#241 跨回合会话保留 FileReadStateTracker 护栏且 [call-tool] 支持含方括号的 JSON 参数", async () => {
    const driver = createInMemoryDriver();
    const lines = Array.from({ length: 650 }, (_, i) => `line-${i + 1}: value=${i + 1}`);
    driver.files.set("/big-241.txt", lines.join("\n"));

    const engine = new HarnessEngine({
      driver,
      modelFactoryOptions: {
        mockModelFactory: (config) => new DeterministicMockChatModel({ modelName: config.model })
      },
      defaultSettings: {
        permissionMode: "auto",
        activeModelId: "prov-mock-241::echo-agent",
        providers: [{ id: "prov-mock-241", name: "Mock 241", type: "mock", enabled: true }],
        models: [
          {
            id: "prov-mock-241::echo-agent",
            providerId: "prov-mock-241",
            provider: "mock",
            model: "mock-echo-agent",
            label: "Mock 241",
            enabled: true,
            supportsVision: false,
            supportsReasoning: false,
            supportedReasoningEfforts: [],
            reasoningEffort: "off",
            contextWindowTokens: 128000,
            maxOutputTokens: 4096,
            temperature: 0.2,
            fallbackModels: []
          }
        ]
      }
    });

    const session = await engine.createSession({ title: "Issue 241 Multi-Turn Read Guard" });

    const runTurn = async (content: string, expectedCount: number) => {
      await engine.sendMessage({ sessionId: session.id, content });
      for (let deadline = Date.now() + 15_000; Date.now() < deadline; ) {
        const detail = await engine.getSessionDetail(session.id);
        const completed = detail.events.filter((e) => e.event.type === "message.completed");
        if (detail.session.status === "idle" && completed.length >= expectedCount) {
          return detail.events;
        }
        await new Promise((r) => setTimeout(r, 30));
      }
      throw new Error(`Timeout waiting for turn ${expectedCount}`);
    };

    // Turn 1: 默认读取超限文件返回 PARTIAL VIEW
    const ev1 = await runTurn('[call-tool:read_file:{"file_path":"/big-241.txt"}]', 1);
    const readPartialEv = ev1.find(
      (e) => e.event.type === "tool.completed" && e.event.toolName === "read_file"
    );
    expect(readPartialEv?.event.type === "tool.completed" && readPartialEv.event.isError).toBe(false);
    expect(readPartialEv?.event.type === "tool.completed" ? readPartialEv.event.result : "").toContain(
      "[PARTIAL VIEW]"
    );
    expect(readPartialEv?.event.type === "tool.completed" ? readPartialEv.event.result : "").toContain(
      "offset=500"
    );

    // Turn 2: 新回合下仅有 PARTIAL 视图时 edit_file 仍被拒绝，不得当成未读取或静默放行
    const prevSeq2 = ev1[ev1.length - 1]?.seq ?? 0;
    const ev2 = await runTurn(
      '[call-tool:edit_file:{"file_path":"/big-241.txt","old_string":"line-10: value=10","new_string":"line-10: mutated","replace_all":false}]',
      2
    );
    const blockedEditEv = ev2.find(
      (e) => e.seq > prevSeq2 && e.event.type === "tool.completed" && e.event.toolName === "edit_file"
    );
    expect(blockedEditEv?.event.type === "tool.completed" && blockedEditEv.event.isError).toBe(true);
    expect(blockedEditEv?.event.type === "tool.completed" ? blockedEditEv.event.result : "").toContain(
      "PARTIAL view"
    );
    expect(driver.files.get("/big-241.txt")).toContain("line-10: value=10");

    // Turn 3: 显式按 offset/limit 读取尾部区段 (611-640)
    const prevSeq3 = ev2[ev2.length - 1]?.seq ?? 0;
    const ev3 = await runTurn(
      '[call-tool:read_file:{"file_path":"/big-241.txt","offset":610,"limit":30}]',
      3
    );
    const readSliceEv = ev3.find(
      (e) => e.seq > prevSeq3 && e.event.type === "tool.completed" && e.event.toolName === "read_file"
    );
    expect(readSliceEv?.event.type === "tool.completed" && readSliceEv.event.isError).toBe(false);
    expect(readSliceEv?.event.type === "tool.completed" ? readSliceEv.event.result : "").toContain(
      "line-620: value=620"
    );

    // Turn 4: 跨回合修改第 10 行（仅出现在早期自动 PARTIAL，不在显式分页 611-640 内）仍须被拒绝
    const prevSeq4 = ev3[ev3.length - 1]?.seq ?? 0;
    const ev4 = await runTurn(
      '[call-tool:edit_file:{"file_path":"/big-241.txt","old_string":"line-10: value=10","new_string":"line-10: mutated","replace_all":false}]',
      4
    );
    const outOfRangeEv = ev4.find(
      (e) => e.seq > prevSeq4 && e.event.type === "tool.completed" && e.event.toolName === "edit_file"
    );
    expect(outOfRangeEv?.event.type === "tool.completed" && outOfRangeEv.event.isError).toBe(true);
    expect(outOfRangeEv?.event.type === "tool.completed" ? outOfRangeEv.event.result : "").toContain(
      "outside the line ranges"
    );
    expect(driver.files.get("/big-241.txt")).toContain("line-10: value=10");

    // Turn 5: 跨回合修改第 620 行（落在显式分页 611-640 内）成功落盘
    const prevSeq5 = ev4[ev4.length - 1]?.seq ?? 0;
    const ev5 = await runTurn(
      '[call-tool:edit_file:{"file_path":"/big-241.txt","old_string":"line-620: value=620","new_string":"line-620: updated","replace_all":false}]',
      5
    );
    const okEditEv = ev5.find(
      (e) => e.seq > prevSeq5 && e.event.type === "tool.completed" && e.event.toolName === "edit_file"
    );
    expect(okEditEv?.event.type === "tool.completed" && okEditEv.event.isError).toBe(false);
    expect(okEditEv?.event.type === "tool.completed" ? okEditEv.event.result : "").toContain(
      "Successfully replaced 1"
    );
    expect(driver.files.get("/big-241.txt")).toContain("line-620: updated");

    // Turn 6: [call-tool] JSON 参数内含字符类方括号 [0-9] 不得被截断（createInMemoryDriver 的 grepRaw 为子串匹配，此处验证参数完整透传）
    const prevSeq6 = ev5[ev5.length - 1]?.seq ?? 0;
    const ev6 = await runTurn('[call-tool:grep:{"pattern":"line-[0-9]+: updated","path":"/"}]', 6);
    const grepEv = ev6.find(
      (e) => e.seq > prevSeq6 && e.event.type === "tool.completed" && e.event.toolName === "grep"
    );
    expect(grepEv?.event.type === "tool.completed" && grepEv.event.args?.pattern).toBe(
      "line-[0-9]+: updated"
    );

    const prevSeq7 = ev6[ev6.length - 1]?.seq ?? 0;
    const ev7 = await runTurn('[call-tool:grep:{"pattern":"line-620: updated","path":"/"}]', 7);
    const grepLiteralEv = ev7.find(
      (e) => e.seq > prevSeq7 && e.event.type === "tool.completed" && e.event.toolName === "grep"
    );
    expect(grepLiteralEv?.event.type === "tool.completed" ? grepLiteralEv.event.result : "").toContain(
      "line-620: updated"
    );
  }, 30_000);

  it("normalizes /workspace alias and host paths across grep, read/edit tracker, diff tracker, and plan permissions", async () => {
    const baseDriver = createInMemoryDriver();
    const hostRoot =
      process.platform === "win32"
        ? "D:\\Project\\private\\tracking_harness"
        : "/srv/tracking_harness";

    await baseDriver.fs.setRootPath(hostRoot);
    baseDriver.files.clear();
    baseDriver.files.set(
      "/src/memory.ts",
      "export const botMemory = 'memory_content';\nexport function getMemoryCandidates() { return []; }\n"
    );
    baseDriver.files.set("/foo.ts", "export const alpha = 1;\n");

    const fsDriver: IFileSystemDriver = {
      ...baseDriver.fs,
      grepDetailed: async (pattern, dirPath, _glob, options) => {
        if (dirPath === "/workspace") {
          return {
            matches: [],
            truncated: false,
            error: `Target path does not exist or cannot be accessed: /workspace`
          };
        }
        const regex = new RegExp(pattern);
        const matches: GrepMatch[] = [];
        for (const [p, body] of baseDriver.files.entries()) {
          if (dirPath && dirPath !== "/" && !p.startsWith(dirPath)) continue;
          body.split("\n").forEach((line, idx) => {
            if (regex.test(line)) matches.push({ path: p, line: idx + 1, text: line });
          });
        }
        const max = options?.maxMatches ?? 200;
        return {
          matches: matches.slice(0, max),
          truncated: matches.length > max
        };
      },
      grepRaw: async (pattern, dirPath) => {
        if (dirPath === "/workspace") {
          return "Target path does not exist or cannot be accessed: /workspace";
        }
        const regex = new RegExp(pattern);
        const matches: GrepMatch[] = [];
        for (const [p, body] of baseDriver.files.entries()) {
          body.split("\n").forEach((line, idx) => {
            if (regex.test(line)) matches.push({ path: p, line: idx + 1, text: line });
          });
        }
        return matches;
      }
    };

    const skillBackend = new SkillVirtualBackend({
      listSkills: async () => [
        {
          id: "demo-skill",
          name: "Demo Skill",
          description: "Skill desc",
          scope: "project",
          path: "/skills/demo-skill/SKILL.md",
          enabled: true,
          tokensEstimate: 10
        }
      ],
      readSkillFile: async (rel) =>
        rel === "/demo-skill/SKILL.md" ? "# Skill\nmemory_content\n" : null
    });
    const inlineGrepSkill = await skillBackend.grep("(?i)memory_content", "/");
    expect(inlineGrepSkill.error).toBeUndefined();
    expect(inlineGrepSkill.matches).toHaveLength(1);

    const composite = createHarnessCompositeBackend(fsDriver, baseDriver.shell);
    const mw = createEnhancedFilesystemMiddleware({ backend: composite });
    const toolsByName = new Map((mw.tools ?? []).map((t) => [t.name, t]));
    const grepTool = toolsByName.get("grep")!;
    const readTool = toolsByName.get("read_file")!;
    const editTool = toolsByName.get("edit_file")!;
    const runtime = { toolCall: { id: "tc_ws" }, state: {}, config: {}, context: {}, store: null, writer: null };

    // 1. 复现用户的 /workspace grep 入参：必须映射为 / 且不返回 ENOENT
    const grepRes = await grepTool.invoke(
      {
        path: "/workspace",
        pattern: "memory_content|botMemory|getMemoryCandidates|sa_memory_update|updateBotMemory|AGENTS\\.md",
        glob: "*.{ts,tsx,sql,md}",
        head_limit: 80,
        output_mode: "content",
        max_count: 80
      },
      runtime
    );
    const grepText =
      typeof grepRes === "string"
        ? grepRes
        : String((grepRes as { content?: unknown }).content ?? "");
    expect(grepText).toContain("/src/memory.ts:1:");

    // 2. read_file("/workspace/foo.ts") 后可以直接 edit_file("/foo.ts") 或 edit_file("/workspace/foo.ts")
    const readRes = await readTool.invoke({ file_path: "/workspace/foo.ts" }, runtime);
    expect(JSON.stringify(readRes)).toContain("alpha = 1");

    const editRes = await editTool.invoke(
      {
        file_path: "/foo.ts",
        old_string: "alpha = 1",
        new_string: "alpha = 2",
        replace_all: false
      },
      runtime
    );
    expect(String((editRes as { content?: unknown }).content)).toContain("Successfully replaced 1");
    expect(baseDriver.files.get("/foo.ts")).toContain("alpha = 2");

    // 3. 宿主机绝对路径读 -> DiffTrackerMiddleware 记录与编辑均使用规范路径 /foo.ts
    const hostAbsFile =
      process.platform === "win32" ? `${hostRoot}\\foo.ts` : `${hostRoot}/foo.ts`;
    await readTool.invoke({ file_path: hostAbsFile }, runtime);
    const recordedEvents: HarnessEvent[] = [];
    const diffMw = createDiffTrackerMiddleware(fsDriver, (ev) => recordedEvents.push(ev));
    await (diffMw as { wrapToolCall: Function }).wrapToolCall(
      {
        toolCall: {
          id: "tc_diff_edit",
          name: "edit_file",
          args: {
            file_path: "/workspace/foo.ts",
            old_string: "alpha = 2",
            new_string: "alpha = 3"
          }
        }
      },
      async () =>
        editTool.invoke(
          {
            file_path: "/workspace/foo.ts",
            old_string: "alpha = 2",
            new_string: "alpha = 3",
            replace_all: false
          },
          runtime
        )
    );
    expect(recordedEvents).toHaveLength(1);
    expect(recordedEvents[0]?.type).toBe("diff.recorded");
    if (recordedEvents[0]?.type === "diff.recorded") {
      expect(recordedEvents[0].diff.filePath).toBe("/foo.ts");
      expect(recordedEvents[0].diff.afterContent).toContain("alpha = 3");
    }

    // 4. plan 模式下，工作区外路径（如 /C:/Windows/evil.txt）与非 /plans/** 路径仍被权限拦截
    const planMw = createEnhancedFilesystemMiddleware({
      backend: composite,
      permissions: [
        { operations: ["write"], paths: ["/plans/**"], mode: "allow" },
        { operations: ["write"], paths: ["/**"], mode: "deny" }
      ]
    });
    const planWrite = (planMw.tools ?? []).find((t) => t.name === "write_file")!;
    const blockedOutside = await planWrite.invoke(
      { file_path: "C:\\Windows\\evil.txt", content: "bad" },
      runtime
    );
    expect(String((blockedOutside as { content?: unknown }).content)).toContain("permission denied");

    const blockedRoot = await planWrite.invoke(
      { file_path: "/workspace/src/blocked.ts", content: "bad" },
      runtime
    );
    expect(String((blockedRoot as { content?: unknown }).content)).toContain("permission denied");

    const allowedPlan = await planWrite.invoke(
      { file_path: "/plans/design.md", content: "# Plan" },
      runtime
    );
    expect(String((allowedPlan as { content?: unknown }).content)).toContain("Successfully wrote");
  });

  it("并行运行会话期间创建或挂载其他工作目录会话不会终止、污染运行中会话的文件系统或清空读追踪状态", async () => {
    const baseDriver = createInMemoryDriver();
    const filesByRoot = new Map<string, Map<string, string>>([
      ["/workspace-a", new Map<string, string>([["/target.txt", "before\n"]])],
      ["/workspace-b", new Map<string, string>([["/target.txt", "other-b\n"]])]
    ]);

    const makeFsForRoot = (initialRoot: string): IFileSystemDriver => {
      let currentRoot = initialRoot;
      const getBucket = () => {
        let bucket = filesByRoot.get(currentRoot);
        if (!bucket) {
          bucket = new Map<string, string>();
          filesByRoot.set(currentRoot, bucket);
        }
        return bucket;
      };
      const fsDriver: IFileSystemDriver = {
        id: `mem-fs:${initialRoot}`,
        getRootPath: () => currentRoot,
        setRootPath: async (nextRoot) => {
          currentRoot = nextRoot;
        },
        withRootPath: (nextRoot) => makeFsForRoot(nextRoot),
        lsInfo: async () =>
          Array.from(getBucket().entries()).map(([p, v]) => ({
            path: p,
            name: p.split("/").pop() ?? p,
            isDir: false,
            size: v.length
          })),
        read: async (filePath) => {
          const v = getBucket().get(filePath);
          if (v === undefined) throw new Error(`File not found: ${filePath}`);
          return v;
        },
        readRaw: async (filePath) => {
          const v = getBucket().get(filePath);
          if (v === undefined) throw new Error(`File not found: ${filePath}`);
          const now = new Date().toISOString();
          return { content: v.split("\n"), createdAt: now, modifiedAt: now };
        },
        write: async (filePath, content) => {
          getBucket().set(filePath, content);
          return { path: filePath };
        },
        edit: async (filePath, oldStr, newStr) => {
          const cur = getBucket().get(filePath);
          if (cur === undefined) return { error: `File not found: ${filePath}` };
          if (!cur.includes(oldStr)) return { error: `String not found in ${filePath}` };
          getBucket().set(filePath, cur.replace(oldStr, newStr));
          return { path: filePath, occurrences: 1 };
        },
        globInfo: async () => [],
        grepRaw: async () => [],
        tree: async () => [],
        exists: async (filePath) => getBucket().has(filePath),
        delete: async (filePath) => {
          getBucket().delete(filePath);
          return { path: filePath };
        }
      };
      return fsDriver;
    };

    const driver: IHarnessDriver = {
      ...baseDriver,
      fs: makeFsForRoot("/workspace-a")
    };

    let releaseS1AfterRead!: () => void;
    const s1WaitForMountAndS2 = new Promise<void>((resolve) => {
      releaseS1AfterRead = resolve;
    });
    let notifyS1ReadCompleted!: () => void;
    const s1ReadCompleted = new Promise<void>((resolve) => {
      notifyS1ReadCompleted = resolve;
    });

    const sseResponse = (chunks: unknown[]) =>
      new Response(
        `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`,
        { status: 200, headers: { "Content-Type": "text/event-stream" } }
      );

    let s1Step = 0;
    let s2Step = 0;
    const mockOpenAiFetch = vi.fn(async (_input: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        messages?: Array<{ role?: string; content?: unknown }>;
      };
      const allText = JSON.stringify(body.messages ?? []);
      const isTask1 = allText.includes("PARALLEL_TASK_1");

      if (isTask1) {
        s1Step += 1;
        if (s1Step === 1) {
          return sseResponse([
            {
              id: "c1",
              object: "chat.completion.chunk",
              choices: [
                {
                  index: 0,
                  delta: {
                    role: "assistant",
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_s1_read",
                        type: "function",
                        function: {
                          name: "read_file",
                          arguments: JSON.stringify({ file_path: "/target.txt" })
                        }
                      }
                    ]
                  },
                  finish_reason: null
                }
              ]
            },
            { id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }
          ]);
        }
        if (s1Step === 2) {
          // 通知测试：S1 已完成 read_file 并暂停在编辑前，等待并发 mountWorkspace + 创建并运行 S2
          notifyS1ReadCompleted();
          await s1WaitForMountAndS2;
          return sseResponse([
            {
              id: "c2",
              object: "chat.completion.chunk",
              choices: [
                {
                  index: 0,
                  delta: {
                    role: "assistant",
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_s1_edit",
                        type: "function",
                        function: {
                          name: "edit_file",
                          arguments: JSON.stringify({
                            file_path: "/target.txt",
                            old_string: "before",
                            new_string: "after-s1"
                          })
                        }
                      }
                    ]
                  },
                  finish_reason: null
                }
              ]
            },
            { id: "c2", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }
          ]);
        }
        return sseResponse([
          {
            id: "c3",
            object: "chat.completion.chunk",
            choices: [{ index: 0, delta: { role: "assistant", content: "S1 completed cleanly" }, finish_reason: null }]
          },
          { id: "c3", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }
        ]);
      }

      s2Step += 1;
      if (s2Step === 1) {
        return sseResponse([
          {
            id: "c4",
            object: "chat.completion.chunk",
            choices: [
              {
                index: 0,
                delta: {
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_s2_write",
                      type: "function",
                      function: {
                        name: "write_file",
                        arguments: JSON.stringify({ file_path: "/s2.txt", content: "from-s2" })
                      }
                    }
                  ]
                },
                finish_reason: null
              }
            ]
          },
          { id: "c4", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }
        ]);
      }
      return sseResponse([
        {
          id: "c5",
          object: "chat.completion.chunk",
          choices: [{ index: 0, delta: { role: "assistant", content: "S2 completed cleanly" }, finish_reason: null }]
        },
        { id: "c5", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }
      ]);
    });

    const engine = new HarnessEngine({
      driver,
      modelFactoryOptions: { fetchImpl: mockOpenAiFetch as unknown as typeof fetch }
    });
    await engine.updateSettings({
      activeModelId: "m-parallel-openai",
      providers: [
        {
          id: "p-parallel-openai",
          name: "OpenAI Parallel",
          type: "openai",
          baseUrl: "http://127.0.0.1:19999/v1",
          apiKey: "sk-test-parallel",
          enabled: true
        }
      ],
      models: [
        {
          id: "m-parallel-openai",
          providerId: "p-parallel-openai",
          provider: "openai",
          model: "gpt-4o-mini",
          label: "Parallel Test Model",
          enabled: true,
          reasoningEffort: "off",
          contextWindowTokens: 128_000,
          maxOutputTokens: 4096,
          temperature: 0,
          fallbackModels: []
        }
      ]
    });

    const s1 = await engine.createSession({ title: "S1", workspaceRoot: "/workspace-a" });
    await engine.sendMessage({ sessionId: s1.id, content: "PARALLEL_TASK_1" });
    await s1ReadCompleted;

    // S1 运行中：模拟桌面端新建对话并挂载/切换至另一目录创建并运行 S2
    await engine.mountWorkspace(undefined, "/workspace-b");
    const s2 = await engine.createSession({ title: "S2", workspaceRoot: "/workspace-b" });
    await engine.sendMessage({ sessionId: s2.id, content: "PARALLEL_TASK_2" });

    // 放行 S1 的 edit_file，并等待 S1/S2 并行完成
    releaseS1AfterRead();
    const finalS1 = await waitForStatus(engine, s1.id, "idle", 8000);
    const finalS2 = await waitForStatus(engine, s2.id, "idle", 8000);
    expect(finalS1.status).toBe("idle");
    expect(finalS2.status).toBe("idle");

    expect(filesByRoot.get("/workspace-a")?.get("/target.txt")).toBe("after-s1\n");
    expect(filesByRoot.get("/workspace-a")?.has("/s2.txt")).toBe(false);
    expect(filesByRoot.get("/workspace-b")?.get("/target.txt")).toBe("other-b\n");
    expect(filesByRoot.get("/workspace-b")?.get("/s2.txt")).toBe("from-s2");
  });
});
