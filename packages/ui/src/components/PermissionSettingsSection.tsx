import React, { useMemo, useState } from "react";
import { Check, Lock, Plus, Shield, ShieldAlert, ShieldCheck, X } from "lucide-react";
import {
  normalizeToolPermissionRules,
  normalizeToolRulePatternList,
  type PermissionMode,
  type ToolPermissionDecision
} from "@tracking-harness/protocol";
import { useHarnessStore } from "../store/useHarnessStore.js";

const ALL_MODES: Array<{ value: PermissionMode; label: string; hint: string }> = [
  { value: "auto", label: "Auto", hint: "Execute workspace and built-in tools automatically unless blocked by rules." },
  { value: "ask", label: "Ask", hint: "Require interactive approval for write, delete, shell, browser, and MCP tools." },
  { value: "plan", label: "Plan", hint: "Restrict writes to /plans/** and prompt before running commands." },
  { value: "code", label: "Code", hint: "Full coding permissions with optional personal ask/deny guardrails." }
];

const SUGGESTED_PATTERNS = ["write_file", "edit_file", "execute", "delete", "browser_*", "mcp__*"];

interface RuleBucketMeta {
  key: ToolPermissionDecision;
  title: string;
  description: string;
  placeholder: string;
  badgeStyle: React.CSSProperties;
}

const RULE_BUCKETS: RuleBucketMeta[] = [
  {
    key: "allow",
    title: "Always Allow",
    description: "Skip interactive approval prompts for matching tools (still subject to Org Denylist).",
    placeholder: "e.g. write_file, mcp__docs_*",
    badgeStyle: {
      backgroundColor: "var(--accent-soft)",
      color: "var(--accent)",
      border: "1px solid var(--border-subtle)"
    }
  },
  {
    key: "ask",
    title: "Always Ask",
    description: "Pause for human-in-the-loop approval before invoking matching tools, even in Code/Auto.",
    placeholder: "e.g. execute, browser_*",
    badgeStyle: {
      backgroundColor: "var(--bg-elevated)",
      color: "var(--text-primary)",
      border: "1px solid var(--border-strong)"
    }
  },
  {
    key: "deny",
    title: "Always Deny",
    description: "Hide and block matching tools across all modes (no approval prompt can bypass).",
    placeholder: "e.g. delete, mcp__*",
    badgeStyle: {
      backgroundColor: "rgba(239, 68, 68, 0.12)",
      color: "var(--danger, #ef4444)",
      border: "1px solid rgba(239, 68, 68, 0.25)"
    }
  }
];

export interface PermissionSettingsSectionProps {
  sectionRef?: React.RefObject<HTMLElement | null>;
  permissionModeSelectRef?: React.RefObject<HTMLSelectElement | null>;
}

/**
 * 工作台 Settings 中的 Permissions 配置区块：全局默认执行权限模式、组织级不可绕过禁用工具只读展示、
 * 以及个人细粒度 Allow / Ask / Deny 工具规则管理（支持 `*` 通配符）。
 * @author ding.shichen
 */
