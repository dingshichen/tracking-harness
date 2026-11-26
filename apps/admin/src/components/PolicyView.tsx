import React, { useEffect, useMemo, useState } from "react";
import { Plus, RotateCcw, Save, ShieldAlert, ShieldCheck, X } from "lucide-react";
import {
  DEFAULT_MCP_SECURITY_POLICY,
  normalizeToolRulePatternList,
  type McpSecurityPolicy,
  type OrganizationSummary,
  type PermissionMode
} from "@tracking-harness/protocol";
import type { AdminControlCenterClient } from "../api/admin-client.js";
import { PanelCard, StatusBadge } from "./AdminPrimitives.js";

const ALL_MODES: PermissionMode[] = ["code", "ask", "plan", "auto"];
const ALL_TRANSPORTS: Array<{ id: "stdio" | "streamable_http" | "sse"; label: string }> = [
  { id: "stdio", label: "Stdio (本地子进程)" },
  { id: "streamable_http", label: "Streamable HTTP" },
  { id: "sse", label: "SSE" }
];
const SUGGESTED_SENSITIVE_TOOLS = ["execute", "delete", "edit_file", "write_file", "browser_*", "mcp__*"];

interface PolicyDraftSnapshot {
  name: string;
  defaultMode: PermissionMode;
  allowedModes: PermissionMode[];
  deniedTools: string[];
  maxSandboxes: number;
  maxRunning: number;
  sandboxImage: string;
  prefix: string;
  allowCustomMcp: boolean;
  allowedTransports: Array<"stdio" | "sse" | "streamable_http">;
  allowedCommandsInput: string;
  blockedCommandsInput: string;
  allowedHostsInput: string;
}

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

function normalizeOrgSnapshot(org: OrganizationSummary): PolicyDraftSnapshot {
  const allowed = ALL_MODES.filter((m) => org.allowedPermissionModes.includes(m));
  const safeAllowed = allowed.length > 0 ? allowed : [...ALL_MODES];
  const safeDefault = safeAllowed.includes(org.defaultPermissionMode)
    ? org.defaultPermissionMode
    : safeAllowed[0]!;
  const p = org.mcpPolicy ?? DEFAULT_MCP_SECURITY_POLICY;
  const transports = ALL_TRANSPORTS.map((t) => t.id).filter((id) =>
    p.allowedTransports.includes(id)
  );
  return {
    name: org.name.trim(),
    defaultMode: safeDefault,
    allowedModes: safeAllowed,
    deniedTools: normalizeToolRulePatternList(org.deniedTools ?? []),
    maxSandboxes: org.maxSandboxes,
    maxRunning: org.maxRunningSandboxes,
    sandboxImage: org.sandboxImage.trim(),
    prefix: org.systemInstructionsPrefix,
    allowCustomMcp: p.allowCustomMcpInSandbox !== false,
    allowedTransports:
      transports.length > 0 ? transports : ["stdio", "streamable_http", "sse"],
    allowedCommandsInput: p.allowedStdioCommands.join(", "),
    blockedCommandsInput: p.blockedStdioCommands.join(", "),
    allowedHostsInput: p.allowedRemoteHostPatterns.join(", ")
  };
}

function serializeComparableSnapshot(draft: PolicyDraftSnapshot): string {
  const allowed = ALL_MODES.filter((m) => draft.allowedModes.includes(m));
  const safeAllowed = allowed.length > 0 ? allowed : [...ALL_MODES];
  const safeDefault = safeAllowed.includes(draft.defaultMode)
    ? draft.defaultMode
    : safeAllowed[0]!;
  const transports = ALL_TRANSPORTS.map((t) => t.id).filter((id) =>
    draft.allowedTransports.includes(id)
  );
  return JSON.stringify({
    name: draft.name.trim(),
    defaultMode: safeDefault,
    allowedModes: safeAllowed,
    deniedTools: normalizeToolRulePatternList(draft.deniedTools),
    maxSandboxes: draft.maxSandboxes,
    maxRunning: draft.maxRunning,
    sandboxImage: draft.sandboxImage.trim(),
    prefix: draft.prefix,
    allowCustomMcp: draft.allowCustomMcp,
    allowedTransports: transports,
    allowedStdioCommands: parseCommaList(draft.allowedCommandsInput),
    blockedStdioCommands: parseCommaList(draft.blockedCommandsInput),
    allowedRemoteHostPatterns: parseCommaList(draft.allowedHostsInput)
  });
}

