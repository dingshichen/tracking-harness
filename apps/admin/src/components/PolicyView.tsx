import React, { useEffect, useState } from "react";
import { Save, ShieldCheck } from "lucide-react";
import {
  DEFAULT_MCP_SECURITY_POLICY,
  type McpSecurityPolicy,
  type OrganizationSummary,
  type PermissionMode
} from "@tracking-harness/protocol";
import type { AdminControlCenterClient } from "../api/admin-client.js";
import { PanelCard } from "./AdminPrimitives.js";

const ALL_MODES: PermissionMode[] = ["code", "ask", "plan", "auto"];
const ALL_TRANSPORTS: Array<{ id: "stdio" | "streamable_http" | "sse"; label: string }> = [
  { id: "stdio", label: "Stdio (本地子进程)" },
  { id: "streamable_http", label: "Streamable HTTP" },
  { id: "sse", label: "SSE" }
];

function parseCommaList(raw: string): string[] {
  return Array.from(
    new Set(
      raw
        .split(/[\n,]/)
        .map((s) => s.trim())
        .filter(Boolean)
    )
  );
}

/**
 * 组织安全策略与容器资源池上限视图：默认与允许的权限模式、系统前置指令约束、沙箱容器配额与云沙箱 MCP 安全策略。
 * @author ding.shichen
 */
