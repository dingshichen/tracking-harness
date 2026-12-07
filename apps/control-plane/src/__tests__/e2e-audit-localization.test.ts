import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * 端到端审计脚本中文化定位器同步与全栈动态端口隔离回归测试。
 * @author ding.shichen
 */
const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(CURRENT_DIR, "..", "..", "..", "..");
const UX_AUDIT_DIR = path.join(REPO_ROOT, "tests", "e2e");
const VERIFY_RUNNER_PATH = path.join(REPO_ROOT, "scripts", "autopilot", "run-fullstack-verify.mjs");

function collectE2eMjsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectE2eMjsFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith(".mjs")) {
      out.push(fullPath);
    }
  }
  return out.sort();
}

describe("E2E ux-audit localization & port isolation (#144)", () => {
  it("contains zero stale English selectors/assertions removed by UI localization", () => {
    const files = collectE2eMjsFiles(UX_AUDIT_DIR).map((filePath) => ({
      relPath: path.relative(REPO_ROOT, filePath),
      text: fs.readFileSync(filePath, "utf8")
    }));
    expect(files.length).toBeGreaterThan(0);
    const content = files.map((f) => f.text).join("\n");

    const stalePatterns = [
      'aria-label="Organization Name"',
      'aria-label="Admin Display Name"',
      'aria-label="Left Sidebar"',
      'aria-label="Send message"',
      'getByRole("button", { name: "Send message"',
      'aria-label="Live Execution Plan"',
      'name: "Collapse execution plan"',
      'name: "Expand execution plan"',
      'title="Open Side Chat (Ctrl+;)"',
      'aria-label="Ask side question"',
      "Ask a quick verification question without altering your main task thread.",
      'aria-label="Add context"',
      'name: "Connectors"',
      'No MCP connectors configured',
      'aria-label="MCP Connector Name"',
      'aria-label="MCP Transport"',
      'aria-label="MCP Server URL"',
      'aria-label="MCP Description"',
      'aria-label="MCP Command"',
      'aria-label="MCP Arguments"',
      'name: "Update Connector"',
      'getByText("On", { exact: true })',
      'aria-label="Browse MCP Templates"',
      'aria-label="Use template Context7"',
      'aria-label="Env key 1"',
      'aria-label="Header key 1"',
      'aria-label="Header value 1"',
      'aria-label="Add Plugin"',
      'aria-label="Plugin Name"',
      'aria-label="Plugin Description"',
      'aria-label="Include connector Stub Live E2E"',
      'name: "Save Plugin"',
      'aria-label="Enable plugin E2E Docs Suite"',
      'aria-label="Enable connector Stub Live E2E"',
      'aria-label="Delete plugin E2E Docs Suite"',
      'aria-label="Upload files or photos"',
      'name: "Add folder"',
      'aria-label="Workspace directory path"',
      "Mounted folder: ${validWorkspaceRoot}",
      'badgeText !== "Awaiting input"',
      "Resolve the pending prompt above to continue...",
      "text=Live Execution Plan",
      'title="Code workbench mode (</>)"',
      'aria-label="Diff Reviewer"',
      'aria-label="Select diff file"',
      'placeholder^="Inline comment on line"',
      'placeholder="Inline comment on line 1..."',
      'aria-label^="Delete inline comment"',
      'expectedSubmitText: "Wait for turn to finish"',
      "Submit 2 Comment(s)",
      "Submit 1 Comment(s)",
      'name: "Split"',
      'name: "Inline"',
      'title="Chat & Cowork mode"',
      'hasText: "Terminal 1"',
      'aria-label="Clear side chat"',
      'includes("Thinking...")',
      'includes("Click to open Context Inspector")',
      'includes("Click to collapse Context Inspector")',
      '!== "Expand left sidebar"',
      '!== "Expand right inspector"',
      'startsWith("Context:")',
      'placeholder*="Daily Digest"',
      'placeholder*="Autonomous prompt"',
      'includes("webhook on")',
      'name: "Save Changes"',
      'placeholder*="Cron expression"',
      "text=Routine added.",
      '!== "Close built-in browser"',
      '!== "Browser address"',
      'No file edits recorded in this session yet.',
      'failedBadgeText !== "Failed"',
      "text=Desktop mode runs locally via Local Daemon",
      'envText !== "Local Daemon"',
      'hostLabelText !== "This computer"',
      'aria-label="Custom Provider Protocol"',
      'aria-label="Custom Provider Name"',
      'aria-label="Custom Provider Base URL"',
      'aria-label="Custom Provider API Key"',
      'aria-label="Custom Provider API Key Env"',
      'aria-label="Enable custom model desktop-direct-e2e"',
      'button:has-text("Save & Fetch Models")',
      'button:has-text("Use")',
      "text=Active",
      'name: /Env Var/i',
      'name: "Update preset Frontend Renamed"',
      'name: "New session with preset Frontend Renamed"',
      'includes("Clarification Needed")',
      'includes("Task Completed")',
      'getByText("Project Scope"',
      'name: "Preview SKILL.md for e2e-toggle-skill"',
      'name: "Disable memory Project AGENTS.md"',
      'includes("No USD billing")',
      'button:has-text("轮换 Webhook Secret")',
      'includes("http:// or https://")',
      'button:has-text("Continue")',
      'hasText: "Terminal 2"',
      'Discovered Skills (${expectedCount})',
      'result.paneText.includes("回合结束后可提交")',
      "page.locator('button[aria-label=\"前往设置配置模型\"]').click()"
    ];

    for (const pattern of stalePatterns) {
      const hitFile = files.find((f) => f.text.includes(pattern));
      expect(
        Boolean(hitFile),
        `发现未中文化的过期断言或选择器 (${hitFile?.relPath ?? "unknown"}): ${pattern}`
      ).toBe(false);
    }

    // 关键中文化定位器应已就绪
    expect(content).toContain('aria-label="组织名称"');
    expect(content).toContain('aria-label="管理员名称"');
    expect(content).toContain('aria-label="左侧导航栏"');
    expect(content).toContain('aria-label="发送消息"');
    expect(content).toContain('aria-label="添加上下文"');
    expect(content).toContain('aria-label="Diff 审查"');
    expect(content).toContain('startsWith("上下文：")');
    expect(content).toContain('button:has-text("轮换 Webhook 密钥")');
  });

  it("allocates 5 unique valid isolated ports concurrently without hardcoding", async () => {
    const mod = await import(pathToFileURL(VERIFY_RUNNER_PATH).href);
    expect(typeof mod.allocateIsolatedPorts).toBe("function");

    const [allocA, allocB] = await Promise.all([
      mod.allocateIsolatedPorts("127.0.0.1"),
      mod.allocateIsolatedPorts("127.0.0.1")
    ]);

    for (const alloc of [allocA, allocB]) {
      const values = [alloc.server, alloc.controlPlane, alloc.web, alloc.desktop, alloc.admin];
      expect(new Set(values).size).toBe(5);
      for (const port of values) {
        expect(Number.isInteger(port)).toBe(true);
        expect(port).toBeGreaterThan(1024);
        expect(port).toBeLessThanOrEqual(65535);
      }
    }
  });
});
