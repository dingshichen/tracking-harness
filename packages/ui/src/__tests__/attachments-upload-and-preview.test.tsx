// @vitest-environment happy-dom
import path from "node:path";
import {
  act,
  cleanup,
  render,
  screen,
  fireEvent,
  waitFor,
  within
} from "@testing-library/react";
import {
  afterEach,
  describe,
  expect,
  it,
  vi
} from "vitest";
import type { HarnessSettings, SessionSummary } from "@tracking-harness/protocol";
import { createBrowserPlatformBridge } from "../bridge/platform-bridge.js";
import { WorkbenchLayout } from "../components/WorkbenchLayout.js";
import { ContextMenuProvider } from "../components/ContextMenu.js";
import { FileTreePane } from "../components/FileTreePane.js";
import { FilePreviewModal } from "../components/FilePreviewModal.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { HarnessRpcClient } from "../client/harness-client.js";
import { arrayBufferToBase64 } from "../utils/file-encoding.js";
import {
  MAX_ATTACHMENT_UPLOAD_BYTES,
  extractFilesFromClipboardData,
  extractFilesFromDataTransfer,
  formatUploadFailureReason,
  hasDraggableFiles,
  prepareBrowserFileForUpload,
  preparePickedLocalFileForUpload,
  prepareWorkspaceFileForUpload,
  resolveBrowserUploadFileName,
  shouldPreventPasteDefault
} from "../utils/attachment-upload.js";
import {
  getComposerInputValue,
  REAL_INIT,
  REAL_SHOW_TOAST,
  registerUiWorkbenchHooks,
  setComposerInputValue
} from "./helpers/ui-test-helpers.js";

registerUiWorkbenchHooks();

