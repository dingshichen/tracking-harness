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
import { Button, Select } from "@tracking-harness/ui/primitives";
import { formatPermissionModeLabel } from "../utils/labels.js";
import { PanelCard, StatusBadge } from "./AdminPrimitives.js";

const ALL_MODES: PermissionMode[] = ["code", "ask", "plan", "auto"];
const ALL_TRANSPORTS: Array<{ id: "stdio" | "streamable_http" | "sse"; label: string }> = [
  { id: "stdio", label: "Stdio（本地子进程）" },
  { id: "streamable_http", label: "Streamable HTTP" },
  { id: "sse", label: "SSE" }
];
const SUGGESTED_SENSITIVE_TOOLS = ["execute", "delete", "edit_file", "write_file", "browser_*", "web_*", "mcp__*"];

interface PolicyDraftSnapshot {
  name: string;
  defaultMode: PermissionMode;
  allowedModes: PermissionMode[];
  deniedTools: string[];
  maxSandboxes: number;
  maxRunning: number;
  retentionDays: number;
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
    maxSandboxes: org.maxRetainedSessionSpaces ?? org.maxSandboxes ?? 50,
    maxRunning: org.maxRunningSessionSpaces ?? org.maxRunningSandboxes ?? 20,
    retentionDays: org.sessionSpaceRetentionDays ?? 30,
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
    retentionDays: draft.retentionDays,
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
 * 组织安全策略与容器资源池上限视图：默认与允许的权限模式、组织级禁用工具黑名单、系统前置指令约束、会话空间并发与保留配额及云沙箱 MCP 安全策略。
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
  const [maxSandboxes, setMaxSandboxes] = useState(50);
  const [maxRunning, setMaxRunning] = useState(20);
  const [retentionDays, setRetentionDays] = useState(30);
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
    setRetentionDays(snap.retentionDays);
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
    retentionDays,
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
        maxRunningSessionSpaces: maxRunning,
        maxRetainedSessionSpaces: maxSandboxes,
        sessionSpaceRetentionDays: retentionDays,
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
        <h1 className="font-editorial text-xl font-semibold">安全策略</h1>
        <p className="text-xs text-fg-secondary">
          安全策略同步下发至云端会话空间与客户端工作台，禁止使用组织未放行的权限模式，限制云沙箱 MCP 边界并自动注入全局规范前缀。
        </p>
      </div>

      {error && (
        <div role="alert" className="rounded-xl bg-danger/10 px-3 py-2 text-xs text-danger">
          {error}
        </div>
      )}