export const PermissionSettingsSection: React.FC<PermissionSettingsSectionProps> = ({
  sectionRef,
  permissionModeSelectRef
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
      setFeedback({ ok: true, text: `Default permission mode updated to "${nextMode}".` });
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
    const notice =
      blockedByOrg.length > 0
        ? `Saved rule (${incoming.join(", ")}), but Organization Policy Denylist still blocks: ${blockedByOrg.join(", ")}.`
        : `Updated "${bucket}" rule list (${incoming.join(", ")}).`;
    await commitRules(nextRules, notice);
  };

  const handleRemoveRule = async (bucket: ToolPermissionDecision, pattern: string) => {
    const nextRules = normalizeToolPermissionRules({
      ...rules,
      [bucket]: rules[bucket].filter((item) => item !== pattern)
    });
    await commitRules(nextRules, `Removed "${pattern}" from ${bucket} rules.`);
  };

  return (
    <section
      ref={sectionRef}
      tabIndex={-1}
      data-testid="settings-permissions-section"
      className="space-y-3 pt-4 outline-none"
      style={{ borderTop: "1px solid var(--border-subtle)" }}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="flex items-center gap-1.5 text-sm font-semibold">
            <Shield className="h-3.5 w-3.5" style={{ color: "var(--accent)" }} />
            <span>Permissions &amp; Tool Rules</span>
          </h3>
          <p className="mt-0.5 text-[11px]" style={{ color: "var(--text-secondary)" }}>
            Configure default execution permission mode and per-tool Allow / Ask / Deny rules with wildcard (*) matching.
          </p>
        </div>
      </div>

      {feedback && (
        <div
          data-testid="settings-permissions-feedback"
          className={`flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[11px] ${
            feedback.ok ? "" : "bg-red-500/10 text-red-500"
          }`}
          style={
            feedback.ok
              ? {
                  backgroundColor: "var(--accent-soft)",
                  color: "var(--text-primary)"
                }
              : undefined
          }
        >
          {feedback.ok && <Check className="h-3 w-3 shrink-0" style={{ color: "var(--accent)" }} />}
          <span>{feedback.text}</span>
        </div>
      )}

      {/* Default Execution Permission Mode */}
      <div
        className="rounded-xl p-3"
        style={{
          backgroundColor: "var(--bg-sidebar)",
          border: "1px solid var(--border-subtle)"
        }}
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 flex-1">
            <label
              htmlFor="settings-default-permission-mode"
              className="block text-xs font-medium"
            >
              Default Permission Mode
            </label>
            <p className="mt-0.5 text-[11px]" style={{ color: "var(--text-muted)" }}>
              {ALL_MODES.find((m) => m.value === currentDefaultMode)?.hint}
            </p>
          </div>
          <select
            ref={permissionModeSelectRef}
            id="settings-default-permission-mode"
            data-testid="settings-default-permission-mode"
            aria-label="Default Permission Mode"
            disabled={busy}
            value={currentDefaultMode}
            onChange={(e) => void handleDefaultModeChange(e.target.value as PermissionMode)}
            className="shrink-0 rounded-lg px-2.5 py-1.5 text-xs outline-none disabled:opacity-60"
            style={{
              backgroundColor: "var(--bg-card)",
              border: "1px solid var(--border-subtle)",
              color: "var(--text-primary)"
            }}
          >
            {ALL_MODES.map((m) => {
              const policyLocked = Boolean(allowedModes && !allowedModes.includes(m.value));
              return (
                <option key={m.value} value={m.value} disabled={policyLocked}>
                  {m.label}
                  {policyLocked ? " (Policy Locked)" : ""}
                </option>
              );
            })}
          </select>
        </div>
      </div>

      {/* Organization Enforced Denylist (Read-only) */}
      {(isControlCenterMode || orgDeniedTools.length > 0) && (
        <div
          data-testid="settings-org-denied-tools"
          className="space-y-2 rounded-xl p-3"
          style={{
            backgroundColor: "var(--bg-sidebar)",
            border: "1px solid var(--border-subtle)"
          }}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-xs font-medium">
              <Lock className="h-3.5 w-3.5 text-red-500" />
              <span>Organization Policy Denylist (Read-only)</span>
            </div>
            <span className="text-[10px]" style={{ color: "var(--text-muted)" }}>
              Enforced across ask / code / auto / plan
            </span>
          </div>
          {orgDeniedTools.length > 0 ? (
            <div className="flex flex-wrap gap-1.5">
              {orgDeniedTools.map((pattern) => (
                <span
                  key={pattern}
                  data-testid="settings-org-denied-tool-pill"
                  className="font-code inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px]"
                  style={{
                    backgroundColor: "rgba(239, 68, 68, 0.12)",
                    color: "var(--danger, #ef4444)",
                    border: "1px solid rgba(239, 68, 68, 0.25)"
                  }}
                >
                  <ShieldAlert className="h-3 w-3" />
                  <span>{pattern}</span>
                </span>
              ))}
            </div>
          ) : (
            <p className="text-[11px]" style={{ color: "var(--text-muted)" }}>
              No tools are restricted by your organization policy.
            </p>
          )}
        </div>
      )}

      {/* Personal Per-Tool Rules (Allow / Ask / Deny) */}
      <div
        data-testid="settings-tool-permission-rules"
        className="space-y-2.5 rounded-xl p-3"
        style={{
          backgroundColor: "var(--bg-sidebar)",
          border: "1px solid var(--border-subtle)"
        }}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-xs font-medium">
            <ShieldCheck className="h-3.5 w-3.5" style={{ color: "var(--accent)" }} />
            <span>Per-Tool Permission Rules</span>
          </div>
          <span className="text-[10px]" style={{ color: "var(--text-muted)" }}>
            Priority: Org Deny &gt; Personal Deny &gt; Personal Ask &gt; Personal Allow
          </span>
        </div>

        <div className="space-y-2.5">
          {RULE_BUCKETS.map((bucket) => {
            const list = rules[bucket.key];
            return (
              <div
                key={bucket.key}
                data-testid={`tool-rule-bucket-${bucket.key}`}
                className="space-y-2 rounded-lg p-2.5"
                style={{
                  backgroundColor: "var(--bg-card)",
                  border: "1px solid var(--border-subtle)"
                }}
              >
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <span className="text-xs font-medium">{bucket.title}</span>
                  <span className="text-[10px]" style={{ color: "var(--text-muted)" }}>
                    {bucket.description}
                  </span>
                </div>

                {list.length > 0 ? (
                  <div className="flex flex-wrap gap-1.5">
                    {list.map((pattern) => (
                      <span
                        key={pattern}
                        className="font-code inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px]"
                        style={bucket.badgeStyle}
                      >
                        <span>{pattern}</span>
                        <button
                          type="button"
                          disabled={busy}
                          aria-label={`Remove ${bucket.key} rule ${pattern}`}
                          onClick={() => void handleRemoveRule(bucket.key, pattern)}
                          className="rounded p-0.5 hover:opacity-75 disabled:opacity-50"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </span>
                    ))}
                  </div>
                ) : (
                  <div className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                    No {bucket.key} rules configured.
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-1.5">
                  <input
                    type="text"
                    disabled={busy}
                    data-testid={`tool-rule-input-${bucket.key}`}
                    aria-label={`${bucket.title} tool pattern`}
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
                    className="font-code min-w-[160px] flex-1 rounded-lg px-2.5 py-1 text-[11px] outline-none"
                    style={{
                      backgroundColor: "var(--bg-composer)",
                      border: "1px solid var(--border-subtle)"
                    }}
                  />
                  <button
                    type="button"
                    disabled={busy || !drafts[bucket.key].trim()}
                    data-testid={`tool-rule-add-${bucket.key}`}
                    onClick={() => void handleAddRule(bucket.key, drafts[bucket.key])}
                    className="inline-flex shrink-0 items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-medium disabled:opacity-45"
                    style={{
                      backgroundColor: "var(--bg-sidebar)",
                      color: "var(--text-primary)",
                      border: "1px solid var(--border-subtle)"
                    }}
                  >
                    <Plus className="h-3 w-3" />
                    <span>Add Rule</span>
                  </button>
                </div>

                <div className="flex flex-wrap items-center gap-1 text-[10px]">
                  <span style={{ color: "var(--text-muted)" }}>Quick:</span>
                  {SUGGESTED_PATTERNS.map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      disabled={busy || list.includes(preset)}
                      onClick={() => void handleAddRule(bucket.key, preset)}
                      className="font-code rounded px-1.5 py-0.5 transition hover:bg-[var(--bg-hover)] disabled:opacity-40"
                      style={{ color: "var(--text-secondary)" }}
                    >
                      +{preset}
                    </button>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );
};