/**
 * 组织安全策略与容器资源池上限视图：默认与允许的权限模式、组织级禁用工具黑名单、系统前置指令约束、沙箱容器配额与云沙箱 MCP 安全策略。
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
  const [deniedTools, setDeniedTools] = useState<string[]>([]);
  const [toolPatternDraft, setToolPatternDraft] = useState("");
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

  const applyOrgSnapshot = (data: OrganizationSummary) => {
    const snap = normalizeOrgSnapshot(data);
    setName(snap.name);
    setDefaultMode(snap.defaultMode);
    setAllowedModes(snap.allowedModes);
    setDeniedTools(snap.deniedTools);
    setToolPatternDraft("");
    setMaxSandboxes(snap.maxSandboxes);
    setMaxRunning(snap.maxRunning);
    setSandboxImage(snap.sandboxImage);
    setPrefix(snap.prefix);
    setAllowCustomMcp(snap.allowCustomMcp);
    setAllowedTransports(snap.allowedTransports);
    setAllowedCommandsInput(snap.allowedCommandsInput);
    setBlockedCommandsInput(snap.blockedCommandsInput);
    setAllowedHostsInput(snap.allowedHostsInput);
  };

  const load = async () => {
    setError(null);
    try {
      const data = await client.getOrganization();
      setOrg(data);
      applyOrgSnapshot(data);
      setSavedNotice(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const savedSignature = useMemo(
    () => (org ? serializeComparableSnapshot(normalizeOrgSnapshot(org)) : ""),
    [org]
  );

  const draftSignature = serializeComparableSnapshot({
    name,
    defaultMode,
    allowedModes,
    deniedTools,
    maxSandboxes,
    maxRunning,
    sandboxImage,
    prefix,
    allowCustomMcp,
    allowedTransports,
    allowedCommandsInput,
    blockedCommandsInput,
    allowedHostsInput
  });

  const isDirty = Boolean(org && draftSignature !== savedSignature);

  const toggleAllowedMode = (mode: PermissionMode) => {
    if (!canWrite) return;
    setSavedNotice(false);
    const isRemoving = allowedModes.includes(mode);
    if (isRemoving && allowedModes.length <= 1) return;
    const next = isRemoving
      ? allowedModes.filter((m) => m !== mode)
      : ALL_MODES.filter((m) => allowedModes.includes(m) || m === mode);
    setAllowedModes(next);
    if (!next.includes(defaultMode)) {
      setDefaultMode(next[0]!);
    }
  };

  const toggleAllowedTransport = (transport: "stdio" | "sse" | "streamable_http") => {
    if (!canWrite) return;
    setSavedNotice(false);
    setAllowedTransports((prev) => {
      if (prev.includes(transport)) {
        return prev.length > 1 ? prev.filter((t) => t !== transport) : prev;
      }
      return ALL_TRANSPORTS.map((t) => t.id).filter((id) => prev.includes(id) || id === transport);
    });
  };

  const addDeniedToolPattern = (patternRaw: string) => {
    if (!canWrite) return;
    const parts = patternRaw
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length === 0) return;
    setSavedNotice(false);
    setDeniedTools((prev) => normalizeToolRulePatternList([...prev, ...parts]));
    setToolPatternDraft("");
  };

  const removeDeniedToolPattern = (pattern: string) => {
    if (!canWrite) return;
    setSavedNotice(false);
    setDeniedTools((prev) => prev.filter((item) => item !== pattern));
  };

  const handleDiscard = () => {
    if (!org || saving) return;
    applyOrgSnapshot(org);
    setSavedNotice(false);
    setError(null);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canWrite) return;
    setSaving(true);
    setSavedNotice(false);
    setError(null);
    try {
      const nextAllowed = ALL_MODES.filter((m) => allowedModes.includes(m));
      const safeAllowed = nextAllowed.length > 0 ? nextAllowed : [...ALL_MODES];
      const safeDefault = safeAllowed.includes(defaultMode) ? defaultMode : safeAllowed[0]!;
      const nextMcpPolicy: McpSecurityPolicy = {
        allowCustomMcpInSandbox: allowCustomMcp,
        allowedTransports: ALL_TRANSPORTS.map((t) => t.id).filter((id) =>
          allowedTransports.includes(id)
        ),
        allowedStdioCommands: parseCommaList(allowedCommandsInput),
        blockedStdioCommands: parseCommaList(blockedCommandsInput),
        allowedRemoteHostPatterns: parseCommaList(allowedHostsInput)
      };
      const updated = await client.updateOrganization({
        name: name.trim(),
        defaultPermissionMode: safeDefault,
        allowedPermissionModes: safeAllowed,
        deniedTools: normalizeToolRulePatternList(deniedTools),
        maxSandboxes,
        maxRunningSandboxes: maxRunning,
        sandboxImage: sandboxImage.trim(),
        systemInstructionsPrefix: prefix,
        mcpPolicy: nextMcpPolicy
      });
      const normalizedUpdated: OrganizationSummary = {
        ...updated,
        mcpPolicy: updated.mcpPolicy ?? nextMcpPolicy
      };
      setOrg(normalizedUpdated);
      applyOrgSnapshot(normalizedUpdated);
      setSavedNotice(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const visibleAllowedModes = ALL_MODES.filter((m) => allowedModes.includes(m));
  const effectiveDefaultMode = visibleAllowedModes.includes(defaultMode)
    ? defaultMode
    : (visibleAllowedModes[0] ?? "auto");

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
          {canWrite && (
            <div
              className="sticky top-0 z-20 -mx-1 px-1 py-1"
              style={{ backgroundColor: "var(--bg-canvas)" }}
            >
              <div
                data-testid="policy-save-bar"
                className="flex flex-wrap items-center justify-between gap-3 rounded-2xl px-4 py-2.5 transition-colors"
                style={{
                  backgroundColor: "var(--bg-elevated)",
                  border: isDirty
                    ? "1px solid var(--accent)"
                    : "1px solid var(--border-subtle)",
                  boxShadow: isDirty
                    ? "var(--shadow-popover)"
                    : "0 2px 10px rgba(0, 0, 0, 0.04)"
                }}
              >
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  {isDirty ? (
                    <>
                      <StatusBadge tone="warn" label="存在未保存变更" />
                      <span data-testid="policy-unsaved-notice" style={{ color: "var(--text-secondary)" }}>
                        策略草稿尚未保存，点击右侧「保存组织策略」后同步生效
                      </span>
                    </>
                  ) : savedNotice ? (
                    <>
                      <StatusBadge tone="success" label="已同步" />
                      <span data-testid="policy-saved-notice" style={{ color: "var(--status-success-fg)" }}>
                        已保存策略并同步生效
                      </span>
                    </>
                  ) : (
                    <>
                      <StatusBadge tone="neutral" label="已同步" />
                      <span style={{ color: "var(--text-secondary)" }}>
                        当前安全基线与云沙箱 MCP 策略已与组织配置同步
                      </span>
                    </>
                  )}
                </div>

                <div className="flex shrink-0 items-center gap-2">
                  {isDirty && (
                    <button
                      type="button"
                      disabled={saving}
                      data-testid="policy-discard-btn"
                      onClick={handleDiscard}
                      className="flex items-center gap-1.5 rounded-xl px-3 py-1.5 font-medium hover:bg-[var(--bg-hover)] disabled:opacity-50"
                      style={{
                        backgroundColor: "var(--bg-sidebar)",
                        color: "var(--text-primary)",
                        border: "1px solid var(--border-subtle)"
                      }}
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                      <span>放弃修改</span>
                    </button>
                  )}
                  <button
                    type="submit"
                    disabled={saving || !isDirty}
                    className="flex items-center gap-1.5 rounded-xl px-4 py-1.5 font-medium text-white transition-opacity disabled:opacity-45"
                    style={{ backgroundColor: "var(--accent)" }}
                  >
                    <Save className="h-3.5 w-3.5" />
                    <span>{saving ? "保存中..." : "保存组织策略"}</span>
                  </button>
                </div>
              </div>
            </div>
          )}

          <PanelCard title="组织全局安全基线">
            <div className="space-y-4">
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                <div>
                  <label
                    htmlFor="org-policy-name"
                    className="mb-1 block font-medium"
                    style={{ color: "var(--text-secondary)" }}
                  >
                    组织名称
                  </label>
                  <input
                    id="org-policy-name"
                    type="text"
                    disabled={!canWrite}
                    value={name}
                    onChange={(e) => {
                      setSavedNotice(false);
                      setName(e.target.value);
                    }}
                    className="w-full rounded-xl px-3 py-2 outline-none disabled:opacity-60"
                    style={{ backgroundColor: "var(--bg-composer)", border: "1px solid var(--border-subtle)" }}
                  />
                </div>
                <div>
                  <label
                    htmlFor="org-policy-default-mode"
                    className="mb-1 block font-medium"
                    style={{ color: "var(--text-secondary)" }}
                  >
                    默认权限模式
                  </label>
                  <select
                    id="org-policy-default-mode"
                    aria-label="默认权限模式"
                    disabled={!canWrite}
                    value={effectiveDefaultMode}
                    onChange={(e) => {
                      setSavedNotice(false);
                      setDefaultMode(e.target.value as PermissionMode);
                    }}
                    className="w-full rounded-xl px-3 py-2 outline-none disabled:opacity-60"
                    style={{ backgroundColor: "var(--bg-composer)", border: "1px solid var(--border-subtle)" }}
                  >
                    {visibleAllowedModes.map((m) => (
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

              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <label
                    htmlFor="org-denied-tools-input"
                    className="flex items-center gap-1.5 font-medium"
                    style={{ color: "var(--text-secondary)" }}
                  >
                    <ShieldAlert className="h-3.5 w-3.5 text-red-500" />
                    <span>组织级强制禁用工具黑名单 (Denied Tools)</span>
                  </label>
                  <span className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                    优先级最高，支持 * 通配符（如 mcp__*），不可被个人放行
                  </span>
                </div>

                {deniedTools.length > 0 ? (
                  <div className="flex flex-wrap gap-1.5" data-testid="policy-denied-tools-list">
                    {deniedTools.map((pattern) => (
                      <span
                        key={pattern}
                        className="font-code inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px]"
                        style={{
                          backgroundColor: "var(--status-danger-bg)",
                          color: "var(--status-danger-fg)",
                          border: "1px solid var(--border-subtle)"
                        }}
                      >
                        <span>{pattern}</span>
                        {canWrite && (
                          <button
                            type="button"
                            aria-label={`移除禁用工具 ${pattern}`}
                            onClick={() => removeDeniedToolPattern(pattern)}
                            className="rounded p-0.5 hover:opacity-75"
                          >
                            <X className="h-3 w-3" />
                          </button>
                        )}
                      </span>
                    ))}
                  </div>
                ) : (
                  <div
                    className="rounded-xl px-3 py-2 text-[11px]"
                    style={{ backgroundColor: "var(--bg-sidebar)", color: "var(--text-muted)" }}
                  >
                    当前未配置组织级禁用工具规则
                  </div>
                )}

                {canWrite && (
                  <div className="space-y-2">
                    <div className="flex gap-2">
                      <input
                        id="org-denied-tools-input"
                        data-testid="policy-denied-tools-input"
                        type="text"
                        value={toolPatternDraft}
                        onChange={(e) => {
                          setSavedNotice(false);
                          setToolPatternDraft(e.target.value);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            addDeniedToolPattern(toolPatternDraft);
                          }
                        }}
                        placeholder="输入工具名或通配符，例如 execute、delete、mcp__danger_*"
                        className="font-code min-w-0 flex-1 rounded-xl px-3 py-1.5 outline-none"
                        style={{ backgroundColor: "var(--bg-composer)", border: "1px solid var(--border-subtle)" }}
                      />
                      <button
                        type="button"
                        data-testid="policy-denied-tools-add-btn"
                        onClick={() => addDeniedToolPattern(toolPatternDraft)}
                        className="flex shrink-0 items-center gap-1 rounded-xl px-3 py-1.5 font-medium"
                        style={{
                          backgroundColor: "var(--bg-sidebar)",
                          color: "var(--text-primary)",
                          border: "1px solid var(--border-subtle)"
                        }}
                      >
                        <Plus className="h-3.5 w-3.5" />
                        <span>添加规则</span>
                      </button>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                      <span style={{ color: "var(--text-muted)" }}>快捷添加：</span>
                      {SUGGESTED_SENSITIVE_TOOLS.map((preset) => {
                        const exists = deniedTools.includes(preset);
                        return (
                          <button
                            key={preset}
                            type="button"
                            disabled={exists}
                            onClick={() => addDeniedToolPattern(preset)}
                            className="font-code rounded-lg px-2 py-0.5 transition disabled:opacity-45"
                            style={{
                              backgroundColor: "var(--bg-sidebar)",
                              color: "var(--text-secondary)",
                              border: "1px solid var(--border-subtle)"
                            }}
                          >
                            + {preset}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>

              <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                <div>
                  <label
                    htmlFor="org-policy-max-sandboxes"
                    className="mb-1 block font-medium"
                    style={{ color: "var(--text-secondary)" }}
                  >
                    最大工作区总数
                  </label>
                  <input
                    id="org-policy-max-sandboxes"
                    type="number"
                    min={1}
                    disabled={!canWrite}
                    value={maxSandboxes}
                    onChange={(e) => {
                      setSavedNotice(false);
                      setMaxSandboxes(Number(e.target.value));
                    }}
                    className="font-code w-full rounded-xl px-3 py-2 outline-none disabled:opacity-60"
                    style={{ backgroundColor: "var(--bg-composer)", border: "1px solid var(--border-subtle)" }}
                  />
                </div>
                <div>
                  <label
                    htmlFor="org-policy-max-running"
                    className="mb-1 block font-medium"
                    style={{ color: "var(--text-secondary)" }}
                  >
                    最大同时运行沙箱数
                  </label>
                  <input
                    id="org-policy-max-running"
                    type="number"
                    min={1}
                    disabled={!canWrite}
                    value={maxRunning}
                    onChange={(e) => {
                      setSavedNotice(false);
                      setMaxRunning(Number(e.target.value));
                    }}
                    className="font-code w-full rounded-xl px-3 py-2 outline-none disabled:opacity-60"
                    style={{ backgroundColor: "var(--bg-composer)", border: "1px solid var(--border-subtle)" }}
                  />
                </div>
                <div>
                  <label
                    htmlFor="org-policy-sandbox-image"
                    className="mb-1 block font-medium"
                    style={{ color: "var(--text-secondary)" }}
                  >
                    默认沙箱容器镜像
                  </label>
                  <input
                    id="org-policy-sandbox-image"
                    type="text"
                    disabled={!canWrite}
                    value={sandboxImage}
                    onChange={(e) => {
                      setSavedNotice(false);
                      setSandboxImage(e.target.value);
                    }}
                    className="font-code w-full rounded-xl px-3 py-2 outline-none disabled:opacity-60"
                    style={{ backgroundColor: "var(--bg-composer)", border: "1px solid var(--border-subtle)" }}
                  />
                </div>
              </div>

              <div>
                <label
                  htmlFor="org-policy-system-prefix"
                  className="mb-1 block font-medium"
                  style={{ color: "var(--text-secondary)" }}
                >
                  组织强制前置 System Prompt 约束
                </label>
                <textarea
                  id="org-policy-system-prefix"
                  rows={4}
                  disabled={!canWrite}
                  value={prefix}
                  onChange={(e) => {
                    setSavedNotice(false);
                    setPrefix(e.target.value);
                  }}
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
                    onChange={(e) => {
                      setSavedNotice(false);
                      setAllowCustomMcp(e.target.checked);
                    }}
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
                  <label
                    htmlFor="org-mcp-allowed-commands"
                    className="mb-1 block font-medium"
                    style={{ color: "var(--text-secondary)" }}
                  >
                    Stdio 允许命令白名单（留空不限）
                  </label>
                  <input
                    id="org-mcp-allowed-commands"
                    type="text"
                    aria-label="Stdio 允许命令白名单"
                    disabled={!canWrite}
                    value={allowedCommandsInput}
                    onChange={(e) => {
                      setSavedNotice(false);
                      setAllowedCommandsInput(e.target.value);
                    }}
                    placeholder="npx, uvx, node"
                    className="font-code w-full rounded-xl px-3 py-2 outline-none disabled:opacity-60"
                    style={{ backgroundColor: "var(--bg-composer)", border: "1px solid var(--border-subtle)" }}
                  />
                </div>
                <div>
                  <label
                    htmlFor="org-mcp-blocked-commands"
                    className="mb-1 block font-medium"
                    style={{ color: "var(--text-secondary)" }}
                  >
                    Stdio 禁止命令黑名单
                  </label>
                  <input
                    id="org-mcp-blocked-commands"
                    type="text"
                    aria-label="Stdio 禁止命令黑名单"
                    disabled={!canWrite}
                    value={blockedCommandsInput}
                    onChange={(e) => {
                      setSavedNotice(false);
                      setBlockedCommandsInput(e.target.value);
                    }}
                    placeholder="bash, sh, powershell, cmd"
                    className="font-code w-full rounded-xl px-3 py-2 outline-none disabled:opacity-60"
                    style={{ backgroundColor: "var(--bg-composer)", border: "1px solid var(--border-subtle)" }}
                  />
                </div>
                <div>
                  <label
                    htmlFor="org-mcp-allowed-hosts"
                    className="mb-1 block font-medium"
                    style={{ color: "var(--text-secondary)" }}
                  >
                    远程主机白名单（留空不限）
                  </label>
                  <input
                    id="org-mcp-allowed-hosts"
                    type="text"
                    aria-label="远程主机白名单"
                    disabled={!canWrite}
                    value={allowedHostsInput}
                    onChange={(e) => {
                      setSavedNotice(false);
                      setAllowedHostsInput(e.target.value);
                    }}
                    placeholder="mcp.example.com, *.internal.corp"
                    className="font-code w-full rounded-xl px-3 py-2 outline-none disabled:opacity-60"
                    style={{ backgroundColor: "var(--bg-composer)", border: "1px solid var(--border-subtle)" }}
                  />
                </div>
              </div>
            </div>
          </PanelCard>
        </form>
      )}
    </div>
  );
};