      {org && (
        <form onSubmit={(e) => void handleSave(e)} className="space-y-4 text-xs">
          {canWrite && (
            <div
              className="sticky top-0 z-20 -mx-1 px-1 py-1 bg-canvas"
            >
              <div
                data-testid="policy-save-bar"
                className={`flex flex-wrap items-center justify-between gap-3 rounded-2xl px-4 py-2.5 transition-colors bg-elevated border ${
                  isDirty ? "border-accent shadow-popover" : "border-subtle shadow-xs"
                }`}
              >
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  {isDirty ? (
                    <>
                      <StatusBadge tone="warn" label="存在未保存变更" />
                      <span data-testid="policy-unsaved-notice" className="text-fg-secondary">
                        策略草稿尚未保存，点击右侧「保存组织策略」后同步生效
                      </span>
                    </>
                  ) : savedNotice ? (
                    <>
                      <StatusBadge tone="success" label="已同步" />
                      <span data-testid="policy-saved-notice" className="text-status-success-fg">
                        已保存策略并同步生效
                      </span>
                    </>
                  ) : (
                    <>
                      <StatusBadge tone="neutral" label="已同步" />
                      <span className="text-fg-secondary">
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
                      className="flex items-center gap-1.5 rounded-xl px-3 py-1.5 font-medium hover:bg-hover disabled:opacity-50 bg-sidebar text-fg border border-subtle"
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                      <span>放弃修改</span>
                    </button>
                  )}
                  <button
                    type="submit"
                    disabled={saving || !isDirty}
                    className="flex items-center gap-1.5 rounded-xl px-4 py-1.5 font-medium text-on-solid transition-opacity disabled:opacity-45 bg-accent"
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
                    className="mb-1 block font-medium text-fg-secondary"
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
                    className="w-full rounded-xl px-3 py-2 outline-none disabled:opacity-60 bg-composer border border-subtle"
                  />
                </div>
                <div>
                  <label
                    htmlFor="org-policy-default-mode"
                    className="mb-1 block font-medium text-fg-secondary"
                  >
                    默认权限模式
                  </label>
                  <Select
                    id="org-policy-default-mode"
                    aria-label="默认权限模式"
                    surface="composer"
                    controlSize="md"
                    fullWidth
                    disabled={!canWrite}
                    value={effectiveDefaultMode}
                    onValueChange={(val) => {
                      setSavedNotice(false);
                      setDefaultMode(val as PermissionMode);
                    }}
                    options={visibleAllowedModes.map((m) => ({
                      value: m,
                      label: formatPermissionModeLabel(m)
                    }))}
                  />
                </div>
              </div>

              <div>
                <div className="mb-1.5 font-medium text-fg-secondary">
                  允许使用的权限模式
                </div>
                <div className="flex flex-wrap gap-2">
                  {ALL_MODES.map((m) => {
                    const checked = allowedModes.includes(m);
                    const label = formatPermissionModeLabel(m);
                    return (
                      <button
                        key={m}
                        type="button"
                        disabled={!canWrite}
                        onClick={() => toggleAllowedMode(m)}
                        className={`rounded-xl px-3 py-1.5 font-medium disabled:opacity-60 ${
                          checked
                            ? "bg-accent-soft text-accent"
                            : "bg-sidebar text-fg-secondary hover:bg-hover"
                        } border border-subtle`}
                      >
                        {checked ? `✓ ${label}` : label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <label
                    htmlFor="org-denied-tools-input"
                    className="flex items-center gap-1.5 font-medium text-fg-secondary"
                  >
                    <ShieldAlert className="h-3.5 w-3.5 text-danger" />
                    <span>组织级强制禁用工具黑名单</span>
                  </label>
                  <span className="text-[11px] text-fg-muted">
                    优先级最高，支持 * 通配符（如 mcp__*），不可被个人放行
                  </span>
                </div>

                {deniedTools.length > 0 ? (
                  <div className="flex flex-wrap gap-1.5" data-testid="policy-denied-tools-list">
                    {deniedTools.map((pattern) => (
                      <span
                        key={pattern}
                        className="font-code inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] bg-status-danger-bg text-danger border border-subtle"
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
                    className="rounded-xl px-3 py-2 text-[11px] bg-sidebar text-fg-muted"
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
                        className="font-code min-w-0 flex-1 rounded-xl px-3 py-1.5 outline-none bg-composer border border-subtle"
                      />
                      <button
                        type="button"
                        data-testid="policy-denied-tools-add-btn"
                        onClick={() => addDeniedToolPattern(toolPatternDraft)}
                        className="flex shrink-0 items-center gap-1 rounded-xl bg-sidebar px-3 py-1.5 font-medium text-fg hover:bg-hover border border-subtle"
                      >
                        <Plus className="h-3.5 w-3.5" />
                        <span>添加规则</span>
                      </button>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                      <span className="text-fg-muted">快捷添加：</span>
                      {SUGGESTED_SENSITIVE_TOOLS.map((preset) => {
                        const exists = deniedTools.includes(preset);
                        return (
                          <button
                            key={preset}
                            type="button"
                            disabled={exists}
                            onClick={() => addDeniedToolPattern(preset)}
                            className="font-code rounded-lg bg-sidebar px-2 py-0.5 text-fg-secondary hover:bg-hover disabled:opacity-45 border border-subtle"
                          >
                            + {preset}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>

              <div className="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-4">
                <div>
                  <label
                    htmlFor="org-policy-max-running"
                    className="mb-1 block font-medium text-fg-secondary"
                  >
                    最大同时运行会话空间数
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
                    className="font-code w-full rounded-xl px-3 py-2 outline-none disabled:opacity-60 bg-composer border border-subtle"
                  />
                </div>
                <div>
                  <label
                    htmlFor="org-policy-max-sandboxes"
                    className="mb-1 block font-medium text-fg-secondary"
                  >
                    最大保留会话空间数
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
                    className="font-code w-full rounded-xl px-3 py-2 outline-none disabled:opacity-60 bg-composer border border-subtle"
                  />
                </div>
                <div>
                  <label
                    htmlFor="org-policy-retention-days"
                    className="mb-1 block font-medium text-fg-secondary"
                  >
                    会话空间保留天数
                  </label>
                  <input
                    id="org-policy-retention-days"
                    type="number"
                    min={1}
                    disabled={!canWrite}
                    value={retentionDays}
                    onChange={(e) => {
                      setSavedNotice(false);
                      setRetentionDays(Number(e.target.value));
                    }}
                    className="font-code w-full rounded-xl px-3 py-2 outline-none disabled:opacity-60 bg-composer border border-subtle"
                  />
                </div>
                <div>
                  <label
                    htmlFor="org-policy-sandbox-image"
                    className="mb-1 block font-medium text-fg-secondary"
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
                    className="font-code w-full rounded-xl px-3 py-2 outline-none disabled:opacity-60 bg-composer border border-subtle"
                  />
                </div>
              </div>

              <div>
                <label
                  htmlFor="org-policy-system-prefix"
                  className="mb-1 block font-medium text-fg-secondary"
                >
                  组织强制前置系统提示词约束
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
                  className="w-full rounded-xl p-3 outline-none disabled:opacity-60 bg-composer border border-subtle"
                />
              </div>
            </div>
          </PanelCard>

          <PanelCard title="云沙箱 MCP 安全策略">
            <div className="space-y-4" data-testid="admin-mcp-policy-card">
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-2.5 bg-sidebar">
                <div className="flex items-center gap-2">
                  <ShieldCheck className="h-4 w-4 shrink-0 text-accent" />
                  <div>
                    <div className="font-medium">允许成员在云端沙箱使用目录外自定义 MCP</div>
                    <div className="text-[11px] text-fg-muted">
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
                <div className="mb-1.5 font-medium text-fg-secondary">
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
                        className={`rounded-xl px-3 py-1.5 font-medium disabled:opacity-60 ${
                          checked
                            ? "bg-accent-soft text-accent"
                            : "bg-sidebar text-fg-secondary hover:bg-hover"
                        } border border-subtle`}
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
                    className="mb-1 block font-medium text-fg-secondary"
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
                    className="font-code w-full rounded-xl px-3 py-2 outline-none disabled:opacity-60 bg-composer border border-subtle"
                  />
                </div>
                <div>
                  <label
                    htmlFor="org-mcp-blocked-commands"
                    className="mb-1 block font-medium text-fg-secondary"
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
                    className="font-code w-full rounded-xl px-3 py-2 outline-none disabled:opacity-60 bg-composer border border-subtle"
                  />
                </div>
                <div>
                  <label
                    htmlFor="org-mcp-allowed-hosts"
                    className="mb-1 block font-medium text-fg-secondary"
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
                    className="font-code w-full rounded-xl px-3 py-2 outline-none disabled:opacity-60 bg-composer border border-subtle"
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