export const PolicyView: React.FC<{
  client: AdminControlCenterClient;
  canWrite: boolean;
}> = ({ client, canWrite }) => {
  const [org, setOrg] = useState<OrganizationSummary | null>(null);
  const [name, setName] = useState("");
  const [defaultMode, setDefaultMode] = useState<PermissionMode>("auto");
  const [allowedModes, setAllowedModes] = useState<PermissionMode[]>(ALL_MODES);
  const [maxSandboxes, setMaxSandboxes] = useState(20);
  const [maxRunning, setMaxRunning] = useState(10);
  const [sandboxImage, setSandboxImage] = useState("");
  const [prefix, setPrefix] = useState("");

  const [allowCustomMcp, setAllowCustomMcp] = useState(true);
  const [allowedTransports, setAllowedTransports] = useState<
    Array<"stdio" | "sse" | "streamable_http">
  >(["stdio", "sse", "streamable_http"]);
  const [allowedCommandsInput, setAllowedCommandsInput] = useState("");
  const [blockedCommandsInput, setBlockedCommandsInput] = useState("");
  const [allowedHostsInput, setAllowedHostsInput] = useState("");

  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const applyPolicyState = (policy?: McpSecurityPolicy) => {
    const p = policy ?? DEFAULT_MCP_SECURITY_POLICY;
    setAllowCustomMcp(p.allowCustomMcpInSandbox !== false);
    setAllowedTransports(
      p.allowedTransports.length > 0 ? p.allowedTransports : ["stdio", "sse", "streamable_http"]
    );
    setAllowedCommandsInput(p.allowedStdioCommands.join(", "));
    setBlockedCommandsInput(p.blockedStdioCommands.join(", "));
    setAllowedHostsInput(p.allowedRemoteHostPatterns.join(", "));
  };

  const load = async () => {
    setError(null);
    try {
      const data = await client.getOrganization();
      setOrg(data);
      setName(data.name);
      setDefaultMode(data.defaultPermissionMode);
      setAllowedModes(data.allowedPermissionModes);
      setMaxSandboxes(data.maxSandboxes);
      setMaxRunning(data.maxRunningSandboxes);
      setSandboxImage(data.sandboxImage);
      setPrefix(data.systemInstructionsPrefix);
      applyPolicyState(data.mcpPolicy);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const toggleAllowedMode = (mode: PermissionMode) => {
    if (!canWrite) return;
    setAllowedModes((prev) => {
      if (prev.includes(mode)) {
        return prev.length > 1 ? prev.filter((m) => m !== mode) : prev;
      }
      return [...prev, mode];
    });
  };

  const toggleAllowedTransport = (transport: "stdio" | "sse" | "streamable_http") => {
    if (!canWrite) return;
    setAllowedTransports((prev) => {
      if (prev.includes(transport)) {
        return prev.length > 1 ? prev.filter((t) => t !== transport) : prev;
      }
      return [...prev, transport];
    });
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canWrite) return;
    setSaving(true);
    setSavedNotice(false);
    setError(null);
    try {
      const nextMcpPolicy: McpSecurityPolicy = {
        allowCustomMcpInSandbox: allowCustomMcp,
        allowedTransports,
        allowedStdioCommands: parseCommaList(allowedCommandsInput),
        blockedStdioCommands: parseCommaList(blockedCommandsInput),
        allowedRemoteHostPatterns: parseCommaList(allowedHostsInput)
      };
      const updated = await client.updateOrganization({
        name: name.trim(),
        defaultPermissionMode: allowedModes.includes(defaultMode) ? defaultMode : allowedModes[0],
        allowedPermissionModes: allowedModes,
        maxSandboxes,
        maxRunningSandboxes: maxRunning,
        sandboxImage: sandboxImage.trim(),
        systemInstructionsPrefix: prefix,
        mcpPolicy: nextMcpPolicy
      });
      setOrg(updated);
      applyPolicyState(updated.mcpPolicy ?? nextMcpPolicy);
      setSavedNotice(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-4" data-testid="admin-policy-view">
      <div>
        <h1 className="font-editorial text-xl font-semibold">策略配置 Org Governance Policies</h1>
        <p className="text-xs" style={{ color: "var(--text-secondary)" }}>
          安全策略同步下发至工作区沙箱和客户端工作台，禁止使用组织未放行的权限模式，限制云沙箱 MCP 边界并自动注入全局规范前缀。
        </p>
      </div>

      {error && (
        <div role="alert" className="rounded-xl bg-red-500/10 px-3 py-2 text-xs text-red-500">
          {error}
        </div>
      )}

      {org && (
        <form onSubmit={(e) => void handleSave(e)} className="space-y-4 text-xs">
          <PanelCard title="组织全局安全基线">
            <div className="space-y-4">
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                <div>
                  <label className="mb-1 block font-medium" style={{ color: "var(--text-secondary)" }}>
                    组织名称
                  </label>
                  <input
                    type="text"
                    disabled={!canWrite}
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    className="w-full rounded-xl px-3 py-2 outline-none disabled:opacity-60"
                    style={{ backgroundColor: "var(--bg-composer)", border: "1px solid var(--border-subtle)" }}
                  />
                </div>
                <div>
                  <label className="mb-1 block font-medium" style={{ color: "var(--text-secondary)" }}>
                    默认权限模式
                  </label>
                  <select
                    disabled={!canWrite}
                    value={defaultMode}
                    onChange={(e) => setDefaultMode(e.target.value as PermissionMode)}
                    className="w-full rounded-xl px-3 py-2 outline-none disabled:opacity-60"
                    style={{ backgroundColor: "var(--bg-composer)", border: "1px solid var(--border-subtle)" }}
                  >
                    {ALL_MODES.map((m) => (
                      <option key={m} value={m}>
                        {m}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div>
                <div className="mb-1.5 font-medium" style={{ color: "var(--text-secondary)" }}>
                  允许使用的权限模式
                </div>
                <div className="flex flex-wrap gap-2">
                  {ALL_MODES.map((m) => {
                    const checked = allowedModes.includes(m);
                    return (
                      <button
                        key={m}
                        type="button"
                        disabled={!canWrite}
                        onClick={() => toggleAllowedMode(m)}
                        className="rounded-xl px-3 py-1.5 font-medium disabled:opacity-60"
                        style={{
                          backgroundColor: checked ? "var(--accent-soft)" : "var(--bg-sidebar)",
                          color: checked ? "var(--accent)" : "var(--text-secondary)",
                          border: "1px solid var(--border-subtle)"
                        }}
                      >
                        {checked ? `✓ ${m}` : m}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                <div>
                  <label className="mb-1 block font-medium" style={{ color: "var(--text-secondary)" }}>
                    最大工作区总数
                  </label>
                  <input
                    type="number"
                    min={1}
                    disabled={!canWrite}
                    value={maxSandboxes}
                    onChange={(e) => setMaxSandboxes(Number(e.target.value))}
                    className="font-code w-full rounded-xl px-3 py-2 outline-none disabled:opacity-60"
                    style={{ backgroundColor: "var(--bg-composer)", border: "1px solid var(--border-subtle)" }}
                  />
                </div>
                <div>
                  <label className="mb-1 block font-medium" style={{ color: "var(--text-secondary)" }}>
                    最大同时运行沙箱数
                  </label>
                  <input
                    type="number"
                    min={1}
                    disabled={!canWrite}
                    value={maxRunning}
                    onChange={(e) => setMaxRunning(Number(e.target.value))}
                    className="font-code w-full rounded-xl px-3 py-2 outline-none disabled:opacity-60"
                    style={{ backgroundColor: "var(--bg-composer)", border: "1px solid var(--border-subtle)" }}
                  />
                </div>
                <div>
                  <label className="mb-1 block font-medium" style={{ color: "var(--text-secondary)" }}>
                    默认沙箱容器镜像
                  </label>
                  <input
                    type="text"
                    disabled={!canWrite}
                    value={sandboxImage}
                    onChange={(e) => setSandboxImage(e.target.value)}
                    className="font-code w-full rounded-xl px-3 py-2 outline-none disabled:opacity-60"
                    style={{ backgroundColor: "var(--bg-composer)", border: "1px solid var(--border-subtle)" }}
                  />
                </div>
              </div>

              <div>
                <label className="mb-1 block font-medium" style={{ color: "var(--text-secondary)" }}>
                  组织强制前置 System Prompt 约束
                </label>
                <textarea
                  rows={4}
                  disabled={!canWrite}
                  value={prefix}
                  onChange={(e) => setPrefix(e.target.value)}
                  placeholder="例如：始终遵守公司安全红线，禁止外发未授权源码..."
                  className="w-full rounded-xl p-3 outline-none disabled:opacity-60"
                  style={{ backgroundColor: "var(--bg-composer)", border: "1px solid var(--border-subtle)" }}
                />
              </div>
            </div>
          </PanelCard>

          <PanelCard title="云沙箱 MCP 安全策略 Cloud Sandbox MCP Policy">
            <div className="space-y-4" data-testid="admin-mcp-policy-card">
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-2.5" style={{ backgroundColor: "var(--bg-sidebar)" }}>
                <div className="flex items-center gap-2">
                  <ShieldCheck className="h-4 w-4 shrink-0" style={{ color: "var(--accent)" }} />
                  <div>
                    <div className="font-medium">允许成员在云端沙箱使用目录外自定义 MCP</div>
                    <div className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                      关闭后，云端沙箱仅放行在「MCP 目录」中发布的组织推荐连接器（完全一致的命令或 URL）。
                    </div>
                  </div>
                </div>
                <label className="flex cursor-pointer items-center gap-2">
                  <input
                    type="checkbox"
                    aria-label="允许成员在云端沙箱使用目录外自定义 MCP"
                    disabled={!canWrite}
                    checked={allowCustomMcp}
                    onChange={(e) => setAllowCustomMcp(e.target.checked)}
                  />
                  <span>{allowCustomMcp ? "允许自定义" : "仅限组织目录"}</span>
                </label>
              </div>

              <div>
                <div className="mb-1.5 font-medium" style={{ color: "var(--text-secondary)" }}>
                  云沙箱允许的 MCP 传输协议
                </div>
                <div className="flex flex-wrap gap-2">
                  {ALL_TRANSPORTS.map((tr) => {
                    const checked = allowedTransports.includes(tr.id);
                    return (
                      <button
                        key={tr.id}
                        type="button"
                        disabled={!canWrite}
                        onClick={() => toggleAllowedTransport(tr.id)}
                        className="rounded-xl px-3 py-1.5 font-medium disabled:opacity-60"
                        style={{
                          backgroundColor: checked ? "var(--accent-soft)" : "var(--bg-sidebar)",
                          color: checked ? "var(--accent)" : "var(--text-secondary)",
                          border: "1px solid var(--border-subtle)"
                        }}
                      >
                        {checked ? `✓ ${tr.label}` : tr.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                <div>
                  <label className="mb-1 block font-medium" style={{ color: "var(--text-secondary)" }}>
                    Stdio 允许命令白名单（留空不限）
                  </label>
                  <input
                    type="text"
                    aria-label="Stdio 允许命令白名单"
                    disabled={!canWrite}
                    value={allowedCommandsInput}
                    onChange={(e) => setAllowedCommandsInput(e.target.value)}
                    placeholder="npx, uvx, node"
                    className="font-code w-full rounded-xl px-3 py-2 outline-none disabled:opacity-60"
                    style={{ backgroundColor: "var(--bg-composer)", border: "1px solid var(--border-subtle)" }}
                  />
                </div>
                <div>
                  <label className="mb-1 block font-medium" style={{ color: "var(--text-secondary)" }}>
                    Stdio 禁止命令黑名单
                  </label>
                  <input
                    type="text"
                    aria-label="Stdio 禁止命令黑名单"
                    disabled={!canWrite}
                    value={blockedCommandsInput}
                    onChange={(e) => setBlockedCommandsInput(e.target.value)}
                    placeholder="bash, sh, powershell, cmd"
                    className="font-code w-full rounded-xl px-3 py-2 outline-none disabled:opacity-60"
                    style={{ backgroundColor: "var(--bg-composer)", border: "1px solid var(--border-subtle)" }}
                  />
                </div>
                <div>
                  <label className="mb-1 block font-medium" style={{ color: "var(--text-secondary)" }}>
                    远程主机白名单（留空不限）
                  </label>
                  <input
                    type="text"
                    aria-label="远程主机白名单"
                    disabled={!canWrite}
                    value={allowedHostsInput}
                    onChange={(e) => setAllowedHostsInput(e.target.value)}
                    placeholder="mcp.example.com, *.internal.corp"
                    className="font-code w-full rounded-xl px-3 py-2 outline-none disabled:opacity-60"
                    style={{ backgroundColor: "var(--bg-composer)", border: "1px solid var(--border-subtle)" }}
                  />
                </div>
              </div>
            </div>
          </PanelCard>

          {canWrite && (
            <div className="flex items-center justify-end gap-3">
              {savedNotice && <span className="text-green-600">已保存策略并同步生效</span>}
              <button
                type="submit"
                disabled={saving}
                className="flex items-center gap-1.5 rounded-xl px-4 py-2 font-medium text-white disabled:opacity-50"
                style={{ backgroundColor: "var(--accent)" }}
              >
                <Save className="h-3.5 w-3.5" />
                <span>{saving ? "保存中..." : "保存组织策略"}</span>
              </button>
            </div>
          )}
        </form>
      )}
    </div>
  );
};
