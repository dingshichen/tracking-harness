import React, { useMemo, useState } from "react";
import { Check, Lock, Plus, Shield, ShieldAlert, ShieldCheck, X } from "lucide-react";
import {
  normalizeToolPermissionRules,
  normalizeToolRulePatternList,
  type PermissionMode,
  type ToolPermissionDecision
} from "@tracking-harness/protocol";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { Button, Card, Input, Select } from "../primitives/index.js";
import { formatPermissionModeLabel } from "../utils/labels.js";

const ALL_MODES: Array<{ value: PermissionMode; label: string; hint: string }> = [
  { value: "auto", label: "自动", hint: "除非被规则拦截，否则自动执行工作区与内置工具。" },
  { value: "ask", label: "询问", hint: "写入、删除、Shell、浏览器与 MCP 工具均需人工审批确认。" },
  { value: "plan", label: "规划", hint: "仅允许写入 /plans/** 目录，运行命令前会先提示确认。" },
  { value: "code", label: "编码", hint: "完整编码权限，可搭配个人询问或拒绝护栏规则。" }
];

const SUGGESTED_PATTERNS = ["write_file", "edit_file", "execute", "delete", "browser_*", "web_search", "web_fetch", "web_*", "mcp__*"];

interface RuleBucketMeta {
  key: ToolPermissionDecision;
  shortLabel: string;
  title: string;
  description: string;
  placeholder: string;
  badgeClass: string;
}

const RULE_BUCKETS: RuleBucketMeta[] = [
  {
    key: "allow",
    shortLabel: "允许",
    title: "始终允许",
    description: "匹配的工具跳过人工审批提示（仍受组织禁用列表约束）。",
    placeholder: "例如 write_file, mcp__docs_*",
    badgeClass: "bg-accent-soft text-accent border border-subtle"
  },
  {
    key: "ask",
    shortLabel: "询问",
    title: "始终询问",
    description: "即使处于编码或自动模式，调用匹配工具前仍暂停等待人工审批。",
    placeholder: "例如 execute, browser_*",
    badgeClass: "bg-elevated text-fg border border-strong"
  },
  {
    key: "deny",
    shortLabel: "拒绝",
    title: "始终拒绝",
    description: "在所有模式下隐藏并阻止匹配工具（无法通过审批绕过）。",
    placeholder: "例如 delete, mcp__*",
    badgeClass: "bg-status-danger-bg text-danger border border-danger/25"
  }
];

export interface PermissionSettingsSectionProps {
  sectionRef?: React.RefObject<HTMLElement | null>;
  permissionModeSelectRef?: React.RefObject<HTMLButtonElement | null>;
  embedded?: boolean;
  highlightedAnchor?: string | null;
}

/**
 * 工作台 Settings 中的 Permissions 配置区块：全局默认执行权限模式、组织级不可绕过禁用工具只读展示、
 * 以及个人细粒度 Allow / Ask / Deny 工具规则管理（支持 `*` 通配符）。
 * @author ding.shichen
 */
