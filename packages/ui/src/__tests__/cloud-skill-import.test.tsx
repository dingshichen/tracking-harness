// @vitest-environment happy-dom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type {
  HarnessSettings,
  SessionDetail,
  SessionSummary,
  SkillSummary
} from "@tracking-harness/protocol";
import { createBrowserPlatformBridge } from "../bridge/platform-bridge.js";
import { HarnessRpcClient } from "../client/harness-client.js";
import { CustomizeModal } from "../components/Modals.js";
import { createRpcClientForTarget } from "../store/helpers/session-cache-and-drafts.js";
import { useHarnessStore } from "../store/useHarnessStore.js";

function makeSettings(overrides: Partial<HarnessSettings> = {}): HarnessSettings {
  return {
    activeModelId: "m-cloud-1",
    providers: [],
    models: [
      {
        id: "m-cloud-1",
        provider: "openai",
        model: "gpt-4.1",
        label: "GPT-4.1",
        enabled: true,
        reasoningEffort: "off",
        contextWindowTokens: 128_000,
        maxOutputTokens: 8192,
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
    activeGatewayId: "cloud",
    gateways: [],
    ...overrides
  };
}

function makeSession(id: string, title = "新对话"): SessionSummary {
  return {
    id,
    title,
    status: "idle",
    permissionMode: "auto",
    modelId: "m-cloud-1",
    workspaceRoot: "",
    lastSeq: 0,
    createdAt: "2026-12-31T08:00:00.000Z",
    updatedAt: "2026-12-31T08:00:00.000Z"
  };
}

const MOCK_USER = {
  id: "user-cloud-1",
  email: "alice@example.com",
  displayName: "Alice",
  platformRole: "user" as const,
  status: "active" as const,
  createdAt: "2026-12-01T00:00:00.000Z"
};

/**
 * 云端自定义菜单技能上传回归测试：
 * 1. 新会话草稿态自动实例化云端会话再导入/创建技能，不再报“请先创建或选择会话”；
 * 2. 桌面统一模式下主画布在本机会话、弹窗切云端导入技能不误传本机 sessionId 且自动创建云端会话；
 * 3. 前端 50 MB 上限预检与二进制资产自动 Base64 编码；
 * 4. HarnessRpcClient 提取 413 JSON 中文错误文案。
 * @author ding.shichen
 */
describe("云端新会话上传技能与 50MB 上限回归", () => {
  const initialState = useHarnessStore.getState();

  beforeEach(() => {
    vi.restoreAllMocks();
    useHarnessStore.setState(initialState, true);
  });

  afterEach(() => {
    cleanup();
    useHarnessStore.setState(initialState, true);
  });

  it("云端新会话草稿态（activeSessionId 为空）在自定义菜单导入技能时自动创建会话并成功导入", async () => {
    const serverSkills: SkillSummary[] = [];
    const createdSession = makeSession("cloud-sess-auto-1");

    const call = vi.fn(async (method: string, params?: unknown) => {
      if (method === "session.create") {
        return createdSession;
      }
      if (method === "session.get") {
        const detail: SessionDetail = {
          session: createdSession,
          events: [],
          todos: [],
          diffs: [],
          artifacts: [],
          spaceStatus: "running"
        };
        return detail;
      }
      if (method === "skills.import") {
        // 验证调用 skills.import 时云端会话已自动实例化为 activeSessionId
        expect(useHarnessStore.getState().activeSessionId).toBe("cloud-sess-auto-1");
        const p = params as {
          id: string;
          scope: "project" | "global";
          files: Array<{ relativePath: string; content: string; encoding?: "utf8" | "base64" }>;
        };
        const imported: SkillSummary = {
          id: p.id,
          name: p.id,
          description: "Cloud draft imported skill",
          path: `/skills/${p.id}/SKILL.md`,
          scope: p.scope,
          enabled: true,
          tokensEstimate: 25
        };
        serverSkills.push(imported);
        return imported;
      }
      if (method === "skills.list") return [...serverSkills];
      if (method === "memories.list") return [];
      if (method === "workspace.contextPreview") return null;
      return undefined;
    });

    const mockClient = {
      call,
      subscribe: vi.fn(() => () => {}),
      setBaseUrl: vi.fn()
    };

    useHarnessStore.setState({
      executionMode: "cloud",
      authStatus: "authenticated",
      currentUser: MOCK_USER,
      client: mockClient as never,
      activeSessionId: null,
      customizeModalOpen: true,
      environment: {
        mode: "sandbox",
        hostLabel: "云端沙箱",
        platform: "linux",
        workspaceRoots: [],
        activeRoot: "",
        isGitRepo: false,
        vncAvailable: false
      },
      settings: makeSettings(),
      skills: [],
      memories: []
    });

    render(<CustomizeModal />);

    fireEvent.click(screen.getByRole("button", { name: "导入技能" }));
    const fileInput = screen.getByLabelText("选择要导入的技能目录") as HTMLInputElement;

    const manifestBytes = new TextEncoder().encode(
      "---\nname: cloud-draft-skill\ndescription: Cloud draft imported skill\n---\n\n# Draft Skill"
    );
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0xff]);
    const makeBinaryAwareFile = (relPath: string, bytes: Uint8Array) =>
      ({
        name: relPath.split("/").pop() || "file",
        webkitRelativePath: relPath,
        size: bytes.byteLength,
        arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
        text: async () => new TextDecoder().decode(bytes)
      }) as unknown as File;

    await act(async () => {
      fireEvent.change(fileInput, {
        target: {
          files: [
            makeBinaryAwareFile("cloud-draft-skill/SKILL.md", manifestBytes),
            makeBinaryAwareFile("cloud-draft-skill/assets/logo.png", pngBytes)
          ]
        }
      });
    });

    fireEvent.click(screen.getByRole("button", { name: "确认导入" }));

    await waitFor(() => {
      expect(call).toHaveBeenCalledWith("session.create", expect.any(Object));
      expect(call).toHaveBeenCalledWith("skills.import", {
        id: "cloud-draft-skill",
        scope: "project",
        files: [
          {
            relativePath: "SKILL.md",
            content:
              "---\nname: cloud-draft-skill\ndescription: Cloud draft imported skill\n---\n\n# Draft Skill"
          },
          {
            relativePath: "assets/logo.png",
            content: btoa(String.fromCharCode(...pngBytes)),
            encoding: "base64"
          }
        ],
        overwrite: false
      });
      expect(useHarnessStore.getState().activeSessionId).toBe("cloud-sess-auto-1");
      expect(screen.getByTestId("skill-item-cloud-draft-skill")).toBeTruthy();
      expect(useHarnessStore.getState().toastMessage?.text).toContain("已导入技能「cloud-draft-skill」");
    });
  });

  it("桌面统一模式主画布处于本机会话、弹窗切云端导入技能时不误传本机会话 ID 并自动创建云端会话", async () => {
    const unifiedBridge = createBrowserPlatformBridge({
      platform: "windows",
      isDesktop: true,
      runtimeMode: "local-daemon",
      supportsCloudSessions: true,
      defaultServerUrl: "http://127.0.0.1:14310",
      localDaemonUrl: "http://127.0.0.1:14310",
      defaultControlCenterUrl: "http://127.0.0.1:17721",
      requireControlCenterAuth: true
    });

    const createdCloudSession = makeSession("cloud-sess-from-desktop");
    const cloudCall = vi.fn(async (method: string) => {
      if (method === "session.create") return createdCloudSession;
      if (method === "skills.import") {
        return {
          id: "desktop-cloud-skill",
          name: "desktop-cloud-skill",
          description: "Desktop to cloud skill",
          path: "/skills/desktop-cloud-skill/SKILL.md",
          scope: "global",
          enabled: true,
          tokensEstimate: 12
        } satisfies SkillSummary;
      }
      if (method === "skills.list") {
        return [
          {
            id: "desktop-cloud-skill",
            name: "desktop-cloud-skill",
            description: "Desktop to cloud skill",
            path: "/skills/desktop-cloud-skill/SKILL.md",
            scope: "global",
            enabled: true,
            tokensEstimate: 12
          } satisfies SkillSummary
        ];
      }
      return [];
    });

    useHarnessStore.setState({
      platformBridge: unifiedBridge,
      authStatus: "authenticated",
      currentUser: MOCK_USER,
      controlCenterUrl: "http://127.0.0.1:17721",
      executionMode: "local-daemon",
      configTargetMode: "cloud",
      customizeModalOpen: true,
      activeSessionId: "local-sess-999",
      localSessions: [makeSession("local-sess-999", "本机会话")],
      cloudSessions: [],
      sessionOriginById: { "local-sess-999": "local" },
      cloudClient: { call: cloudCall } as never,
      cloudSettings: makeSettings(),
      cloudSkills: [],
      settings: makeSettings()
    });

    // 校验真实创建的 cloudClient 在本机会话激活时不会附带本机 X-Session-Id
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      expect(headers["X-Session-Id"]).toBeUndefined();
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(useHarnessStore.getState().controlCenterClient, "getAccessToken").mockReturnValue(
      "tok-test"
    );
    const realCloudClient = createRpcClientForTarget(
      "http://127.0.0.1:17721",
      "cloud",
      null,
      () => useHarnessStore.getState()
    );
    await realCloudClient.call("skills.list");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 执行云端技能导入：应自动在云端创建会话并以显式 sessionId 路由，不切走主画布本机会话
    await useHarnessStore.getState().importSkill({
      id: "desktop-cloud-skill",
      scope: "global",
      files: [{ relativePath: "SKILL.md", content: "# Desktop Cloud Skill" }]
    });

    expect(cloudCall).toHaveBeenCalledWith("session.create", { modelId: "m-cloud-1" });
    expect(cloudCall).toHaveBeenCalledWith(
      "skills.import",
      {
        id: "desktop-cloud-skill",
        scope: "global",
        files: [{ relativePath: "SKILL.md", content: "# Desktop Cloud Skill" }]
      },
      true,
      "cloud-sess-from-desktop"
    );
    expect(useHarnessStore.getState().activeSessionId).toBe("local-sess-999");
    expect(useHarnessStore.getState().cloudSessions.some((s) => s.id === "cloud-sess-from-desktop")).toBe(true);
    expect(useHarnessStore.getState().cloudSkills.some((s) => s.id === "desktop-cloud-skill")).toBe(true);
  });

  it("前端选择目录时允许 >2MB 目录，并在超过 50MB 时直接以中文提示拦截", async () => {
    const call = vi.fn(async (method: string) => {
      if (method === "skills.list" || method === "memories.list") return [];
      return undefined;
    });

    useHarnessStore.setState({
      client: { call } as never,
      activeSessionId: "sess-limit-check",
      customizeModalOpen: true,
      settings: makeSettings(),
      skills: [],
      memories: []
    });

    render(<CustomizeModal />);
    fireEvent.click(screen.getByRole("button", { name: "导入技能" }));
    const fileInput = screen.getByLabelText("选择要导入的技能目录") as HTMLInputElement;

    // 1. 超过 50MB（51 MB）的文件在读取前即被拦截
    const over50MbFile = {
      name: "huge.bin",
      webkitRelativePath: "oversized-skill/huge.bin",
      size: 51 * 1024 * 1024,
      text: vi.fn(async () => "should not be read")
    } as unknown as File;
    const manifestFile = {
      name: "SKILL.md",
      webkitRelativePath: "oversized-skill/SKILL.md",
      size: 64,
      text: async () => "# Oversized"
    } as unknown as File;

    await act(async () => {
      fireEvent.change(fileInput, {
        target: { files: [manifestFile, over50MbFile] }
      });
    });

    expect((await screen.findByRole("alert")).textContent).toContain("50 MB");
    expect(over50MbFile.text).not.toHaveBeenCalled();

    // 2. 4 MB 目录（大于旧 2MB 上限、小于 50MB 上限）顺利通过前端校验
    const valid4MbBytes = new Uint8Array(4 * 1024 * 1024);
    valid4MbBytes.fill(0x41);
    const validManifestBytes = new TextEncoder().encode("# 4MB Skill");
    await act(async () => {
      fireEvent.change(fileInput, {
        target: {
          files: [
            {
              name: "SKILL.md",
              webkitRelativePath: "ok-4mb-skill/SKILL.md",
              size: validManifestBytes.byteLength,
              arrayBuffer: async () => validManifestBytes.buffer
            } as unknown as File,
            {
              name: "guide.txt",
              webkitRelativePath: "ok-4mb-skill/guide.txt",
              size: valid4MbBytes.byteLength,
              arrayBuffer: async () => valid4MbBytes.buffer
            } as unknown as File
          ]
        }
      });
    });

    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText(/已选 2 个文件（4\.0 MB）/)).toBeTruthy();
  });

  it("HarnessRpcClient.call 遇到 HTTP 413 JSON 错误时提取清晰中文错误消息", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              error: "请求体体积超过上限，请确保导入技能目录不超过 50 MB。",
              code: "RPC_BODY_TOO_LARGE"
            }),
            { status: 413, headers: { "Content-Type": "application/json" } }
          )
      )
    );
    const client = new HarnessRpcClient("http://127.0.0.1:17721");
    await expect(
      client.call("skills.import", {
        id: "huge-skill",
        scope: "project",
        files: [{ relativePath: "SKILL.md", content: "# Huge" }]
      })
    ).rejects.toThrow("请求体体积超过上限，请确保导入技能目录不超过 50 MB。");
  });
});
