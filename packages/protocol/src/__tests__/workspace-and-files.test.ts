import { describe, expect, it } from "vitest";
import {
  DEFAULT_WORKTREE_BRANCH_PREFIX,
  EnvironmentInfoSchema,
  HarnessSettingsPatchSchema,
  normalizeHarnessSettings,
  ProviderConfigSchema,
  RpcMethodSchemas,
  SessionSummarySchema,
  SessionWorktreeInfoSchema,
  SessionWorktreeStatusSchema,
  normalizeWorktreeBranchPrefix,
  validateWorktreeBranchPrefix,
  WorktreePreferencesPatchSchema,
  WorktreePreferencesSchema,
  inferBinaryMimeTypeFromFilename,
  inferImageMimeTypeFromFilename,
  inferMimeTypeFromFilename,
  inferPreviewableImageMimeTypeFromFilename,
  inferPreviewFileKindFromFilename,
  inferWorkspaceReadMimeType,
  isMarkdownFilename,
  isPreviewableImageMimeType,
  resolveAttachmentMimeAndKind,
  resolveDownloadFileName,
  resolveEffectiveFileMimeType,
  WorkspaceFilePreviewResultSchema,
  XLSX_MIME_TYPE
} from "../index.js";

describe("protocol workspace, git worktree & file MIME schemas", () => {
  it("validates workspace.writeFile RPC params and ProviderConfig apiKeyEnv without plaintext apiKey", () => {
    const parsedWrite = RpcMethodSchemas["workspace.writeFile"].params.parse({
      path: "scripts/hello.py",
      content: "print('hello')"
    });
    expect(parsedWrite).toEqual({
      path: "scripts/hello.py",
      content: "print('hello')"
    });
    expect(() =>
      RpcMethodSchemas["workspace.writeFile"].params.parse({ path: "   ", content: "x" })
    ).toThrow();

    const envProvider = ProviderConfigSchema.parse({
      id: "prov-env-1",
      name: "Local Env OpenAI",
      type: "openai",
      apiKeyEnv: "OPENAI_API_KEY",
      scope: "local",
      managed: false
    });
    expect(envProvider.apiKey).toBeUndefined();
    expect(envProvider.apiKeyEnv).toBe("OPENAI_API_KEY");
  });

  it("validates Git Worktree branch prefixes, worktreePreferences patch semantics, legacy migration, and worktree RPC schemas (#105)", () => {
    expect(DEFAULT_WORKTREE_BRANCH_PREFIX).toBe("th/");
    expect(normalizeWorktreeBranchPrefix("feat")).toBe("feat/");
    expect(normalizeWorktreeBranchPrefix("  work/sub// ")).toBe("work/sub/");
    expect(normalizeWorktreeBranchPrefix("")).toBe("th/");

    expect(validateWorktreeBranchPrefix("feat")).toEqual({
      valid: true,
      normalized: "feat/"
    });
    for (const bad of ["../bad", ".hidden", "bad space", "bad..dot", "bad.lock/", "a".repeat(49)]) {
      expect(validateWorktreeBranchPrefix(bad).valid).toBe(false);
    }

    const defaults = normalizeHarnessSettings({});
    expect(defaults.worktreePreferences).toEqual({
      worktreeBranchPrefix: "th/",
      defaultUseWorktree: false,
      defaultAllowRemoteControl: true
    });

    // 兼容历史持久化 JSON 中的 codePreferences 自动平滑迁移为 worktreePreferences
    const migratedFromLegacy = normalizeHarnessSettings({
      codePreferences: { worktreeBranchPrefix: "legacy", defaultUseWorktree: true }
    });
    expect(migratedFromLegacy.worktreePreferences).toEqual({
      worktreeBranchPrefix: "legacy/",
      defaultUseWorktree: true,
      defaultAllowRemoteControl: true
    });
    expect((migratedFromLegacy as Record<string, unknown>).codePreferences).toBeUndefined();

    const fullPrefs = WorktreePreferencesSchema.parse({});
    expect(fullPrefs).toEqual({
      worktreeBranchPrefix: "th/",
      defaultUseWorktree: false,
      defaultAllowRemoteControl: true
    });

    // 部分更新仅修改前缀时，不可默认覆盖 defaultUseWorktree
    const partialPatch = HarnessSettingsPatchSchema.parse({
      worktreePreferences: { worktreeBranchPrefix: "code" }
    });
    expect(partialPatch.worktreePreferences).toEqual({
      worktreeBranchPrefix: "code/"
    });
    expect(partialPatch.worktreePreferences?.defaultUseWorktree).toBeUndefined();
    expect(WorktreePreferencesPatchSchema.parse({ defaultUseWorktree: true })).toEqual({
      defaultUseWorktree: true
    });

    const envInfo = EnvironmentInfoSchema.parse({
      hostLabel: "This computer",
      mode: "local",
      platform: "win32",
      workspaceRoots: ["/repo"],
      activeRoot: "/repo",
      isGitRepo: true,
      gitRepoRoot: "/repo",
      gitBranch: "main"
    });
    expect(envInfo.isGitRepo).toBe(true);
    expect(envInfo.gitRepoRoot).toBe("/repo");

    const worktreeMeta = SessionWorktreeInfoSchema.parse({
      path: "/worktrees/issue-105",
      branch: "th/session-abc",
      repoRoot: "/repo",
      baseBranch: "main"
    });
    const wtSession = SessionSummarySchema.parse({
      id: "sess_wt_1",
      title: "Worktree Session",
      status: "idle",
      workspaceRoot: worktreeMeta.path,
      worktree: worktreeMeta,
      createdAt: "2026-11-27T00:00:00.000Z",
      updatedAt: "2026-11-27T00:00:00.000Z"
    });
    expect(wtSession.worktree?.branch).toBe("th/session-abc");

    const createReq = RpcMethodSchemas["session.create"].params.parse({
      useWorktree: true,
      worktreeBranch: "feat/custom"
    });
    expect(createReq.useWorktree).toBe(true);

    const statusRes = SessionWorktreeStatusSchema.parse({
      hasWorktree: true,
      existsOnDisk: true,
      path: worktreeMeta.path,
      branch: worktreeMeta.branch,
      repoRoot: worktreeMeta.repoRoot,
      baseBranch: "main",
      dirty: true,
      dirtyCount: 2,
      unmergedCommits: 1,
      mergeCommand: "git checkout main && git merge --no-ff th/session-abc"
    });
    expect(statusRes.dirtyCount).toBe(2);

    const deleteParams = RpcMethodSchemas["session.delete"].params.parse({
      sessionId: "sess_wt_1",
      removeWorktree: true,
      forceRemoveWorktree: true,
      deleteWorktreeBranch: true
    });
    expect(deleteParams.forceRemoveWorktree).toBe(true);
    expect(
      RpcMethodSchemas["session.cleanupWorktree"].params.parse({
        sessionId: "sess_wt_1",
        force: false,
        deleteBranch: false
      })
    ).toEqual({
      sessionId: "sess_wt_1",
      force: false,
      deleteBranch: false
    });
    expect(
      RpcMethodSchemas["workspace.writeFile"].params.parse({
        sessionId: "sess_wt_1",
        path: "a.ts",
        content: "x"
      }).sessionId
    ).toBe("sess_wt_1");
  });

  it("validates workspace.gitBranches and workspace.checkoutBranch RPC schemas", () => {
    const listParams = RpcMethodSchemas["workspace.gitBranches"].params.parse({
      sessionId: "sess_git_1"
    });
    expect(listParams?.sessionId).toBe("sess_git_1");
    expect(RpcMethodSchemas["workspace.gitBranches"].params.parse(undefined)).toBeUndefined();

    const listResult = RpcMethodSchemas["workspace.gitBranches"].result.parse({
      isGitRepo: true,
      currentBranch: "main",
      branches: [
        { name: "main", current: true },
        { name: "feat/ui", current: false }
      ]
    });
    expect(listResult.branches).toHaveLength(2);
    expect(listResult.branches[0]?.current).toBe(true);

    const checkoutParams = RpcMethodSchemas["workspace.checkoutBranch"].params.parse({
      sessionId: "sess_git_1",
      branch: "  feat/ui  "
    });
    expect(checkoutParams.branch).toBe("feat/ui");

    expect(() =>
      RpcMethodSchemas["workspace.checkoutBranch"].params.parse({
        branch: "   "
      })
    ).toThrow();
  });

  it("infers image and file MIME types and resolves attachment kind (#176)", () => {
    expect(inferImageMimeTypeFromFilename("photo.PNG")).toBe("image/png");
    expect(inferImageMimeTypeFromFilename("avatar.jpg")).toBe("image/jpeg");
    expect(inferImageMimeTypeFromFilename("cover.JPEG")).toBe("image/jpeg");
    expect(inferImageMimeTypeFromFilename("anim.gif")).toBe("image/gif");
    expect(inferImageMimeTypeFromFilename("hero.webp")).toBe("image/webp");
    expect(inferImageMimeTypeFromFilename("notes.md")).toBeUndefined();

    expect(inferMimeTypeFromFilename("diagram.png")).toBe("image/png");
    expect(inferMimeTypeFromFilename("spec.pdf")).toBe("application/pdf");
    expect(inferMimeTypeFromFilename("readme.md")).toBe("text/markdown");
    expect(inferMimeTypeFromFilename("archive.bin")).toBe("application/octet-stream");

    expect(resolveAttachmentMimeAndKind("shot.png")).toEqual({
      kind: "image",
      mimeType: "image/png"
    });
    expect(resolveAttachmentMimeAndKind("shot.JPG", "application/octet-stream")).toEqual({
      kind: "image",
      mimeType: "image/jpeg"
    });
    expect(resolveAttachmentMimeAndKind("web-custom.png", "image/webp")).toEqual({
      kind: "image",
      mimeType: "image/webp"
    });
    expect(resolveAttachmentMimeAndKind("report.pdf")).toEqual({
      kind: "file"
    });
    expect(resolveAttachmentMimeAndKind("report.pdf", "application/pdf")).toEqual({
      kind: "file",
      mimeType: "application/pdf"
    });
  });

  it("classifies binary vs text workspace MIME types safely (#175)", () => {
    expect(inferBinaryMimeTypeFromFilename("photo.PNG")).toBe("image/png");
    expect(inferBinaryMimeTypeFromFilename("manual.PDF")).toBe("application/pdf");
    expect(inferBinaryMimeTypeFromFilename("bundle.zip")).toBe("application/zip");
    expect(inferBinaryMimeTypeFromFilename("sheet.xlsx")).toBe(
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    );
    expect(inferBinaryMimeTypeFromFilename("clip.mp4")).toBe("video/mp4");
    expect(inferBinaryMimeTypeFromFilename("voice.mp3")).toBe("audio/mpeg");
    expect(inferBinaryMimeTypeFromFilename("notes.md")).toBeUndefined();
    expect(inferBinaryMimeTypeFromFilename("data.json")).toBeUndefined();
    expect(inferBinaryMimeTypeFromFilename("app.ts")).toBeUndefined();
    expect(inferBinaryMimeTypeFromFilename("Dockerfile")).toBeUndefined();

    expect(inferWorkspaceReadMimeType("diagram.png")).toBe("image/png");
    expect(inferWorkspaceReadMimeType("manual.pdf")).toBe("application/pdf");
    expect(inferWorkspaceReadMimeType("archive.zip")).toBe("application/zip");
    expect(inferWorkspaceReadMimeType("notes.md")).toBe("text/markdown");
    expect(inferWorkspaceReadMimeType("data.json")).toBe("application/json");
    expect(inferWorkspaceReadMimeType("vector.svg")).toBe("image/svg+xml");
    expect(inferWorkspaceReadMimeType("config.yaml")).toBe("text/plain");
    expect(inferWorkspaceReadMimeType("Dockerfile")).toBe("text/plain");

    expect(inferMimeTypeFromFilename("bundle.zip")).toBe("application/zip");
    expect(inferMimeTypeFromFilename("archive.bin")).toBe("application/octet-stream");
  });

  it("classifies previewable images, markdown/text, and unsupported files and validates workspace.previewFile (#179)", () => {
    expect(inferPreviewableImageMimeTypeFromFilename("shot.PNG")).toBe("image/png");
    expect(inferPreviewableImageMimeTypeFromFilename("icon.svg")).toBe("image/svg+xml");
    expect(inferPreviewableImageMimeTypeFromFilename("favicon.ico")).toBe("image/x-icon");
    expect(inferPreviewableImageMimeTypeFromFilename("manual.pdf")).toBeUndefined();

    expect(isPreviewableImageMimeType("image/png")).toBe(true);
    expect(isPreviewableImageMimeType("image/svg+xml; charset=utf-8")).toBe(true);
    expect(isPreviewableImageMimeType("application/pdf")).toBe(false);

    expect(isMarkdownFilename("README.MD")).toBe(true);
    expect(isMarkdownFilename("notes.mdx")).toBe(true);
    expect(isMarkdownFilename("unknown-ext", "text/markdown")).toBe(true);
    expect(isMarkdownFilename("app.ts", "text/plain")).toBe(false);

    expect(inferPreviewFileKindFromFilename("photo.webp")).toBe("image");
    expect(inferPreviewFileKindFromFilename("diagram.svg")).toBe("image");
    expect(inferPreviewFileKindFromFilename("report.pdf")).toBe("unsupported");
    expect(inferPreviewFileKindFromFilename("sheet.xlsx")).toBe("spreadsheet");
    expect(inferPreviewFileKindFromFilename("legacy.xls")).toBe("unsupported");
    expect(
      inferPreviewFileKindFromFilename(
        "blob",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
      )
    ).toBe("spreadsheet");
    expect(inferPreviewFileKindFromFilename("archive.zip")).toBe("unsupported");
    expect(inferPreviewFileKindFromFilename("clip.mp4")).toBe("unsupported");
    expect(inferPreviewFileKindFromFilename("notes.md")).toBe("text");
    expect(inferPreviewFileKindFromFilename("index.ts")).toBe("text");
    expect(inferPreviewFileKindFromFilename("config.json")).toBe("text");
    expect(inferPreviewFileKindFromFilename("blob", "application/pdf")).toBe("unsupported");

    const parsedParams = RpcMethodSchemas["workspace.previewFile"].params.parse({
      sessionId: "sess-179",
      path: "/.tracking-harness/uploads/shot.png",
      maxLines: 200,
      maxBytes: 1024 * 1024
    });
    expect(parsedParams.path).toBe("/.tracking-harness/uploads/shot.png");

    expect(() =>
      RpcMethodSchemas["workspace.previewFile"].params.parse({ path: "   " })
    ).toThrow();

    const parsedResult = WorkspaceFilePreviewResultSchema.parse({
      path: "/.tracking-harness/uploads/shot.png",
      name: "shot.png",
      kind: "image",
      mimeType: "image/png",
      sizeBytes: 68,
      contentBase64: "AAAA"
    });
    expect(parsedResult.kind).toBe("image");

    const parsedSpreadsheet = WorkspaceFilePreviewResultSchema.parse({
      path: "/reports/q4.xlsx",
      name: "q4.xlsx",
      kind: "spreadsheet",
      mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      sizeBytes: 4096,
      truncated: false,
      spreadsheet: {
        totalSheets: 1,
        sheets: [
          {
            name: "汇总",
            rows: [
              ["指标", "数值"],
              ["收入", "100"]
            ],
            totalRows: 2,
            totalCols: 2,
            merges: [{ startRow: 0, startCol: 0, endRow: 0, endCol: 1 }]
          }
        ]
      }
    });
    expect(parsedSpreadsheet.kind).toBe("spreadsheet");
    expect(parsedSpreadsheet.spreadsheet?.sheets[0]?.name).toBe("汇总");
  });

  it("prevents OOXML/Office files from falling back to application/zip or losing file extensions on download", () => {
    expect(resolveEffectiveFileMimeType("sales.xlsx", "application/zip")).toBe(XLSX_MIME_TYPE);
    expect(
      resolveEffectiveFileMimeType("sales.xlsx", "application/x-zip-compressed", XLSX_MIME_TYPE)
    ).toBe(XLSX_MIME_TYPE);
    expect(resolveEffectiveFileMimeType("sales.xlsx", "application/octet-stream")).toBe(
      XLSX_MIME_TYPE
    );
    expect(resolveEffectiveFileMimeType("legacy.xls", "application/octet-stream")).toBe(
      "application/vnd.ms-excel"
    );
    expect(resolveEffectiveFileMimeType("proposal.docx", "application/zip")).toBe(
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    );
    expect(resolveEffectiveFileMimeType("slides.pptx", "application/zip")).toBe(
      "application/vnd.openxmlformats-officedocument.presentationml.presentation"
    );
    expect(resolveEffectiveFileMimeType("sheet.ods", "application/zip")).toBe(
      "application/vnd.oasis.opendocument.spreadsheet"
    );
    expect(resolveEffectiveFileMimeType("archive.zip", "application/zip")).toBe("application/zip");
    expect(resolveEffectiveFileMimeType("mystery-blob", "application/zip")).toBe("application/zip");
    expect(resolveEffectiveFileMimeType("photo.png", "image/jpeg")).toBe("image/jpeg");

    expect(resolveAttachmentMimeAndKind("sales.xlsx", "application/zip")).toEqual({
      kind: "file",
      mimeType: XLSX_MIME_TYPE
    });

    expect(
      resolveDownloadFileName({
        name: "2026年销售统计表",
        fallbackName: "sales.xlsx",
        path: "/reports/sales.xlsx",
        mimeType: XLSX_MIME_TYPE
      })
    ).toBe("2026年销售统计表.xlsx");
    expect(
      resolveDownloadFileName({
        name: "v1.2 季度汇总",
        path: "/work/task-1/q1_summary.xlsx"
      })
    ).toBe("v1.2 季度汇总.xlsx");
    expect(
      resolveDownloadFileName({
        name: "Q1/Q2:报表",
        path: "/reports/q1.xlsx"
      })
    ).toBe("Q1_Q2_报表.xlsx");
    expect(
      resolveDownloadFileName({
        name: "SALES.XLSX",
        path: "/reports/sales.xlsx"
      })
    ).toBe("SALES.XLSX");
    expect(
      resolveDownloadFileName({
        name: "预算表",
        path: "/chat-attachments/att_123456",
        mimeType: XLSX_MIME_TYPE
      })
    ).toBe("预算表.xlsx");
    expect(
      resolveDownloadFileName({
        name: "README",
        path: "/README",
        mimeType: "text/plain"
      })
    ).toBe("README");
  });
});
