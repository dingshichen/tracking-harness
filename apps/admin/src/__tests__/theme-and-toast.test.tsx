// @vitest-environment happy-dom
import React from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within
} from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { type ControlModelUpsertInput } from "@tracking-harness/protocol";
import { resolveDefaultAdminControlCenterUrl, savePersistedAdminSession } from "../api/admin-client.js";
import { App } from "../App.js";
import { AdminToastProvider, useAdminToast } from "../components/AdminToast.js";
import {
  selectCustomSelectOption,
  now,
  makeTokens,
  makeMockAdminClient,
  registerAdminCleanup
} from "./helpers/admin-test-helpers.js";

registerAdminCleanup();

describe("apps/admin theme preference & top-right toast notifications", () => {
  it("supports system theme preference with matchMedia dark detection and aria-pressed state", async () => {
    const originalMatchMedia = window.matchMedia;
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-admin-system-theme"
    });
    window.localStorage.removeItem("tracking-harness:admin-theme");

    window.matchMedia = vi.fn(() => ({
      matches: true,
      media: "(prefers-color-scheme: dark)",
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn()
    })) as unknown as typeof window.matchMedia;

    try {
      const mockClient = makeMockAdminClient({
        refreshWithToken: vi.fn(async () => makeTokens("org_admin"))
      });

      render(<App initialClient={mockClient} />);
      await waitFor(() => {
        expect(screen.getByTestId("admin-overview-view")).toBeTruthy();
      });

      fireEvent.click(screen.getByTestId("sidebar-account-trigger"));
      const systemBtn = screen.getByRole("button", { name: "跟随系统" });
      fireEvent.click(systemBtn);

      expect(window.localStorage.getItem("tracking-harness:admin-theme")).toBe("system");
      expect(document.documentElement.classList.contains("dark")).toBe(true);
      expect(systemBtn.getAttribute("aria-pressed")).toBe("true");
    } finally {
      window.localStorage.removeItem("tracking-harness:admin-theme");
      document.documentElement.classList.remove("dark");
      window.matchMedia = originalMatchMedia;
    }
  });

  it("validates top-right auto-dismissing AdminToast (manual close, timer dismiss, hover pause), single-row provider header, modal-based add/edit, and image/video gen params", async () => {
    vi.useFakeTimers();
    try {
      const ToastProbe: React.FC = () => {
        const toast = useAdminToast();
        return (
          <div>
            <button type="button" onClick={() => toast.success("保存成功")}>
              触发成功通知
            </button>
            <button type="button" onClick={() => toast.error("操作失败")}>
              触发错误通知
            </button>
          </div>
        );
      };
      render(
        <AdminToastProvider>
          <ToastProbe />
        </AdminToastProvider>
      );

      // 1. 弹出右下角通知，验证固定右下角容器（不遮挡右上角操作栏）与手动关闭按钮
      fireEvent.click(screen.getByRole("button", { name: "触发成功通知" }));
      const viewport = screen.getByTestId("admin-toast-viewport");
      expect(viewport.className).toContain("fixed");
      expect(viewport.className).toContain("right-4");
      expect(viewport.className).toContain("bottom-4");
      expect(viewport.className).not.toContain("top-4");

      const firstItem = screen.getByTestId("admin-toast-item");
      expect(firstItem.textContent).toContain("保存成功");

      // 悬停暂停自动消失，即使经过 5 秒也不消失
      fireEvent.mouseEnter(firstItem);
      act(() => {
        vi.advanceTimersByTime(5000);
      });
      expect(screen.getByTestId("admin-toast-item")).toBeTruthy();

      // 移开鼠标后经过剩余时间自动消失
      fireEvent.mouseLeave(firstItem);
      act(() => {
        vi.advanceTimersByTime(5000);
      });
      expect(screen.queryByTestId("admin-toast-item")).toBeNull();

      // 点击关闭按钮立即移除错误通知
      fireEvent.click(screen.getByRole("button", { name: "触发错误通知" }));
      const errItem = screen.getByTestId("admin-toast-item");
      expect(errItem.getAttribute("role")).toBe("alert");
      fireEvent.click(within(errItem).getByRole("button", { name: "关闭通知" }));
      expect(screen.queryByTestId("admin-toast-item")).toBeNull();
    } finally {
      vi.useRealTimers();
    }

    cleanup();

    // 2. 验证供应商列表头部与按钮处于同一行、展开不显示内联空白表单、点击新增模型弹窗配置生图与生视频参数
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-admin-media-gen"
    });
    const upsertModelSpy = vi.fn(async (input: ControlModelUpsertInput) => ({
      id: "mod-media-1",
      providerId: input.providerId,
      orgId: "org-1",
      ownerUserId: null,
      scope: "org" as const,
      providerType: "openai" as const,
      providerName: "主供应商",
      modelKey: input.modelKey,
      label: input.label,
      enabled: true,
      catalogModelId: input.catalogModelId ?? null,
      supportsVision: Boolean(input.supportsVision),
      supportsImageGeneration: Boolean(input.supportsImageGeneration),
      imageGenerationConfig: input.imageGenerationConfig ?? null,
      supportsVideoGeneration: Boolean(input.supportsVideoGeneration),
      videoGenerationConfig: input.videoGenerationConfig ?? null,
      supportsReasoning: Boolean(input.supportsReasoning),
      supportedReasoningEfforts: input.supportedReasoningEfforts ?? [],
      reasoningEffort: input.reasoningEffort ?? "high",
      contextWindowTokens: input.contextWindowTokens ?? 128_000,
      maxOutputTokens: input.maxOutputTokens ?? 16_384,
      temperature: 0.2,
      fallbackModelIds: [],
      inputPricePerMtok: input.inputPricePerMtok ?? 0,
      outputPricePerMtok: input.outputPricePerMtok ?? 0,
      currency: "USD",
      visibility: "org_all" as const,
      createdAt: now,
      updatedAt: now
    }));

    const adminClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("org_admin")),
      upsertModel: upsertModelSpy
    });

    render(<App initialClient={adminClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-overview-view")).toBeTruthy();
    });
    fireEvent.click(within(screen.getByLabelText("中控台导航")).getByText("供应商与模型"));

    const provCard = await screen.findByTestId("admin-provider-card-prov-org-1");
    const provHeader = within(provCard).getByTestId("admin-provider-header-prov-org-1");
    const checkBtn = within(provCard).getByRole("button", { name: /测速/ });
    // 供应商标题与操作按钮位于同一 header 行内
    expect(provHeader.parentElement?.parentElement).toBe(checkBtn.parentElement?.parentElement?.parentElement);

    // 展开态下没有空白的新增模型表单
    expect(within(provCard).queryByTestId("admin-add-model-form-prov-org-1")).toBeNull();

    // 点击「新增模型」弹出浮动模态框并开启生图、生视频与最高推理参数
    fireEvent.click(within(provCard).getByTestId("admin-provider-add-model-btn-prov-org-1"));
    const modal = await screen.findByTestId("admin-model-editor-modal");
    const form = within(modal).getByTestId("admin-add-model-form-prov-org-1");

    fireEvent.change(within(form).getByLabelText("为 prov-org-1 添加模型 ID"), {
      target: { value: "omni-studio-v1" }
    });
    fireEvent.click(within(form).getByLabelText("输出模态：图像"));
    selectCustomSelectOption(within(form).getByLabelText("生图默认分辨率"), "1024x1024");
    selectCustomSelectOption(within(form).getByLabelText("生图默认宽高比"), "1:1");
    selectCustomSelectOption(within(form).getByLabelText("生图默认画质"), "hd");
    fireEvent.change(within(form).getByLabelText("单次最大生图张数"), { target: { value: "4" } });

    fireEvent.click(within(form).getByLabelText("输出模态：视频"));
    selectCustomSelectOption(within(form).getByLabelText("生视频默认分辨率"), "1080p");
    selectCustomSelectOption(within(form).getByLabelText("生视频默认宽高比"), "16:9");
    fireEvent.change(within(form).getByLabelText("生视频默认时长"), { target: { value: "10" } });
    fireEvent.change(within(form).getByLabelText("生视频默认帧率"), { target: { value: "30" } });

    fireEvent.click(within(form).getByRole("button", { name: "添加模型" }));

    await waitFor(() => {
      expect(upsertModelSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          modelKey: "omni-studio-v1",
          supportsImageGeneration: true,
          imageGenerationConfig: {
            defaultResolution: "1024x1024",
            defaultAspectRatio: "1:1",
            defaultQuality: "hd",
            maxCount: 4
          },
          supportsVideoGeneration: true,
          videoGenerationConfig: {
            defaultResolution: "1080p",
            defaultAspectRatio: "16:9",
            defaultDurationSeconds: 10,
            defaultFps: 30
          }
        })
      );
    });
  });
});