describe("packages/ui Composer 大文件上传编码与目录挂载容错 (#60)", () => {
  const realClient = useHarnessStore.getState().client;
  const realMountFolder = useHarnessStore.getState().mountFolder;

  afterEach(() => {
    cleanup();
    useHarnessStore.setState({
      client: realClient,
      init: REAL_INIT,
      mountFolder: realMountFolder,
      showToast: REAL_SHOW_TOAST,
      pendingAttachments: [],
      toastMessage: null,
      sessions: [],
      activeSessionId: null,
      settings: null
    });
    vi.restoreAllMocks();
  });

  it("arrayBufferToBase64 安全分块编码空数组、>=256KB 与 1MB 全字节二进制不发生栈溢出", () => {
    expect(arrayBufferToBase64(new ArrayBuffer(0))).toBe("");

    for (const size of [260 * 1024, 1024 * 1024]) {
      const bytes = new Uint8Array(size);
      for (let i = 0; i < bytes.length; i += 1) {
        bytes[i] = i & 0xff;
      }
      const encoded = arrayBufferToBase64(bytes.buffer);
      expect(encoded).toBe(Buffer.from(bytes).toString("base64"));
    }
  });

  it(">=256KB 二进制文件经 handleBrowserFileChange 正常编码并展示非侵入式上传加载态", async () => {
    const size = 260 * 1024;
    const rawBytes = new Uint8Array(size);
    for (let i = 0; i < size; i += 1) {
      rawBytes[i] = (i * 13 + 7) & 0xff;
    }

    let resolveUpload!: (att: {
      id: string;
      kind: "image";
      name: string;
      path: string;
      mimeType?: string;
      sizeBytes?: number;
    }) => void;
    const uploadFile = vi.fn(
      (_input: { name: string; contentBase64: string; mimeType?: string }) =>
        new Promise<{
          id: string;
          kind: "image";
          name: string;
          path: string;
          mimeType?: string;
          sizeBytes?: number;
        }>((resolve) => {
          resolveUpload = resolve;
        })
    );

    useHarnessStore.setState({
      client: {
        call: vi.fn(async () => ({})),
        subscribe: vi.fn(() => () => {}),
        uploadFile
      } as never,
      init: vi.fn(async () => {}),
      connected: true,
      pendingAttachments: [],
      sessions: [
        {
          id: "sess-upload-big",
          title: "Large Upload",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/repo",
          lastSeq: 0,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }
      ],
      activeSessionId: "sess-upload-big"
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    const fileInput = screen.getByLabelText("上传文件或图片") as HTMLInputElement;
    const bigFile = new File([rawBytes], "large-screenshot.png", { type: "image/png" });
    Object.defineProperty(bigFile, "arrayBuffer", {
      value: async () => rawBytes.buffer
    });

    fireEvent.change(fileInput, { target: { files: [bigFile] } });

    const loadingBadge = await screen.findByTestId("composer-upload-loading");
    expect(loadingBadge.textContent).toContain("正在上传文件...");
    await waitFor(() => {
      expect(uploadFile).toHaveBeenCalledTimes(1);
    });

    const callArg = uploadFile.mock.calls[0]?.[0];
    expect(callArg?.name).toBe("large-screenshot.png");
    expect(callArg?.mimeType).toBe("image/png");
    expect(callArg?.contentBase64).toBe(Buffer.from(rawBytes).toString("base64"));

    await act(async () => {
      resolveUpload({
        id: "att-big-1",
        kind: "image",
        name: "large-screenshot.png",
        path: "/.tracking-harness/uploads/large-screenshot.png",
        mimeType: "image/png",
        sizeBytes: size
      });
    });

    await waitFor(() => {
      expect(screen.queryByTestId("composer-upload-loading")).toBeNull();
    });
    const bar = screen.getByTestId("composer-attachments-bar");
    expect(within(bar).getByText("large-screenshot.png")).toBeTruthy();
    expect(useHarnessStore.getState().pendingAttachments).toHaveLength(1);
    expect(fileInput.value).toBe("");
  });

  it("单个文件编码或 uploadFile 失败时展示行内错误且不阻断同批次其余文件或产生 unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);

    const uploadFile = vi.fn(async (input: { name: string }) => {
      if (input.name === "broken-upload.png") {
        throw new Error("Upload failed (413): Payload Too Large");
      }
      return {
        id: "att-ok-1",
        kind: "file" as const,
        name: input.name,
        path: `/.tracking-harness/uploads/${input.name}`
      };
    });

    useHarnessStore.setState({
      client: {
        call: vi.fn(async () => ({})),
        subscribe: vi.fn(() => () => {}),
        uploadFile
      } as never,
      init: vi.fn(async () => {}),
      connected: true,
      pendingAttachments: [],
      sessions: [
        {
          id: "sess-upload-err",
          title: "Upload Error Handling",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/repo",
          lastSeq: 0,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }
      ],
      activeSessionId: "sess-upload-err"
    });

    try {
      const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
      render(<WorkbenchLayout platformBridge={bridge} />);

      const fileInput = screen.getByLabelText("上传文件或图片") as HTMLInputElement;
      const badReadFile = new File([new Uint8Array([1, 2])], "unreadable.bin", {
        type: "application/octet-stream"
      });
      Object.defineProperty(badReadFile, "arrayBuffer", {
        value: async () => {
          throw new Error("Disk read failed");
        }
      });

      const failedRpcBytes = new Uint8Array([3, 4, 5]);
      const failedRpcFile = new File([failedRpcBytes], "broken-upload.png", { type: "image/png" });
      Object.defineProperty(failedRpcFile, "arrayBuffer", {
        value: async () => failedRpcBytes.buffer
      });

      const okBytes = new Uint8Array([65, 66, 67]);
      const okFile = new File([okBytes], "notes.txt", { type: "text/plain" });
      Object.defineProperty(okFile, "arrayBuffer", {
        value: async () => okBytes.buffer
      });

      fireEvent.change(fileInput, {
        target: { files: [badReadFile, failedRpcFile, okFile] }
      });

      const errAlert = await screen.findByTestId("composer-upload-error");
      expect(errAlert.getAttribute("role")).toBe("alert");
      expect(errAlert.textContent).toContain("unreadable.bin");
      expect(errAlert.textContent).toContain("Disk read failed");
      expect(errAlert.textContent).toContain("broken-upload.png");
      expect(errAlert.textContent).toContain("Payload Too Large");

      await waitFor(() => {
        expect(useHarnessStore.getState().pendingAttachments).toHaveLength(1);
      });
      expect(useHarnessStore.getState().pendingAttachments[0]?.name).toBe("notes.txt");
      expect(screen.queryByTestId("composer-upload-loading")).toBeNull();

      fireEvent.click(screen.getByRole("button", { name: "关闭上传错误提示" }));
      expect(screen.queryByTestId("composer-upload-error")).toBeNull();
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("目录挂载条支持自动聚焦、IME 保护的 Enter 提交、防重提交、失败保留输入与 Escape 收起", async () => {
    let rejectPendingMount!: (err: Error) => void;
    let resolveSuccessMount!: () => void;
    let callCount = 0;
    const mountFolder = vi.fn((_path: string) => {
      callCount += 1;
      if (callCount === 1) {
        return new Promise<void>((_resolve, reject) => {
          rejectPendingMount = reject;
        });
      }
      return new Promise<void>((resolve) => {
        resolveSuccessMount = resolve;
      });
    });

    useHarnessStore.setState({
      client: {
        call: vi.fn(async () => ({})),
        subscribe: vi.fn(() => () => {}),
        uploadFile: vi.fn()
      } as never,
      init: vi.fn(async () => {}),
      connected: true,
      mountFolder,
      showToast: REAL_SHOW_TOAST,
      sessions: [
        {
          id: "sess-mount-60",
          title: "Mount Flow",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/repo",
          lastSeq: 0,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }
      ],
      activeSessionId: "sess-mount-60"
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    // 1. 通过 + -> Add folder 打开目录挂载条并自动聚焦输入框
    fireEvent.click(screen.getByRole("button", { name: "添加上下文" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "添加文件夹" }));

    const folderInput = screen.getByLabelText("工作区目录路径") as HTMLInputElement;
    expect(document.activeElement).toBe(folderInput);

    // 2. IME 组合态按 Enter 不提交
    fireEvent.change(folderInput, { target: { value: "/invalid/workspace/path" } });
    fireEvent.keyDown(folderInput, { key: "Enter", isComposing: true });
    expect(mountFolder).not.toHaveBeenCalled();

    // 3. 正常按 Enter 提交；加载期间禁用重复提交
    fireEvent.keyDown(folderInput, { key: "Enter" });
    expect(mountFolder).toHaveBeenCalledTimes(1);
    expect(mountFolder).toHaveBeenCalledWith("/invalid/workspace/path");

    const mountBtn = screen.getByRole("button", { name: "正在挂载..." }) as HTMLButtonElement;
    expect(mountBtn.disabled).toBe(true);
    fireEvent.click(mountBtn);
    fireEvent.keyDown(folderInput, { key: "Enter" });
    expect(mountFolder).toHaveBeenCalledTimes(1);

    // 4. RPC 失败后保留输入条、保留路径并在条内展示 role="alert" 错误信息
    await act(async () => {
      rejectPendingMount(new Error("ENOENT: no such file or directory"));
    });

    const errAlert = await screen.findByTestId("folder-mount-error");
    expect(errAlert.getAttribute("role")).toBe("alert");
    expect(errAlert.textContent).toContain("ENOENT: no such file or directory");
    expect(screen.getByTestId("folder-mount-bar")).toBeTruthy();
    expect(folderInput.value).toBe("/invalid/workspace/path");
    expect(document.activeElement).toBe(folderInput);

    // 5. 按 Escape 收起目录挂载条并归还焦点到主输入框
    fireEvent.keyDown(folderInput, { key: "Escape" });
    expect(screen.queryByTestId("folder-mount-bar")).toBeNull();
    const composerTextarea = screen.getByTestId("composer-input");
    expect(document.activeElement).toBe(composerTextarea);

    // 6. 再次打开并提交有效目录，成功后关闭输入条并弹出轻提示
    fireEvent.click(screen.getByRole("button", { name: "添加上下文" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "添加文件夹" }));
    const reopenedInput = screen.getByLabelText("工作区目录路径") as HTMLInputElement;
    expect(document.activeElement).toBe(reopenedInput);
    expect(screen.queryByTestId("folder-mount-error")).toBeNull();

    fireEvent.change(reopenedInput, { target: { value: "/valid/project" } });
    fireEvent.keyDown(reopenedInput, { key: "Enter" });
    expect(mountFolder).toHaveBeenCalledTimes(2);
    expect(mountFolder).toHaveBeenLastCalledWith("/valid/project");

    await act(async () => {
      resolveSuccessMount();
    });

    await waitFor(() => {
      expect(screen.queryByTestId("folder-mount-bar")).toBeNull();
    });
    expect(useHarnessStore.getState().toastMessage?.text).toContain("/valid/project");
  });

  it("Composer 附件移除按钮与挂载目录取消按钮具备可区分的 aria-label 与 title (#43)", () => {
    const mountFolder = vi.fn(async () => {});
    const att1 = {
      id: "att-chip-1",
      name: "spec.md",
      path: "/tmp/spec.md",
      kind: "file" as const,
      mimeType: "text/markdown",
      sizeBytes: 128
    };
    const att2 = {
      id: "att-chip-2",
      name: "diagram.png",
      path: "/tmp/diagram.png",
      kind: "image" as const,
      mimeType: "image/png",
      sizeBytes: 256
    };

    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      connected: true,
      activeSessionId: "sess-a11y-43",
      activeSessionStatus: "idle",
      sessions: [
        {
          id: "sess-a11y-43",
          title: "Chip A11y Session",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/tmp/ws",
          lastSeq: 0,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }
      ],
      pendingAttachments: [att1, att2],
      mountFolder
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    // 1. 两个附件移除按钮各自具备包含文件名的可访问名称与 title，且点击只移除目标附件
    const removeSpecBtn = screen.getByRole("button", { name: "移除附件 spec.md" });
    const removeDiagramBtn = screen.getByRole("button", { name: "移除附件 diagram.png" });
    expect(removeSpecBtn.getAttribute("title")).toBe("移除附件 spec.md");
    expect(removeDiagramBtn.getAttribute("title")).toBe("移除附件 diagram.png");

    fireEvent.click(removeSpecBtn);
    expect(useHarnessStore.getState().pendingAttachments.map((a) => a.id)).toEqual(["att-chip-2"]);
    expect(screen.queryByRole("button", { name: "移除附件 spec.md" })).toBeNull();
    expect(screen.getByRole("button", { name: "移除附件 diagram.png" })).toBeTruthy();

    // 2. 打开目录挂载行后，取消按钮具备 aria-label="取消挂载文件夹" 与 title，点击后关闭输入行且不触发挂载
    fireEvent.click(screen.getByRole("button", { name: "添加上下文" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "添加文件夹" }));
    const cancelMountBtn = screen.getByRole("button", { name: "取消挂载文件夹" });
    expect(cancelMountBtn.getAttribute("title")).toBe("取消挂载文件夹 (Esc)");

    fireEvent.click(cancelMountBtn);
    expect(screen.queryByTestId("folder-mount-bar")).toBeNull();
    expect(mountFolder).not.toHaveBeenCalled();
  });

  it("HarnessRpcClient.uploadFile 在服务端返回错误响应时保留状态码与错误详情", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ message: "Request body is too large" }), {
          status: 413,
          headers: { "Content-Type": "application/json" }
        })
      )
      .mockResolvedValueOnce(new Response("Gateway timeout", { status: 504 }));

    const client = new HarnessRpcClient("http://127.0.0.1:14310");
    await expect(
      client.uploadFile({ name: "huge.png", contentBase64: "AAAA", mimeType: "image/png" })
    ).rejects.toThrow("文件上传失败 (413)：Request body is too large");

    await expect(
      client.uploadFile({ name: "retry.png", contentBase64: "AAAA", mimeType: "image/png" })
    ).rejects.toThrow("文件上传失败 (504)：Gateway timeout");
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("桌面端 pickFiles 与 pickFolder 失败时捕获异常并给出反馈且无 unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);

    const mountFolder = vi.fn(async () => {
      throw new Error("Permission denied");
    });

    useHarnessStore.setState({
      client: {
        call: vi.fn(async () => ({})),
        subscribe: vi.fn(() => () => {}),
        uploadFile: vi.fn()
      } as never,
      init: vi.fn(async () => {}),
      connected: true,
      mountFolder,
      showToast: REAL_SHOW_TOAST,
      sessions: [
        {
          id: "sess-desktop-60",
          title: "Desktop Picker Errors",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/repo",
          lastSeq: 0,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }
      ],
      activeSessionId: "sess-desktop-60"
    });

    try {
      const bridge = {
        ...createBrowserPlatformBridge({ isDesktop: true, platform: "windows" }),
        pickFiles: vi.fn(async () => {
          throw new Error("Native dialog cancelled abnormally");
        }),
        pickFolder: vi.fn(async () => "/protected/dir")
      };
      render(<WorkbenchLayout platformBridge={bridge} />);

      fireEvent.click(screen.getByRole("button", { name: "添加上下文" }));
      fireEvent.click(screen.getByRole("menuitem", { name: /添加文件或图片/ }));

      const errAlert = await screen.findByTestId("composer-upload-error");
      expect(errAlert.getAttribute("role")).toBe("alert");
      expect(errAlert.textContent).toContain("Native dialog cancelled abnormally");

      fireEvent.click(screen.getByRole("button", { name: "添加上下文" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "添加文件夹" }));

      await waitFor(() => {
        expect(mountFolder).toHaveBeenCalledWith("/protected/dir");
        expect(useHarnessStore.getState().toastMessage?.text).toContain("Permission denied");
      });
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("桌面端 pickFiles 返回图片 mimeType 时原样透传给 uploadFile 并生成 image 附件胶囊 (#176)", async () => {
    const uploadFile = vi.fn(
      async (input: { name: string; contentBase64: string; mimeType?: string }) => ({
        id: "att-desktop-img-176",
        kind: "image" as const,
        name: input.name,
        path: `/.tracking-harness/uploads/${input.name}`,
        mimeType: input.mimeType,
        sizeBytes: 12
      })
    );

    useHarnessStore.setState({
      client: {
        call: vi.fn(async () => ({})),
        subscribe: vi.fn(() => () => {}),
        uploadFile
      } as never,
      init: vi.fn(async () => {}),
      connected: true,
      sessions: [
        {
          id: "sess-desktop-176",
          title: "Desktop Picker MIME",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/repo",
          lastSeq: 0,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }
      ],
      activeSessionId: "sess-desktop-176"
    });

    const bridge = {
      ...createBrowserPlatformBridge({ isDesktop: true, platform: "windows" }),
      pickFiles: vi.fn(async () => [
        {
          name: "snapshot.png",
          path: "C:\\temp\\snapshot.png",
          mimeType: "image/png",
          contentBase64: "iVBORw0KGgo="
        }
      ])
    };
    render(<WorkbenchLayout platformBridge={bridge} />);

    fireEvent.click(screen.getByRole("button", { name: "添加上下文" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /添加文件或图片/ }));

    await waitFor(() => {
      expect(uploadFile).toHaveBeenCalledTimes(1);
    });
    expect(uploadFile).toHaveBeenCalledWith({
      name: "snapshot.png",
      contentBase64: "iVBORw0KGgo=",
      mimeType: "image/png",
      sessionId: "sess-desktop-176"
    });

    const bar = await screen.findByTestId("composer-attachments-bar");
    expect(bar.textContent).toContain("snapshot.png");
  });

  it("MCP 运行时连接失败展示脱敏中文提示并同步设置失败态，无失败时不渲染提示 (#180)", async () => {
    const now = new Date().toISOString();
    const brokenServer = {
      id: "mcp-broken-180",
      name: "故障连接器",
      transport: "streamable_http" as const,
      url: "https://mcp.example.invalid/mcp",
      enabled: true,
      toolCount: 2
    };
    const replayDetail = {
      session: {
        id: "sess-mcp-replay-180",
        title: "MCP Failure Replay",
        status: "idle" as const,
        permissionMode: "auto" as const,
        workspaceRoot: "/repo",
        lastSeq: 4,
        createdAt: now,
        updatedAt: now
      },
      events: [
        {
          seq: 1,
          sessionId: "sess-mcp-replay-180",
          runId: "run-180",
          timestamp: now,
          event: {
            type: "message.user" as const,
            messageId: "msg-u-180",
            content: "请使用 MCP",
            attachments: []
          }
        },
        {
          seq: 2,
          sessionId: "sess-mcp-replay-180",
          runId: "run-180",
          timestamp: now,
          event: {
            type: "mcp.warning" as const,
            failures: [
              {
                serverId: "mcp-broken-180",
                serverName: "故障连接器",
                transport: "streamable_http" as const,
                error: "connect ECONNREFUSED 127.0.0.1:19 ([REDACTED])"
              }
            ]
          }
        },
        {
          seq: 3,
          sessionId: "sess-mcp-replay-180",
          runId: "run-180",
          timestamp: now,
          event: {
            type: "message.completed" as const,
            messageId: "msg-a-180",
            content: "已收到请求。"
          }
        },
        {
          seq: 4,
          sessionId: "sess-mcp-replay-180",
          runId: "run-180",
          timestamp: now,
          event: {
            type: "session.status" as const,
            status: "idle" as const,
            previousStatus: "running" as const
          }
        }
      ],
      todos: [],
      diffs: [],
      artifacts: [],
      checkpoints: []
    };

    let liveListener: ((env: unknown) => void) | null = null;
    const realOpenSettings = useHarnessStore.getState().openSettings;
    const openSettingsSpy = vi.fn((...args: Parameters<typeof realOpenSettings>) =>
      realOpenSettings(...args)
    );

    try {
      useHarnessStore.setState({
        client: {
          call: vi.fn(async (method: string) => {
            if (method === "session.get") return replayDetail;
            return {};
          }),
          subscribe: vi.fn((_sid: string, _afterSeq: number, cb: (env: unknown) => void) => {
            liveListener = cb;
            return () => {
              liveListener = null;
            };
          }),
          uploadFile: vi.fn()
        } as never,
        init: vi.fn(async () => {}),
        connected: true,
        sessions: [replayDetail.session],
        activeSessionId: "sess-mcp-replay-180",
        settings: {
          activeModelId: "",
          systemInstructions: "",
          permissionMode: "auto",
          activeGatewayId: "local",
          providers: [],
          models: [],
          mcpServers: [brokenServer],
          plugins: [],
          disabledSkillIds: [],
          disabledMemoryPaths: [],
          gateways: [],
          autocompactThresholdRatio: 0.82,
          autocompactBufferRatio: 0.15,
          toolPermissionRules: { allow: [], ask: [], deny: [] },
          worktreePreferences: {
            defaultUseWorktree: false,
            worktreeBranchPrefix: "th/",
            defaultAllowRemoteControl: true
          }
        },
        openSettings: openSettingsSpy
      });

      // 1) 初始无失败时绝对不渲染 mcp-runtime-warning-card
      render(<WorkbenchLayout platformBridge={createBrowserPlatformBridge()} />);
      expect(screen.queryByTestId("mcp-runtime-warning-card")).toBeNull();

      // 2) 通过回放还原包含 mcp.warning 的会话（默认展示中文摘要，展开查看详情可见原始报错 #707）
      await useHarnessStore.getState().selectSession("sess-mcp-replay-180");
      const replayCard = await screen.findByTestId("mcp-runtime-warning-card");
      expect(replayCard.textContent).toContain("MCP 连接器「故障连接器」不可用");
      expect(replayCard.textContent).toContain("无法连接到远程服务");
      expect(replayCard.textContent).not.toContain("connect ECONNREFUSED");
      fireEvent.click(within(replayCard).getByTestId("mcp-warning-detail-toggle"));
      expect(within(replayCard).getByTestId("mcp-warning-raw-error").textContent).toContain(
        "connect ECONNREFUSED"
      );

      // 点击关闭提醒后卡片消失
      fireEvent.click(within(replayCard).getByRole("button", { name: "关闭提醒" }));
      await waitFor(() => {
        expect(screen.queryByTestId("mcp-runtime-warning-card")).toBeNull();
      });

      // 3) 实时事件到达 mcp.warning 时同时渲染卡片并更新 settings.mcpServers 失败态
      expect(liveListener).not.toBeNull();
      liveListener!({
        seq: 5,
        sessionId: "sess-mcp-replay-180",
        runId: "run-180-live",
        timestamp: now,
        event: {
          type: "mcp.warning",
          failures: [
            {
              serverId: "mcp-broken-180",
              serverName: "故障连接器",
              transport: "streamable_http",
              error: "连接超时（5000ms）。"
            }
          ]
        }
      });
      const liveCard = await screen.findByTestId("mcp-runtime-warning-card");
      expect(liveCard.textContent).toContain("连接超时（5000ms）。");
      const updatedServer = useHarnessStore
        .getState()
        .settings?.mcpServers.find((s) => s.id === "mcp-broken-180");
      expect(updatedServer?.lastTestStatus).toBe("error");
      expect(updatedServer?.lastTestError).toBe("连接超时（5000ms）。");
      expect(updatedServer?.toolCount).toBe(0);

      // 4) 点击打开设置跳转到 mcp 标签并展示失败状态徽章与脱敏原因
      fireEvent.click(within(liveCard).getByRole("button", { name: "打开设置" }));
      expect(openSettingsSpy).toHaveBeenCalledWith("mcp");
      const errBadge = await screen.findByTestId("mcp-status-error-mcp-broken-180");
      expect(errBadge.textContent).toContain("连接失败");
      const errLine = await screen.findByTestId("mcp-last-error-mcp-broken-180");
      expect(errLine.textContent).toContain("连接超时（5000ms）。");
    } finally {
      useHarnessStore.setState({
        openSettings: realOpenSettings,
        settingsModalOpen: false,
        settingsFocusSection: null,
        mcpWarnings: []
      });
    }
  });
});

describe("工作台粘贴与拖放附件上传 (#178)", () => {
  const initialStoreSnapshot178 = useHarnessStore.getState();

  afterEach(() => {
    cleanup();
    useHarnessStore.setState(initialStoreSnapshot178, true);
  });

  it("附件提取与校验工具函数正确处理命名、混合剪贴板、文件夹与体积超限", async () => {
    expect(hasDraggableFiles({ types: ["Files"], items: [], files: [] } as unknown as DataTransfer)).toBe(true);
    expect(hasDraggableFiles({ types: ["text/plain"], items: [], files: [] } as unknown as DataTransfer)).toBe(false);
    expect(
      hasDraggableFiles({
        types: [],
        items: [{ kind: "file" }],
        files: []
      } as unknown as DataTransfer)
    ).toBe(true);

    expect(resolveBrowserUploadFileName({ name: "clipboard.png", type: "image/png" })).toBe("clipboard.png");
    expect(resolveBrowserUploadFileName({ name: "README", type: "text/plain" })).toBe("README");
    expect(
      resolveBrowserUploadFileName({ name: "", type: "image/png" }, { now: 1700000000000, index: 0 })
    ).toBe("pasted-image-1700000000000.png");
    expect(
      resolveBrowserUploadFileName({ name: "blob", type: "image/webp" }, { now: 1700000000000, index: 2 })
    ).toBe("pasted-image-1700000000000-2.webp");
    expect(
      resolveBrowserUploadFileName({ name: "screenshot", type: "image/jpeg" }, { now: 1700000000000 })
    ).toBe("screenshot.jpg");

    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const clipFile = new File([pngBytes], "clip.png", { type: "image/png" });
    const clipBatch = extractFilesFromClipboardData({
      items: [
        {
          kind: "file",
          type: "image/png",
          getAsFile: () => clipFile
        },
        {
          kind: "string",
          type: "text/plain",
          getAsFile: () => null
        }
      ],
      files: [clipFile],
      getData: () => ""
    } as unknown as DataTransfer);
    expect(clipBatch.files).toHaveLength(1);
    expect(clipBatch.failures).toEqual([]);
    expect(clipBatch.hasAttachmentPayload).toBe(true);

    // 粘贴纯图片或 Finder 文件名时阻止默认行为；含独立正文时放行正文并同步上传图片
    expect(
      shouldPreventPasteDefault({ getData: () => "" } as unknown as DataTransfer, clipBatch, true)
    ).toBe(true);
    expect(
      shouldPreventPasteDefault({ getData: () => "clip.png" } as unknown as DataTransfer, clipBatch, true)
    ).toBe(true);
    expect(
      shouldPreventPasteDefault({ getData: () => "请帮我看下这张图" } as unknown as DataTransfer, clipBatch, true)
    ).toBe(false);
    expect(
      shouldPreventPasteDefault({ getData: () => "请帮我看下这张图" } as unknown as DataTransfer, clipBatch, false)
    ).toBe(true);

    const dropFile = new File([new Uint8Array([1, 2, 3])], "note.txt", { type: "text/plain" });
    const dropBatch = extractFilesFromDataTransfer({
      items: [
        {
          kind: "file",
          type: "",
          webkitGetAsEntry: () => ({ isDirectory: true, name: "src-dir" }),
          getAsFile: () => null
        },
        {
          kind: "file",
          type: "text/plain",
          webkitGetAsEntry: () => ({ isDirectory: false, name: "note.txt" }),
          getAsFile: () => dropFile
        }
      ],
      files: [dropFile]
    } as unknown as DataTransfer);
    expect(dropBatch.files).toHaveLength(1);
    expect(dropBatch.files[0]?.name).toBe("note.txt");
    expect(dropBatch.failures).toHaveLength(1);
    expect(dropBatch.failures[0]).toContain("src-dir");
    expect(dropBatch.failures[0]).toContain("暂不支持拖放文件夹作为附件");

    // 0 字节文件在不调用 arrayBuffer 的情况下快速拦截
    const emptyFile = new File([], "empty.txt", { type: "text/plain" });
    const emptyReadSpy = vi.fn(async () => new ArrayBuffer(0));
    Object.defineProperty(emptyFile, "arrayBuffer", { value: emptyReadSpy });
    await expect(prepareBrowserFileForUpload(emptyFile)).rejects.toThrow("附件内容不能为空");
    expect(emptyReadSpy).not.toHaveBeenCalled();

    // size 元信息非 0 但实际读取为空缓冲时同样拦截
    const deceptiveEmptyFile = new File([new Uint8Array([1])], "deceptive-empty.txt", { type: "text/plain" });
    Object.defineProperty(deceptiveEmptyFile, "arrayBuffer", { value: async () => new ArrayBuffer(0) });
    await expect(prepareBrowserFileForUpload(deceptiveEmptyFile)).rejects.toThrow("附件内容不能为空");

    // 体积超限在不调用 arrayBuffer 的情况下快速拦截
    const oversizedFile = new File([new Uint8Array([1])], "huge.bin", { type: "application/octet-stream" });
    Object.defineProperty(oversizedFile, "size", { value: MAX_ATTACHMENT_UPLOAD_BYTES + 1 });
    const readSpy = vi.fn(async () => new ArrayBuffer(1));
    Object.defineProperty(oversizedFile, "arrayBuffer", { value: readSpy });
    await expect(prepareBrowserFileForUpload(oversizedFile)).rejects.toThrow("文件体积超过 100 MB 上限");
    expect(readSpy).not.toHaveBeenCalled();

    // 工作区文件与桌面原生 pickFiles 同样校验 0 字节与 100 MB 上限
    await expect(
      prepareWorkspaceFileForUpload(
        {
          call: vi.fn(async () => ({
            path: "/docs/empty.md",
            name: "empty.md",
            contentBase64: "",
            sizeBytes: 0
          })) as never
        },
        { path: "/docs/empty.md" }
      )
    ).rejects.toThrow("附件内容不能为空");
    expect(() =>
      preparePickedLocalFileForUpload({ name: "empty.txt", contentBase64: "" })
    ).toThrow("附件内容不能为空");
    const over100MbBase64 = "A".repeat(Math.ceil((MAX_ATTACHMENT_UPLOAD_BYTES + 1) / 3) * 4);
    expect(() =>
      preparePickedLocalFileForUpload({
        name: "too-big.bin",
        contentBase64: over100MbBase64
      })
    ).toThrow("文件体积超过 100 MB 上限");
    const within100MbBase64 = "A".repeat(Math.ceil((12 * 1024 * 1024) / 3) * 4);
    expect(
      preparePickedLocalFileForUpload({
        name: "large-12mb.bin",
        contentBase64: within100MbBase64
      }).name
    ).toBe("large-12mb.bin");

    // NotReadableError 转换为中文提示，普通异常消息保留
    const notReadable = new File([new Uint8Array([1])], "locked.png", { type: "image/png" });
    Object.defineProperty(notReadable, "arrayBuffer", {
      value: async () => {
        const err = new Error("permission denied");
        err.name = "NotReadableError";
        throw err;
      }
    });
    await expect(prepareBrowserFileForUpload(notReadable)).rejects.toThrow(
      "无法读取文件内容（permission denied）"
    );

    expect(formatUploadFailureReason(new TypeError("Failed to fetch"))).toBe("网络异常，无法连接上传服务");
    expect(formatUploadFailureReason(new Error("Payload Too Large"))).toBe("Payload Too Large");
  });

  it("在 Composer 粘贴剪贴板图片走统一上传流水线并支持仅附件发送，不误拦截纯文本与其他输入框", async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const uploadFile = vi.fn(
      async (input: { name: string; contentBase64: string; mimeType?: string; sessionId?: string }) => ({
        id: "att-paste-1",
        kind: "image" as const,
        name: input.name,
        path: `/.tracking-harness/uploads/${input.name}`,
        mimeType: input.mimeType ?? "image/png",
        sizeBytes: pngBytes.byteLength
      })
    );
    const call = vi.fn(async (method: string) => {
      if (method === "session.send") {
        return { runId: "run-paste-1" };
      }
      return {};
    });

    const now = new Date().toISOString();
    useHarnessStore.setState({
      client: {
        call,
        subscribe: vi.fn(() => () => {}),
        uploadFile,
        getBaseUrl: () => "http://127.0.0.1:14310"
      } as never,
      init: vi.fn(async () => {}),
      connected: true,
      pendingAttachments: [],
      sessionDrafts: {},
      settings: {
        permissionMode: "auto",
        activeModelId: "m-vision",
        providers: [{ id: "p1", name: "Mock", type: "mock", enabled: true }],
        models: [
          {
            id: "m-vision",
            providerId: "p1",
            provider: "mock",
            model: "mock-echo-agent",
            label: "Vision Model",
            enabled: true,
            supportsVision: true,
            supportsReasoning: false,
            supportedReasoningEfforts: [],
            reasoningEffort: "low",
            contextWindowTokens: 128000,
            maxOutputTokens: 4096,
            temperature: 0.2,
            fallbackModels: []
          }
        ]
      } as unknown as HarnessSettings,
      sessions: [
        {
          id: "sess-paste-1",
          title: "Paste Session",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/repo",
          lastSeq: 0,
          createdAt: now,
          updatedAt: now
        }
      ],
      activeSessionId: "sess-paste-1"
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    const input = screen.getByTestId("composer-input");

    // 1) 纯文本粘贴不触发上传，并直接写入输入框纯文本（内联编辑器屏蔽富文本样式但正常写入纯文本）
    fireEvent.paste(input, {
      clipboardData: {
        types: ["text/plain"],
        items: [{ kind: "string", type: "text/plain", getAsFile: () => null }],
        files: [],
        getData: (t: string) => (t === "text/plain" ? "纯文本内容" : "")
      }
    });
    expect(getComposerInputValue(input)).toBe("纯文本内容");
    expect(uploadFile).not.toHaveBeenCalled();
    setComposerInputValue(input, "");

    // 2) 粘贴无名剪贴板图片：preventDefault 触发上传并透传 sessionId
    const unnamedImg = new File([pngBytes], "", { type: "image/png" });
    Object.defineProperty(unnamedImg, "arrayBuffer", { value: async () => pngBytes.buffer });
    const imgPasteNotPrevented = fireEvent.paste(input, {
      clipboardData: {
        types: ["Files"],
        items: [{ kind: "file", type: "image/png", getAsFile: () => unnamedImg }],
        files: [unnamedImg],
        getData: () => ""
      }
    });
    expect(imgPasteNotPrevented).toBe(false);

    await waitFor(() => {
      expect(uploadFile).toHaveBeenCalledTimes(1);
    });
    expect(uploadFile.mock.calls[0]?.[0]).toMatchObject({
      contentBase64: Buffer.from(pngBytes).toString("base64"),
      mimeType: "image/png",
      sessionId: "sess-paste-1"
    });
    expect(uploadFile.mock.calls[0]?.[0]?.name).toMatch(/^pasted-image-\d+\.png$/);

    const attachBar = await screen.findByTestId("composer-attachments-bar");
    expect(attachBar.textContent).toContain(uploadFile.mock.calls[0]![0]!.name);

    // 3) 仅附件发送可成功提交 session.send
    const sendBtn = screen.getByRole("button", { name: "发送消息" });
    expect((sendBtn as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(sendBtn);

    await waitFor(() => {
      expect(call).toHaveBeenCalledWith(
        "session.send",
        expect.objectContaining({
          sessionId: "sess-paste-1",
          content: "",
          attachments: [expect.objectContaining({ id: "att-paste-1", kind: "image" })]
        })
      );
    });

    // 4) 目录挂载输入框内的图片粘贴不被工作台拦截
    fireEvent.click(screen.getByRole("button", { name: "添加上下文" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "添加文件夹" }));
    const folderInput = await screen.findByLabelText("工作区目录路径");
    const folderPasteNotPrevented = fireEvent.paste(folderInput, {
      clipboardData: {
        types: ["Files"],
        items: [{ kind: "file", type: "image/png", getAsFile: () => unnamedImg }],
        files: [unnamedImg],
        getData: () => ""
      }
    });
    expect(folderPasteNotPrevented).toBe(true);
    expect(uploadFile).toHaveBeenCalledTimes(1);
  });

  it("拖放文件展示目标态浮层并在释放后按会话或草稿态上传，非文件拖拽不触发", async () => {
    const mdRaw = new Uint8Array([0x23, 0x20, 0x64, 0x72, 0x6f, 0x70]);
    const uploadFile = vi.fn(
      async (input: { name: string; contentBase64: string; mimeType?: string; sessionId?: string }) => ({
        id: `att-drop-${input.name}`,
        kind: "file" as const,
        name: input.name,
        path: `/.tracking-harness/uploads/${input.name}`,
        mimeType: input.mimeType
      })
    );

    const now = new Date().toISOString();
    useHarnessStore.setState({
      client: {
        call: vi.fn(async () => ({})),
        subscribe: vi.fn(() => () => {}),
        uploadFile,
        getBaseUrl: () => "http://127.0.0.1:14310"
      } as never,
      init: vi.fn(async () => {}),
      connected: true,
      pendingAttachments: [],
      sessionDrafts: {},
      sessions: [
        {
          id: "sess-drop-1",
          title: "Drop Session",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/repo",
          lastSeq: 0,
          createdAt: now,
          updatedAt: now
        }
      ],
      activeSessionId: "sess-drop-1"
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    const column = screen.getByTestId("main-conversation-column");
    const composerRoot = screen.getByTestId("composer-capsule").querySelector("form")!;

    // 1) 非文件拖拽不展示投放浮层
    fireEvent.dragEnter(column, {
      dataTransfer: { types: ["text/plain"], items: [], files: [], dropEffect: "none" }
    });
    expect(screen.queryByTestId("conversation-drop-overlay")).toBeNull();
    expect(column.getAttribute("data-drag-active")).toBe("false");

    // 2) 文件 dragEnter / dragOver 展示目标态浮层与高亮边框，dragLeave 离开后关闭
    fireEvent.dragEnter(column, {
      dataTransfer: { types: ["Files"], items: [{ kind: "file" }], files: [], dropEffect: "none" }
    });
    const overlay = await screen.findByTestId("conversation-drop-overlay");
    expect(overlay.textContent).toContain("释放以添加附件");
    expect(overlay.textContent).not.toContain("支持图片与常规文件");
    expect(column.getAttribute("data-drag-active")).toBe("true");
    expect(composerRoot.getAttribute("data-drag-active")).toBe("true");

    fireEvent.dragLeave(column, { relatedTarget: null });
    expect(screen.queryByTestId("conversation-drop-overlay")).toBeNull();
    expect(column.getAttribute("data-drag-active")).toBe("false");
    expect(composerRoot.getAttribute("data-drag-active")).toBe("false");

    // 3) 激活会话拖放文件上传（携带 sessionId）
    const mdFile = new File([mdRaw], "dropped.md", { type: "text/markdown" });
    Object.defineProperty(mdFile, "arrayBuffer", { value: async () => mdRaw.buffer });
    fireEvent.dragOver(column, {
      dataTransfer: { types: ["Files"], items: [{ kind: "file" }], files: [mdFile], dropEffect: "none" }
    });
    expect(screen.getByTestId("conversation-drop-overlay")).toBeTruthy();

    fireEvent.drop(column, {
      dataTransfer: {
        types: ["Files"],
        items: [{ kind: "file", type: "text/markdown", getAsFile: () => mdFile }],
        files: [mdFile]
      }
    });
    expect(screen.queryByTestId("conversation-drop-overlay")).toBeNull();

    await waitFor(() => {
      expect(uploadFile).toHaveBeenCalledTimes(1);
    });
    expect(uploadFile.mock.calls[0]?.[0]).toEqual({
      name: "dropped.md",
      contentBase64: Buffer.from(mdRaw).toString("base64"),
      mimeType: "text/markdown",
      sessionId: "sess-drop-1"
    });
    expect((await screen.findByTestId("composer-attachments-bar")).textContent).toContain("dropped.md");

    // 4) 草稿会话拖放文件省略 sessionId
    await act(async () => {
      useHarnessStore.setState({ activeSessionId: null, pendingAttachments: [] });
    });
    const draftFile = new File([mdRaw], "draft-drop.md", { type: "text/markdown" });
    Object.defineProperty(draftFile, "arrayBuffer", { value: async () => mdRaw.buffer });
    fireEvent.drop(column, {
      dataTransfer: {
        types: ["Files"],
        items: [{ kind: "file", type: "text/markdown", getAsFile: () => draftFile }],
        files: [draftFile]
      }
    });
    await waitFor(() => {
      expect(uploadFile).toHaveBeenCalledTimes(2);
    });
    expect("sessionId" in (uploadFile.mock.calls[1]?.[0] ?? {})).toBe(false);
  });

  it("混合批量拖放部分失败时保留成功项并展示中文原因，切会话立即清理拖放态与报错", async () => {
    let resolveSlowDrop!: (ref: {
      id: string;
      kind: "file";
      name: string;
      path: string;
      mimeType?: string;
    }) => void;
    const uploadFile = vi.fn(
      (input: { name: string; contentBase64: string; mimeType?: string; sessionId?: string }) => {
        if (input.name === "server-fail.png") {
          return Promise.reject(new Error("文件上传失败 (413)：Payload Too Large"));
        }
        if (input.name === "slow-drop.txt") {
          return new Promise<{
            id: string;
            kind: "file";
            name: string;
            path: string;
            mimeType?: string;
          }>((resolve) => {
            resolveSlowDrop = resolve;
          });
        }
        return Promise.resolve({
          id: `att-${input.name}`,
          kind: "file" as const,
          name: input.name,
          path: `/.tracking-harness/uploads/${input.name}`,
          mimeType: input.mimeType
        });
      }
    );

    const now = new Date().toISOString();
    useHarnessStore.setState({
      client: {
        call: vi.fn(async (method: string) => {
          if (method === "session.get") {
            return {
              session: {
                id: "sess-b-178",
                title: "Session B",
                status: "idle",
                permissionMode: "auto",
                workspaceRoot: "/repo",
                lastSeq: 0,
                createdAt: now,
                updatedAt: now
              },
              events: [],
              todos: [],
              diffs: [],
              artifacts: [],
              context: null
            };
          }
          return {};
        }),
        subscribe: vi.fn(() => () => {}),
        uploadFile,
        getBaseUrl: () => "http://127.0.0.1:14310"
      } as never,
      init: vi.fn(async () => {}),
      connected: true,
      pendingAttachments: [],
      sessionDrafts: {},
      sessions: [
        {
          id: "sess-a-178",
          title: "Session A",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/repo",
          lastSeq: 0,
          createdAt: now,
          updatedAt: now
        },
        {
          id: "sess-b-178",
          title: "Session B",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/repo",
          lastSeq: 0,
          createdAt: now,
          updatedAt: now
        }
      ],
      activeSessionId: "sess-a-178"
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    const column = screen.getByTestId("main-conversation-column");
    const hugeFile = new File([new Uint8Array([1])], "huge-video.bin", {
      type: "application/octet-stream"
    });
    Object.defineProperty(hugeFile, "size", { value: MAX_ATTACHMENT_UPLOAD_BYTES + 10 });

    const serverFailBytes = new Uint8Array([1, 2, 3]);
    const serverFailFile = new File([serverFailBytes], "server-fail.png", { type: "image/png" });
    Object.defineProperty(serverFailFile, "arrayBuffer", {
      value: async () => serverFailBytes.buffer
    });

    const okBytes = new Uint8Array([104, 105]);
    const okFile = new File([okBytes], "ok-note.txt", { type: "text/plain" });
    Object.defineProperty(okFile, "arrayBuffer", { value: async () => okBytes.buffer });

    // 1) 单次混合拖放：文件夹 + 超限文件 + 服务端报错文件 + 正常文件
    fireEvent.drop(column, {
      dataTransfer: {
        types: ["Files"],
        items: [
          {
            kind: "file",
            type: "",
            webkitGetAsEntry: () => ({ isDirectory: true, name: "docs-folder" }),
            getAsFile: () => null
          },
          { kind: "file", type: "application/octet-stream", getAsFile: () => hugeFile },
          { kind: "file", type: "image/png", getAsFile: () => serverFailFile },
          { kind: "file", type: "text/plain", getAsFile: () => okFile }
        ],
        files: [hugeFile, serverFailFile, okFile]
      }
    });

    const errAlert = await screen.findByTestId("composer-upload-error");
    expect(errAlert.getAttribute("role")).toBe("alert");
    expect(errAlert.textContent).toContain("docs-folder");
    expect(errAlert.textContent).toContain("暂不支持拖放文件夹作为附件");
    expect(errAlert.textContent).toContain("huge-video.bin");
    expect(errAlert.textContent).toContain("文件体积超过 100 MB 上限");
    expect(errAlert.textContent).toContain("server-fail.png");
    expect(errAlert.textContent).toContain("Payload Too Large");

    await waitFor(() => {
      expect(useHarnessStore.getState().pendingAttachments).toHaveLength(1);
    });
    expect(useHarnessStore.getState().pendingAttachments[0]?.name).toBe("ok-note.txt");

    // 2) 在拖拽高亮 + 报错同时可见时切换到另一个会话，状态均立即清空
    fireEvent.dragEnter(column, {
      dataTransfer: { types: ["Files"], items: [{ kind: "file" }], files: [], dropEffect: "none" }
    });
    expect(screen.getByTestId("conversation-drop-overlay")).toBeTruthy();

    await act(async () => {
      await useHarnessStore.getState().selectSession("sess-b-178", true);
    });
    expect(screen.queryByTestId("conversation-drop-overlay")).toBeNull();
    expect(screen.queryByTestId("composer-upload-error")).toBeNull();
    expect(useHarnessStore.getState().pendingAttachments).toHaveLength(0);

    // 3) 异步上传中途切回 Session A 并在上传完成前再切回 Session B，附件留在 Session B 草稿而不串号
    const slowBytes = new Uint8Array([97, 98]);
    const slowFile = new File([slowBytes], "slow-drop.txt", { type: "text/plain" });
    Object.defineProperty(slowFile, "arrayBuffer", { value: async () => slowBytes.buffer });
    fireEvent.drop(column, {
      dataTransfer: {
        types: ["Files"],
        items: [{ kind: "file", type: "text/plain", getAsFile: () => slowFile }],
        files: [slowFile]
      }
    });
    await waitFor(() => {
      expect(uploadFile).toHaveBeenCalledWith(
        expect.objectContaining({ name: "slow-drop.txt", sessionId: "sess-b-178" })
      );
    });
    await act(async () => {
      await useHarnessStore.getState().selectSession("sess-a-178", true);
    });
    await act(async () => {
      resolveSlowDrop({
        id: "att-slow-drop",
        kind: "file",
        name: "slow-drop.txt",
        path: "/.tracking-harness/uploads/slow-drop.txt",
        mimeType: "text/plain"
      });
    });
    expect(useHarnessStore.getState().pendingAttachments.map((a) => a.name)).toEqual(["ok-note.txt"]);
    expect(
      useHarnessStore.getState().sessionDrafts["sess-b-178"]?.pendingAttachments.map((a) => a.name)
    ).toEqual(["slow-drop.txt"]);
  });
});

describe("对话图片缩略图与附件及文件树点击预览 (#179)", () => {
  const initialStoreSnapshot179 = useHarnessStore.getState();

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    useHarnessStore.setState(initialStoreSnapshot179, true);
  });

  it("用户消息渲染图片缩略图并支持点击放大、Markdown 切换源码、PDF 不支持提示及 Composer 点击预览", async () => {
    const pngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const now = "2026-12-01T00:00:00.000Z";
    const sess: SessionSummary = {
      id: "sess-179-chat",
      title: "Preview Chat 179",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/workspace",
      lastSeq: 0,
      createdAt: now,
      updatedAt: now
    };
    const imgAtt = {
      id: "att-179-img",
      kind: "image" as const,
      name: "mockup.png",
      path: "/.tracking-harness/uploads/mockup.png",
      mimeType: "image/png",
      sizeBytes: 68
    };
    const brokenImgAtt = {
      id: "att-179-broken-img",
      kind: "image" as const,
      name: "missing.png",
      path: "/.tracking-harness/uploads/missing.png",
      mimeType: "image/png",
      sizeBytes: 120
    };
    const mdAtt = {
      id: "att-179-md",
      kind: "file" as const,
      name: "spec.md",
      path: "/.tracking-harness/uploads/spec.md",
      mimeType: "text/markdown",
      sizeBytes: 256
    };
    const pdfAtt = {
      id: "att-179-pdf",
      kind: "file" as const,
      name: "manual.pdf",
      path: "/.tracking-harness/uploads/manual.pdf",
      mimeType: "application/pdf",
      sizeBytes: 4096
    };
    const pendingAtt = {
      id: "att-179-pending",
      kind: "file" as const,
      name: "draft-notes.txt",
      path: "/.tracking-harness/uploads/draft-notes.txt",
      mimeType: "text/plain",
      sizeBytes: 64
    };

    const previewCallSpy = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "workspace.previewFile") {
        const targetPath = String(params?.path ?? "");
        if (targetPath === imgAtt.path) {
          return {
            path: imgAtt.path,
            name: "mockup.png",
            kind: "image",
            mimeType: "image/png",
            sizeBytes: 68,
            contentBase64: pngBase64
          };
        }
        if (targetPath === brokenImgAtt.path) {
          throw new Error("文件不存在或已被移除，无法预览。");
        }
        if (targetPath === mdAtt.path) {
          return {
            path: mdAtt.path,
            name: "spec.md",
            kind: "text",
            mimeType: "text/markdown",
            sizeBytes: 256,
            textContent: "# 设计说明\n\n这里是 **Markdown** 预览正文。",
            truncated: false
          };
        }
        if (targetPath === pdfAtt.path) {
          return {
            path: pdfAtt.path,
            name: "manual.pdf",
            kind: "unsupported",
            mimeType: "application/pdf",
            sizeBytes: 4096,
            reason: "暂不支持预览此文件类型。"
          };
        }
        if (targetPath === pendingAtt.path) {
          return {
            path: pendingAtt.path,
            name: "draft-notes.txt",
            kind: "text",
            mimeType: "text/plain",
            sizeBytes: 64,
            textContent: "待发送附件正文内容",
            truncated: false
          };
        }
      }
      if (method === "session.get") {
        return { session: sess, events: [], todos: [], diffs: [], artifacts: [], context: null };
      }
      return {};
    });

    useHarnessStore.setState({
      client: {
        call: previewCallSpy,
        subscribe: vi.fn(() => () => {}),
        uploadFile: vi.fn(),
        getBaseUrl: () => "http://127.0.0.1:14310"
      } as never,
      init: vi.fn(async () => {}),
      connected: true,
      sessions: [sess],
      activeSessionId: sess.id,
      activeSessionStatus: "idle",
      pendingAttachments: [pendingAtt],
      messages: [],
      settings: {
        activeModelId: "prov-mock::mock-echo-agent",
        providers: [{ id: "prov-mock", name: "Mock", type: "mock", enabled: true }],
        models: [
          {
            id: "prov-mock::mock-echo-agent",
            providerId: "prov-mock",
            provider: "mock",
            model: "mock-echo-agent",
            label: "Mock Echo",
            enabled: true,
            supportsVision: true,
            reasoningEffort: "low",
            contextWindowTokens: 128000,
            maxOutputTokens: 4096,
            temperature: 0.2,
            fallbackModels: []
          }
        ],
        systemInstructions: "",
        permissionMode: "auto",
        autocompactThresholdRatio: 0.82,
        autocompactBufferRatio: 0.15,
        mcpServers: [],
        plugins: [],
        disabledSkillIds: [],
        disabledMemoryPaths: [],
        activeGatewayId: "local-daemon",
        gateways: []
      }
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    const { container } = render(<WorkbenchLayout platformBridge={bridge} />);

    act(() => {
      useHarnessStore.getState().applyEventEnvelope({
        seq: 1,
        sessionId: sess.id,
        runId: "run-179-1",
        timestamp: now,
        event: {
          type: "message.user",
          messageId: "u-179-1",
          content: "请查看截图与附件",
          attachments: [imgAtt, brokenImgAtt, mdAtt, pdfAtt]
        }
      });
    });

    // 1. 对话图片附件渲染真实缩略图，缺失图片降级为图标占位不崩溃
    const thumbImg = await waitFor(() => {
      const el = container.querySelector('[data-testid="chat-image-thumbnail"]') as HTMLImageElement | null;
      expect(el).toBeTruthy();
      return el!;
    });
    expect(thumbImg.getAttribute("src")).toBe(`data:image/png;base64,${pngBase64}`);
    expect(thumbImg.getAttribute("alt")).toBe("mockup.png");

    await waitFor(() => {
      const brokenCard = container.querySelector(
        `[data-attachment-id="${brokenImgAtt.id}"] [data-testid="chat-image-fallback"]`
      );
      expect(brokenCard).toBeTruthy();
    });

    // 2. 点击缩略图在右侧 ArtifactsPane 展开预览，复用缓存不重复发 RPC，且不弹 FilePreviewModal
    const callsBeforeModal = previewCallSpy.mock.calls.filter(
      (c) => c[0] === "workspace.previewFile" && (c[1] as { path?: string })?.path === imgAtt.path
    ).length;
    fireEvent.click(
      container.querySelector(`[data-attachment-id="${imgAtt.id}"] [data-testid="chat-image-attachment"]`)!
    );
    expect(screen.queryByTestId("file-preview-modal")).toBeNull();
    const rightPaneImg = await screen.findByTestId("artifacts-file-pane");
    const previewImage = within(rightPaneImg).getByTestId("file-preview-image") as HTMLImageElement;
    expect(previewImage.getAttribute("src")).toBe(`data:image/png;base64,${pngBase64}`);
    const callsAfterModal = previewCallSpy.mock.calls.filter(
      (c) => c[0] === "workspace.previewFile" && (c[1] as { path?: string })?.path === imgAtt.path
    ).length;
    expect(callsAfterModal).toBe(callsBeforeModal);
    fireEvent.click(screen.getByRole("button", { name: "关闭产物面板" }));

    // 3. 点击 Markdown 附件卡片在右侧面板打开预览并支持切换源码
    fireEvent.click(
      container.querySelector(`[data-attachment-id="${mdAtt.id}"] [data-testid="chat-file-attachment"]`)!
    );
    expect(screen.queryByTestId("file-preview-modal")).toBeNull();
    await screen.findByTestId("file-preview-markdown");
    expect(screen.getByTestId("file-preview-markdown").textContent).toContain("Markdown");
    fireEvent.click(screen.getByTestId("file-preview-mode-source"));
    expect(screen.getByTestId("file-preview-text").textContent).toContain("# 设计说明");
    fireEvent.click(screen.getByRole("button", { name: "关闭产物面板" }));

    // 4. 点击 PDF 附件卡片在右侧面板显示「暂不支持预览」而非乱码
    fireEvent.click(
      container.querySelector(`[data-attachment-id="${pdfAtt.id}"] [data-testid="chat-file-attachment"]`)!
    );
    expect(screen.queryByTestId("file-preview-modal")).toBeNull();
    const unsupportedBox = await screen.findByTestId("file-preview-unsupported");
    expect(unsupportedBox.textContent).toContain("暂不支持预览");
    expect(screen.queryByTestId("file-preview-text")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "关闭产物面板" }));

    // 5. Composer 待发送附件栏点击文件名也可弹出预览
    fireEvent.click(screen.getByTestId("composer-attachment-preview-btn"));
    const pendingPreview = await screen.findByTestId("file-preview-text");
    expect(pendingPreview.textContent).toContain("待发送附件正文内容");
  });

  it("FileTreePane 点击图片显示图片预览、点击文本显示正文、点击 PDF 显示暂不支持预览并支持放大弹窗 (#179)", async () => {
    const pngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const treeNodes = [
      { name: "preview.png", path: "/preview.png", kind: "file" as const, size: 68 },
      { name: "app.ts", path: "/app.ts", kind: "file" as const, size: 32 },
      { name: "doc.pdf", path: "/doc.pdf", kind: "file" as const, size: 512 }
    ];

    const callSpy = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "workspace.tree") return treeNodes;
      if (method === "workspace.previewFile") {
        const targetPath = String(params?.path ?? "");
        if (targetPath === "/preview.png") {
          return {
            path: "/preview.png",
            name: "preview.png",
            kind: "image",
            mimeType: "image/png",
            sizeBytes: 68,
            contentBase64: pngBase64
          };
        }
        if (targetPath === "/app.ts") {
          return {
            path: "/app.ts",
            name: "app.ts",
            kind: "text",
            mimeType: "text/plain",
            sizeBytes: 32,
            textContent: "export const ready = true;",
            truncated: false
          };
        }
        if (targetPath === "/doc.pdf") {
          return {
            path: "/doc.pdf",
            name: "doc.pdf",
            kind: "unsupported",
            mimeType: "application/pdf",
            sizeBytes: 512,
            reason: "暂不支持预览此文件类型。"
          };
        }
      }
      return {};
    });

    useHarnessStore.setState({
      client: {
        call: callSpy,
        subscribe: vi.fn(() => () => {}),
        uploadFile: vi.fn(),
        getBaseUrl: () => "http://127.0.0.1:14310"
      } as never,
      workspaceTree: treeNodes,
      activeSessionId: "sess-ft-179",
      filePreviewTarget: null
    });

    render(
      <ContextMenuProvider>
        <FileTreePane />
        <FilePreviewModal />
      </ContextMenuProvider>
    );

    // 1. 点击图片 -> 渲染 <img> 而非 <pre> 或 [base64:]
    fireEvent.click(screen.getByText("preview.png"));
    const treeImg = (await screen.findByTestId("file-tree-preview-image")) as HTMLImageElement;
    expect(treeImg.getAttribute("src")).toBe(`data:image/png;base64,${pngBase64}`);
    expect(screen.queryByTestId("file-tree-preview-text")).toBeNull();

    // 点击放大按钮 -> 打开大图预览弹窗
    fireEvent.click(screen.getByTestId("file-tree-preview-expand-btn"));
    expect((await screen.findByTestId("file-preview-image")).getAttribute("src")).toBe(
      `data:image/png;base64,${pngBase64}`
    );
    fireEvent.click(screen.getByRole("button", { name: "关闭弹窗" }));

    // 2. 点击 .ts 文本 -> 显示可读正文
    fireEvent.click(screen.getByText("app.ts"));
    const treeText = await screen.findByTestId("file-tree-preview-text");
    expect(treeText.textContent).toContain("export const ready = true;");

    // 3. 点击 .pdf -> 显示「暂不支持预览」
    fireEvent.click(screen.getByText("doc.pdf"));
    const treeUnsupported = await screen.findByTestId("file-tree-preview-unsupported");
    expect(treeUnsupported.textContent).toContain("暂不支持预览");
    expect(screen.queryByTestId("file-tree-preview-text")).toBeNull();
  });

  it("HarnessRpcClient.readWorkspaceFileBinary 与 uploadWorkspaceFile 读取原始字节并上传到会话 (#209)", async () => {
    const pngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: {
              path: "/assets/diagram.png",
              content: "",
              encoding: "base64",
              contentBase64: pngBase64,
              mimeType: "image/png",
              sizeBytes: 68
            }
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: "att-ws-209",
            kind: "image",
            name: "diagram.png",
            path: "/.tracking-harness/uploads/1_diagram.png",
            mimeType: "image/png",
            sizeBytes: 68
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      );

    try {
      const rpcClient = new HarnessRpcClient("http://127.0.0.1:14310");
      const att = await rpcClient.uploadWorkspaceFile({
        path: "/assets/diagram.png",
        sessionId: "sess-209-client"
      });
      expect(att.kind).toBe("image");
      expect(att.mimeType).toBe("image/png");
      expect(fetchSpy).toHaveBeenCalledTimes(2);

      const rpcPayload = JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body));
      expect(rpcPayload.method).toBe("workspace.readFile");
      expect(rpcPayload.params).toEqual({
        path: "/assets/diagram.png",
        sessionId: "sess-209-client",
        encoding: "base64"
      });

      const uploadPayload = JSON.parse(String(fetchSpy.mock.calls[1]?.[1]?.body));
      expect(uploadPayload).toEqual({
        name: "diagram.png",
        contentBase64: pngBase64,
        mimeType: "image/png",
        sessionId: "sess-209-client"
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("FileTreePane 支持将工作区普通文件与图片「添加为附件」至待发送附件，目录不显示该入口，失败显示中文提示 (#209)", async () => {
    const now = "2026-12-01T00:00:00.000Z";
    const pngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const webpBase64 = Buffer.from([
      0x52, 0x49, 0x46, 0x46, 0x14, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20
    ]).toString("base64");
    const mdBase64 = Buffer.from("# 架构说明\n\n从文件树添加附件\n", "utf8").toString("base64");

    const treeNodes = [
      {
        name: "docs",
        path: "/docs",
        kind: "directory" as const,
        children: [{ name: "spec.md", path: "/docs/spec.md", kind: "file" as const, size: 32 }]
      },
      {
        name: "assets",
        path: "/assets",
        kind: "directory" as const,
        children: [
          { name: "shot.png", path: "/assets/shot.png", kind: "file" as const, size: 68 },
          { name: "banner.webp", path: "/assets/banner.webp", kind: "file" as const, size: 16 }
        ]
      },
      { name: "gone.txt", path: "/gone.txt", kind: "file" as const, size: 10 }
    ];

    const sess: SessionSummary = {
      id: "sess-ft-attach-209",
      title: "FileTree Attach 209",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/workspace",
      lastSeq: 0,
      createdAt: now,
      updatedAt: now
    };

    const callSpy = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "workspace.tree") return treeNodes;
      if (method === "workspace.readFile" && params?.encoding === "base64") {
        const targetPath = String(params.path ?? "");
        if (targetPath === "/docs/spec.md") {
          return {
            path: "/docs/spec.md",
            content: "",
            encoding: "base64",
            contentBase64: mdBase64,
            mimeType: "text/markdown",
            sizeBytes: 32
          };
        }
        if (targetPath === "/assets/shot.png") {
          return {
            path: "/assets/shot.png",
            content: "",
            encoding: "base64",
            contentBase64: pngBase64,
            mimeType: "image/png",
            sizeBytes: 68
          };
        }
        if (targetPath === "/assets/banner.webp") {
          return {
            path: "/assets/banner.webp",
            content: "",
            encoding: "base64",
            contentBase64: webpBase64,
            mimeType: "image/webp",
            sizeBytes: 16
          };
        }
        if (targetPath === "/gone.txt") {
          throw new Error("文件不存在或已被移除，无法读取。");
        }
      }
      if (method === "workspace.previewFile") {
        const targetPath = String(params?.path ?? "");
        if (targetPath === "/assets/banner.webp") {
          return {
            path: "/assets/banner.webp",
            name: "banner.webp",
            kind: "image",
            mimeType: "image/webp",
            sizeBytes: 16,
            contentBase64: webpBase64
          };
        }
      }
      if (method === "session.get") {
        return { session: sess, events: [], todos: [], diffs: [], artifacts: [], context: null };
      }
      return {};
    });

    const uploadFileSpy = vi.fn(
      async (input: { name: string; contentBase64: string; mimeType?: string; sessionId?: string }) => ({
        id: `att-${input.name}`,
        kind: (input.mimeType?.startsWith("image/") ? "image" : "file") as "image" | "file",
        name: input.name,
        path: `/.tracking-harness/uploads/${input.name}`,
        mimeType: input.mimeType,
        sizeBytes: Buffer.from(input.contentBase64, "base64").byteLength
      })
    );

    useHarnessStore.setState({
      client: {
        call: callSpy,
        subscribe: vi.fn(() => () => {}),
        uploadFile: uploadFileSpy,
        getBaseUrl: () => "http://127.0.0.1:14310"
      } as never,
      init: vi.fn(async () => {}),
      connected: true,
      sessions: [sess],
      activeSessionId: sess.id,
      activeSessionStatus: "idle",
      workspaceTree: treeNodes,
      openPanels: ["files"],
      pendingAttachments: [],
      sessionDrafts: {},
      toastMessage: null,
      settings: {
        activeModelId: "prov-m::text-only",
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
            reasoningEffort: "low",
            contextWindowTokens: 32000,
            maxOutputTokens: 4096,
            temperature: 0.2,
            fallbackModels: []
          },
          {
            id: "prov-m::vision",
            providerId: "prov-m",
            provider: "mock",
            model: "mock-echo-agent",
            label: "视觉模型",
            enabled: true,
            supportsVision: true,
            reasoningEffort: "low",
            contextWindowTokens: 128000,
            maxOutputTokens: 4096,
            temperature: 0.2,
            fallbackModels: []
          }
        ],
        systemInstructions: "",
        permissionMode: "auto",
        autocompactThresholdRatio: 0.82,
        autocompactBufferRatio: 0.15,
        mcpServers: [],
        plugins: [],
        disabledSkillIds: [],
        disabledMemoryPaths: [],
        activeGatewayId: "local-daemon",
        gateways: []
      }
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    // 1. 目录节点右键菜单不应出现「添加为附件」
    const docsDirBtn = screen.getByRole("button", { name: "docs" });
    fireEvent.contextMenu(docsDirBtn);
    expect(screen.getByText("在对话中引用 (@路径)")).toBeTruthy();
    expect(screen.queryByText("添加为附件")).toBeNull();
    fireEvent.keyDown(window, { key: "Escape" });

    // 2. 普通文件右键点击「添加为附件」-> 经 base64 读取并上传到待发送附件，不插入 @路径，不产生多余状态条
    const filesPane = screen.getByLabelText("文件浏览");
    const specFileBtn = within(filesPane).getByText("spec.md");
    fireEvent.contextMenu(specFileBtn);
    fireEvent.click(screen.getByText("添加为附件"));

    await waitFor(() => {
      expect(uploadFileSpy).toHaveBeenCalledTimes(1);
    });
    expect(callSpy).toHaveBeenCalledWith("workspace.readFile", {
      path: "/docs/spec.md",
      sessionId: sess.id,
      encoding: "base64"
    });
    expect(uploadFileSpy.mock.calls[0]?.[0]).toEqual({
      name: "spec.md",
      contentBase64: mdBase64,
      mimeType: "text/markdown",
      sessionId: sess.id
    });

    const attachBar = await screen.findByTestId("composer-attachments-bar");
    expect(within(attachBar).getByText("spec.md")).toBeTruthy();
    expect(getComposerInputValue(screen.getByTestId("composer-input"))).toBe("");
    expect(screen.queryByTestId("workbench-toast")).toBeNull();
    expect(screen.queryByText(/已添加附件/)).toBeNull();

    // 3. 图片文件右键「添加为附件」与预览头按钮添加图片 -> kind=image 且保留准确 mimeType，触发视觉不支持提示
    fireEvent.contextMenu(within(filesPane).getByText("shot.png"));
    fireEvent.click(screen.getByText("添加为附件"));
    await waitFor(() => {
      expect(uploadFileSpy).toHaveBeenCalledTimes(2);
    });
    expect(useHarnessStore.getState().pendingAttachments).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "shot.png",
          kind: "image",
          mimeType: "image/png"
        })
      ])
    );
    expect(await screen.findByTestId("vision-unsupported-warning")).toBeTruthy();

    // 点击文件选中预览再点击头部回形针按钮添加 .webp 图片
    fireEvent.click(within(filesPane).getByText("banner.webp"));
    const previewAttachBtn = await screen.findByTestId("file-tree-preview-attach-btn");
    fireEvent.click(previewAttachBtn);
    await waitFor(() => {
      expect(uploadFileSpy).toHaveBeenCalledTimes(3);
    });
    expect(useHarnessStore.getState().pendingAttachments).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "banner.webp",
          kind: "image",
          mimeType: "image/webp"
        })
      ])
    );

    // 4. 读取失败时展示简短简体中文错误提示且不增添无效附件
    const countBeforeError = useHarnessStore.getState().pendingAttachments.length;
    fireEvent.contextMenu(within(filesPane).getByText("gone.txt"));
    fireEvent.click(screen.getByText("添加为附件"));
    const errAlert = await screen.findByTestId("composer-upload-error");
    expect(errAlert.textContent).toContain("gone.txt");
    expect(errAlert.textContent).toContain("文件不存在或已被移除");
    expect(useHarnessStore.getState().pendingAttachments.length).toBe(countBeforeError);
  });

  it("前端在拖放与桌面 pickFiles 路径均拦截 0 字节文件并给出一致中文提示 (#406)", async () => {
    const now = new Date().toISOString();
    const uploadFile = vi.fn(
      async (input: { name: string; contentBase64: string; mimeType?: string; sessionId?: string }) => ({
        id: `att-${input.name}`,
        kind: "file" as const,
        name: input.name,
        path: `/.tracking-harness/uploads/${input.name}`,
        mimeType: input.mimeType ?? "text/plain",
        sizeBytes: Buffer.from(input.contentBase64, "base64").byteLength
      })
    );

    useHarnessStore.setState({
      client: {
        call: vi.fn(async () => ({})),
        subscribe: vi.fn(() => () => {}),
        uploadFile,
        getBaseUrl: () => "http://127.0.0.1:14310"
      } as never,
      init: vi.fn(async () => {}),
      connected: true,
      pendingAttachments: [],
      sessionDrafts: {},
      sessions: [
        {
          id: "sess-empty-406",
          title: "空文件拦截测试",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/repo",
          lastSeq: 0,
          createdAt: now,
          updatedAt: now
        }
      ],
      activeSessionId: "sess-empty-406"
    });

    // 1. 浏览器拖放：0 字节文件 + 正常文件，只上传正常文件并在统一错误条提示空文件
    const webBridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    const firstRender = render(<WorkbenchLayout platformBridge={webBridge} />);
    const column = screen.getByTestId("main-conversation-column");

    const emptyDropFile = new File([], "empty-drop.txt", { type: "text/plain" });
    const okBytes = new Uint8Array([111, 107]);
    const okDropFile = new File([okBytes], "valid-drop.txt", { type: "text/plain" });
    Object.defineProperty(okDropFile, "arrayBuffer", { value: async () => okBytes.buffer });

    fireEvent.drop(column, {
      dataTransfer: {
        types: ["Files"],
        items: [
          { kind: "file", type: "text/plain", getAsFile: () => emptyDropFile },
          { kind: "file", type: "text/plain", getAsFile: () => okDropFile }
        ],
        files: [emptyDropFile, okDropFile]
      }
    });

    const dropErr = await screen.findByTestId("composer-upload-error");
    expect(dropErr.textContent).toContain("empty-drop.txt");
    expect(dropErr.textContent).toContain("附件内容不能为空");
    await waitFor(() => {
      expect(uploadFile).toHaveBeenCalledTimes(1);
    });
    expect(uploadFile.mock.calls[0]?.[0].name).toBe("valid-drop.txt");
    expect(useHarnessStore.getState().pendingAttachments.map((a) => a.name)).toEqual(["valid-drop.txt"]);

    // 2. 桌面端 pickFiles：0 字节文件同样拦截，只上传有效文件
    firstRender.unmount();
    uploadFile.mockClear();
    useHarnessStore.setState({ pendingAttachments: [] });

    const desktopBridge = {
      ...createBrowserPlatformBridge({ isDesktop: true, platform: "windows" }),
      pickFiles: vi.fn(async () => [
        { name: "desktop-empty.txt", path: "C:\\temp\\desktop-empty.txt", mimeType: "text/plain", contentBase64: "" },
        {
          name: "desktop-ok.txt",
          path: "C:\\temp\\desktop-ok.txt",
          mimeType: "text/plain",
          contentBase64: Buffer.from("desktop-ok", "utf8").toString("base64")
        }
      ])
    };
    render(<WorkbenchLayout platformBridge={desktopBridge} />);

    fireEvent.click(screen.getByRole("button", { name: "添加上下文" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /添加文件或图片/ }));

    const desktopErr = await screen.findByTestId("composer-upload-error");
    expect(desktopErr.textContent).toContain("desktop-empty.txt");
    expect(desktopErr.textContent).toContain("附件内容不能为空");
    await waitFor(() => {
      expect(uploadFile).toHaveBeenCalledTimes(1);
    });
    expect(uploadFile.mock.calls[0]?.[0].name).toBe("desktop-ok.txt");
    expect(useHarnessStore.getState().pendingAttachments.map((a) => a.name)).toEqual(["desktop-ok.txt"]);
  });
});
