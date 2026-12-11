// @vitest-environment happy-dom
import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ToolCallCapsule } from "../components/ChatThread.js";
import { ControlCenterProvidersSection } from "../components/ControlCenterSettingsSection.js";
import { PermissionSettingsSection } from "../components/PermissionSettingsSection.js";
import { useHarnessStore } from "../store/useHarnessStore.js";

afterEach(() => {
  cleanup();
});

describe("UI web tools display and settings", () => {
  it("renders read-only org web tools summary in ControlCenterProvidersSection and web pattern chips in PermissionSettingsSection", () => {
    useHarnessStore.setState({
      executionMode: "cloud",
      authStatus: "authenticated",
      currentUser: {
        id: "u1",
        email: "user@test.dev",
        displayName: "Tester",
        platformRole: "user",
        status: "active",
        createdAt: "2026-11-27T00:00:00.000Z"
      },
      settings: {
        activeModelId: "",
        providers: [],
        models: [],
        systemInstructions: "",
        permissionMode: "auto",
        toolPermissionRules: { allow: [], ask: [], deny: [] },
        autocompactThresholdRatio: 0.82,
        autocompactBufferRatio: 0.15,
        mcpServers: [],
        plugins: [],
        disabledSkillIds: [],
        disabledMemoryPaths: [],
        activeGatewayId: "cloud-control-plane",
        gateways: []
      },
      effectiveCatalog: {
        models: [],
        policy: {
          defaultPermissionMode: "auto",
          allowedPermissionModes: ["auto", "manual"],
          deniedTools: [],
          systemInstructionsPrefix: ""
        },
        webTools: {
          enabled: true,
          searchEnabled: true,
          fetchEnabled: true,
          searchProviderType: "deepseek",
          searchProviderName: "DeepSeek 官方联网搜索",
          fetchProviderType: "deepseek",
          fetchProviderName: "DeepSeek 官方联网搜索",
          defaultSearchCount: 10,
          maxFetchContentChars: 40000
        }
      }
    });

    render(
      <div>
        <ControlCenterProvidersSection />
        <PermissionSettingsSection />
      </div>
    );

    const summary = screen.getByTestId("org-web-tools-summary");
    expect(summary.textContent).toContain("组织联网工具");
    expect(summary.textContent).toContain("已启用");
    expect(summary.textContent).toContain("DeepSeek 官方联网搜索");
    const grid = screen.getByTestId("org-web-tools-grid");
    const searchCard = screen.getByTestId("org-web-tools-search-card");
    const fetchCard = screen.getByTestId("org-web-tools-fetch-card");
    expect(grid.contains(searchCard)).toBe(true);
    expect(grid.contains(fetchCard)).toBe(true);
    expect(searchCard.className).toContain("bg-sidebar");
    expect(searchCard.className).toContain("border-subtle");
    expect(searchCard.className).toContain("rounded-xl");
    expect(fetchCard.className).toContain("bg-sidebar");
    expect(fetchCard.className).toContain("border-subtle");
    expect(fetchCard.className).toContain("rounded-xl");
    expect(searchCard.textContent).toContain("网页搜索");
    expect(searchCard.textContent).toContain("DeepSeek 官方联网搜索");
    expect(fetchCard.textContent).toContain("网页抓取");
    expect(fetchCard.textContent).toContain("DeepSeek 官方联网搜索");
    // 聚焦或点击某个桶的「常用工具」后仅在该桶展示一组快捷添加标签 (#549)
    fireEvent.click(screen.getByTestId("tool-rule-quick-toggle-allow"));
    expect(screen.getAllByText("+web_search")).toHaveLength(1);
    expect(screen.getAllByText("+web_fetch")).toHaveLength(1);
  });

  it("renders separate disabled web tool cards without text sticking in ControlCenterProvidersSection (#163)", () => {
    useHarnessStore.setState({
      executionMode: "cloud",
      authStatus: "authenticated",
      currentUser: {
        id: "u1",
        email: "user@test.dev",
        displayName: "Tester",
        platformRole: "user",
        status: "active",
        createdAt: "2026-11-27T00:00:00.000Z"
      },
      effectiveCatalog: {
        models: [],
        policy: {
          defaultPermissionMode: "auto",
          allowedPermissionModes: ["auto", "manual"],
          deniedTools: [],
          systemInstructionsPrefix: ""
        },
        webTools: {
          enabled: false,
          searchEnabled: false,
          fetchEnabled: false,
          defaultSearchCount: 10,
          maxFetchContentChars: 40000
        }
      }
    });

    render(<ControlCenterProvidersSection />);

    const summary = screen.getByTestId("org-web-tools-summary");
    expect(summary.textContent).toContain("未开启");
    const searchCard = screen.getByTestId("org-web-tools-search-card");
    const fetchCard = screen.getByTestId("org-web-tools-fetch-card");
    expect(searchCard).not.toBe(fetchCard);
    expect(searchCard.textContent).toContain("网页搜索");
    expect(searchCard.textContent).toContain("未开放");
    expect(fetchCard.textContent).toContain("网页抓取");
    expect(fetchCard.textContent).toContain("未开放");
  });

  it("renders web_search source cards, web_fetch preview with truncation badge, and failure state in ToolCallCapsule", () => {
    useHarnessStore.setState({ viewDensity: "normal" });

    const { rerender } = render(
      <ToolCallCapsule
        type="tool-call"
        toolCallId="tc_search_1"
        toolName="web_search"
        args={{ query: "DeepSeek Search API" }}
        argsText='{"query":"DeepSeek Search API"}'
        result={JSON.stringify({
          providerId: "wtp_1",
          providerType: "deepseek",
          providerName: "DeepSeek",
          query: "DeepSeek Search API",
          results: [
            {
              title: "DeepSeek Search 指南",
              url: "https://api-docs.deepseek.com/zh-cn/guides/search/",
              snippet: "支持 site: 与精准匹配",
              score: 2.75
            }
          ],
          latencyMs: 65
        })}
        status={{ type: "complete" }}
        addResult={() => {}}
        resume={() => {}}
        respondToApproval={async () => {}}
      />
    );

    expect(screen.getByText('网页搜索 · "DeepSeek Search API"')).toBeTruthy();
    expect(screen.getByTestId("web-search-result-count").textContent).toBe("1 条结果");

    fireEvent.click(screen.getByRole("button"));
    const searchCard = screen.getByTestId("web-search-results-card");
    expect(searchCard.textContent).toContain("DeepSeek Search 指南");
    expect(searchCard.textContent).toContain("api-docs.deepseek.com");
    expect(searchCard.textContent).toContain("支持 site: 与精准匹配");
    expect(searchCard.textContent).not.toContain("相关度");
    expect(searchCard.textContent).not.toContain("2.75");

    rerender(
      <ToolCallCapsule
        type="tool-call"
        toolCallId="tc_fetch_1"
        toolName="web_fetch"
        args={{ url: "https://api-docs.deepseek.com/zh-cn/guides/web_tools/" }}
        argsText='{"url":"https://api-docs.deepseek.com/zh-cn/guides/web_tools/"}'
        result={JSON.stringify({
          providerId: "wtp_1",
          providerType: "deepseek",
          providerName: "DeepSeek",
          url: "https://api-docs.deepseek.com/zh-cn/guides/web_tools/",
          title: "Web Tools 文档",
          content: "# Web Tools\n正文预览内容",
          truncated: true,
          totalChars: 50000,
          latencyMs: 120
        })}
        status={{ type: "complete" }}
        addResult={() => {}}
        resume={() => {}}
        respondToApproval={async () => {}}
      />
    );

    expect(screen.getByText("网页抓取 · api-docs.deepseek.com")).toBeTruthy();
    const fetchCard = screen.getByTestId("web-fetch-result-card");
    expect(fetchCard.textContent).toContain("Web Tools 文档");
    expect(fetchCard.textContent).toContain("50000 字符（已截断）");
    expect(fetchCard.textContent).toContain("正文预览内容");

    rerender(
      <ToolCallCapsule
        type="tool-call"
        toolCallId="tc_fetch_err"
        toolName="web_fetch"
        args={{ url: "https://example.com/missing" }}
        argsText='{"url":"https://example.com/missing"}'
        result={JSON.stringify({
          ok: false,
          code: "PAGE_NOT_FOUND",
          error: "目标网页无法抓取、受站点访问策略限制或无有效正文内容"
        })}
        status={{ type: "complete" }}
        addResult={() => {}}
        resume={() => {}}
        respondToApproval={async () => {}}
      />
    );

    expect(screen.getByTestId("tool-call-failed-badge").textContent).toBe("失败");
    expect(screen.getByTestId("tool-call-error-output").textContent).toContain("目标网页无法抓取");
  });
});