export const PermissionSettingsSection: React.FC<PermissionSettingsSectionProps> = ({
  sectionRef,
  permissionModeSelectRef,
  embedded = false,
  highlightedAnchor = null
}) => {
  const { settings, effectiveCatalog, authStatus, currentUser, updateSettings } = useHarnessStore();
  const isControlCenterMode = authStatus === "authenticated" && Boolean(currentUser);
  const allowedModes = effectiveCatalog?.policy?.allowedPermissionModes;
  const orgDeniedTools = effectiveCatalog?.policy?.deniedTools ?? [];

  const rules = useMemo(
    () => normalizeToolPermissionRules(settings?.toolPermissionRules),
    [settings?.toolPermissionRules]
  );

  const [drafts, setDrafts] = useState<Record<ToolPermissionDecision, string>>({
    allow: "",
    ask: "",
    deny: ""
  });
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  if (!settings) return null;

  const currentDefaultMode = settings.permissionMode ?? "auto";

  const handleDefaultModeChange = async (nextMode: PermissionMode) => {
    setFeedback(null);
    setBusy(true);
    try {
      await updateSettings({ permissionMode: nextMode });
      setFeedback({ ok: true, text: `默认权限模式已更新为「${formatPermissionModeLabel(nextMode)}」。` });
    } catch (err) {
      setFeedback({
        ok: false,
        text: err instanceof Error ? err.message : String(err)
      });
    } finally {
      setBusy(false);
    }
  };

  const commitRules = async (
    nextRules: ReturnType<typeof normalizeToolPermissionRules>,
    notice?: string
  ) => {
    setFeedback(null);
    setBusy(true);
    try {
      await updateSettings({ toolPermissionRules: nextRules });
      if (notice) setFeedback({ ok: true, text: notice });
    } catch (err) {
      setFeedback({
        ok: false,
        text: err instanceof Error ? err.message : String(err)
      });
    } finally {
      setBusy(false);
    }
  };

  const handleAddRule = async (bucket: ToolPermissionDecision, rawValue: string) => {
    const incoming = rawValue
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (incoming.length === 0) return;

    const mergedBucket = normalizeToolRulePatternList([...rules[bucket], ...incoming]);
    const addedSet = new Set(incoming);
    const nextRules = normalizeToolPermissionRules({
      allow:
        bucket === "allow" ? mergedBucket : rules.allow.filter((item) => !addedSet.has(item)),
      ask: bucket === "ask" ? mergedBucket : rules.ask.filter((item) => !addedSet.has(item)),
      deny: bucket === "deny" ? mergedBucket : rules.deny.filter((item) => !addedSet.has(item))
    });

    setDrafts((prev) => ({ ...prev, [bucket]: "" }));
    const blockedByOrg =
      bucket === "allow" ? incoming.filter((p) => orgDeniedTools.includes(p)) : [];
    const bucketLabel = RULE_BUCKETS.find((b) => b.key === bucket)?.shortLabel ?? bucket;
    const notice =
      blockedByOrg.length > 0
        ? `已保存规则（${incoming.join(", ")}），但组织策略禁用列表仍拦截：${blockedByOrg.join(", ")}。`
        : `已更新「${bucketLabel}」规则列表（${incoming.join(", ")}）。`;
    await commitRules(nextRules, notice);
  };

  const handleRemoveRule = async (bucket: ToolPermissionDecision, pattern: string) => {
    const nextRules = normalizeToolPermissionRules({
      ...rules,
      [bucket]: rules[bucket].filter((item) => item !== pattern)
    });
    const bucketLabel = RULE_BUCKETS.find((b) => b.key === bucket)?.shortLabel ?? bucket;
    await commitRules(nextRules, `已从「${bucketLabel}」规则中移除「${pattern}」。`);
  };

  return (
    <section
      ref={sectionRef}
      tabIndex={-1}
      data-testid="settings-permissions-section"
      className={
        embedded
          ? "space-y-3 outline-none"
          : "space-y-3 pt-4 outline-none border-t border-subtle"
      }
    >
      {!embedded && (
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h3 className="flex items-center gap-1.5 text-sm font-semibold">
              <Shield className="h-3.5 w-3.5 text-accent" />
              <span>权限与工具规则</span>
            </h3>
            <p className="mt-0.5 text-[11px] text-fg-secondary">
              配置默认执行权限模式与按工具粒度的允许 / 询问 / 拒绝规则（支持 * 通配符匹配）。
            </p>
          </div>
        </div>
      )}

      {feedback && (
        <div
          data-testid="settings-permissions-feedback"
          className={`flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[11px] ${
            feedback.ok ? "bg-accent-soft text-fg" : "bg-danger/10 text-danger"
          }`}
        >
          {feedback.ok && <Check className="h-3 w-3 shrink-0 text-accent" />}
          <span>{feedback.text}</span>
        </div>
      )}

      {/* Default Execution Permission Mode */}
      <Card
        variant="sidebar"
        padding="sm"
        data-setting-anchor="permissions-default-mode"
        className={highlightedAnchor === "permissions-default-mode" ? "ring-2 ring-accent/50 transition" : ""}
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 flex-1">
            <label
              htmlFor="settings-default-permission-mode"
              className="block text-xs font-medium"
            >
              默认权限模式
            </label>
            <p className="mt-0.5 text-[11px] text-fg-muted">
              {ALL_MODES.find((m) => m.value === currentDefaultMode)?.hint}
            </p>
          </div>
          <Select
            ref={permissionModeSelectRef}
            id="settings-default-permission-mode"
            data-testid="settings-default-permission-mode"
            aria-label="默认权限模式"
            disabled={busy}
            value={currentDefaultMode}
            onChange={(e) => void handleDefaultModeChange(e.target.value as PermissionMode)}
            className="shrink-0"
          >
            {ALL_MODES.map((m) => {
              const policyLocked = Boolean(allowedModes && !allowedModes.includes(m.value));
              return (
                <option key={m.value} value={m.value} disabled={policyLocked}>
                  {m.label}
                  {policyLocked ? "（策略已锁定）" : ""}
                </option>
              );
            })}
          </Select>
        </div>
      </Card>

      {/* Organization Enforced Denylist (Read-only) */}
      {(isControlCenterMode || orgDeniedTools.length > 0) && (
        <Card
          data-testid="settings-org-denied-tools"
          data-setting-anchor="permissions-org-denied"
          variant="sidebar"
          padding="sm"
          className={`space-y-2 ${highlightedAnchor === "permissions-org-denied" ? "ring-2 ring-accent/50 transition" : ""}`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-xs font-medium">
              <Lock className="h-3.5 w-3.5 text-danger" />
              <span>组织策略禁用列表（只读）</span>
            </div>
            <span className="text-[10px] text-fg-muted">
              在询问 / 编码 / 自动 / 规划模式下均强制生效
            </span>
          </div>
          {orgDeniedTools.length > 0 ? (
            <div className="flex flex-wrap gap-1.5">
              {orgDeniedTools.map((pattern) => (
                <span
                  key={pattern}
                  data-testid="settings-org-denied-tool-pill"
                  className="font-code inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] bg-status-danger-bg text-danger border border-danger/25"
                >
                  <ShieldAlert className="h-3 w-3" />
                  <span>{pattern}</span>
                </span>
              ))}
            </div>
          ) : (
            <p className="text-[11px] text-fg-muted">
              当前组织策略未禁用任何工具。
            </p>
          )}
        </Card>
      )}

      {/* Personal Per-Tool Rules (Allow / Ask / Deny) */}
      <Card
        data-testid="settings-tool-permission-rules"
        data-setting-anchor="permissions-tool-rules"
        variant="sidebar"
        padding="sm"
        className={`space-y-2.5 ${highlightedAnchor === "permissions-tool-rules" ? "ring-2 ring-accent/50 transition" : ""}`}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-xs font-medium">
            <ShieldCheck className="h-3.5 w-3.5 text-accent" />
            <span>按工具权限规则</span>
          </div>
          <span className="text-[10px] text-fg-muted">
            优先级：组织拒绝 &gt; 个人拒绝 &gt; 个人询问 &gt; 个人允许
          </span>
        </div>

        <div className="space-y-2.5">
          {RULE_BUCKETS.map((bucket) => {
            const list = rules[bucket.key];
            return (
              <Card
                key={bucket.key}
                data-testid={`tool-rule-bucket-${bucket.key}`}
                variant="elevated"
                padding="none"
                className="space-y-2 rounded-lg p-2.5"
              >
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <span className="text-xs font-medium">{bucket.title}</span>
                  <span className="text-[10px] text-fg-muted">
                    {bucket.description}
                  </span>
                </div>

                {list.length > 0 ? (
                  <div className="flex flex-wrap gap-1.5">
                    {list.map((pattern) => (
                      <span
                        key={pattern}
                        className={`font-code inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] ${bucket.badgeClass}`}
                      >
                        <span>{pattern}</span>
                        <button
                          type="button"
                          disabled={busy}
                          aria-label={`移除${bucket.shortLabel}规则 ${pattern}`}
                          onClick={() => void handleRemoveRule(bucket.key, pattern)}
                          className="rounded p-0.5 hover:opacity-75 disabled:opacity-50"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </span>
                    ))}
                  </div>
                ) : (
                  <div className="text-[11px] text-fg-muted">
                    暂未配置「{bucket.shortLabel}」规则。
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-1.5">
                  <Input
                    type="text"
                    disabled={busy}
                    data-testid={`tool-rule-input-${bucket.key}`}
                    aria-label={`${bucket.title}工具匹配模式`}
                    placeholder={bucket.placeholder}
                    value={drafts[bucket.key]}
                    onChange={(e) =>
                      setDrafts((prev) => ({ ...prev, [bucket.key]: e.target.value }))
                    }
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        void handleAddRule(bucket.key, drafts[bucket.key]);
                      }
                    }}
                    surface="composer"
                    controlSize="xs"
                    className="font-code min-w-[160px] flex-1 px-2.5"
                  />
                  <Button
                    variant="secondary"
                    size="xs"
                    disabled={busy || !drafts[bucket.key].trim()}
                    data-testid={`tool-rule-add-${bucket.key}`}
                    onClick={() => void handleAddRule(bucket.key, drafts[bucket.key])}
                    className="shrink-0 gap-1 bg-sidebar px-2.5 disabled:opacity-45"
                  >
                    <Plus className="h-3 w-3" />
                    <span>添加规则</span>
                  </Button>
                </div>

                <div className="flex flex-wrap items-center gap-1 text-[10px]">
                  <span className="text-fg-muted">快捷添加：</span>
                  {SUGGESTED_PATTERNS.map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      disabled={busy || list.includes(preset)}
                      onClick={() => void handleAddRule(bucket.key, preset)}
                      className="font-code rounded px-1.5 py-0.5 transition hover:bg-hover disabled:opacity-40 text-fg-secondary"
                    >
                      +{preset}
                    </button>
                  ))}
                </div>
              </Card>
            );
          })}
        </div>
      </Card>
    </section>
  );
};
