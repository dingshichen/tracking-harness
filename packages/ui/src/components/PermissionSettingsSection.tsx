import React, { useMemo, useState } from "react";
import { ChevronDown, ChevronRight, Lock, Plus, Shield, ShieldAlert, ShieldCheck, X } from "lucide-react";
import {
  normalizePermissionMode,
  normalizeToolPermissionRules,
  normalizeToolRulePatternList,
  PERMISSION_MODE_METADATA,
  type HarnessSettingsPatch,
  type PermissionMode,
  type ToolPermissionDecision
} from "@tracking-harness/protocol";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { useScopedConfigData } from "./ConfigScopeSwitch.js";
import { Button, Card, Input, Select } from "../primitives/index.js";

const SUGGESTED_PATTERNS = ["write_file", "edit_file", "execute", "delete", "web_search", "web_fetch"];

interface RuleBucketMeta {
  key: ToolPermissionDecision;
  shortLabel: string;
  title: string;
  badgeClass: string;
}

const RULE_BUCKETS: RuleBucketMeta[] = [
  {
    key: "allow",
    shortLabel: "允许",
    title: "始终允许",
    badgeClass: "bg-status-success-bg text-status-success-fg border border-success/25"
  },
  {
    key: "ask",
    shortLabel: "询问",
    title: "始终询问",
    badgeClass: "bg-elevated text-fg border border-strong"
  },
  {
    key: "deny",
    shortLabel: "拒绝",
    title: "始终拒绝",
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
  const { effectiveCatalog, updateSettings } = useHarnessStore();
  const { settings } = useScopedConfigData();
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
  const [activeBucket, setActiveBucket] = useState<ToolPermissionDecision | null>(null);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: "warning" | "error"; text: string } | null>(null);

  const configuredPatterns = useMemo(
    () => new Set([...rules.allow, ...rules.ask, ...rules.deny]),
    [rules]
  );
  const availableSuggestions = useMemo(
    () => SUGGESTED_PATTERNS.filter((pattern) => !configuredPatterns.has(pattern)),
    [configuredPatterns]
  );

  if (!settings) return null;

  const currentDefaultMode = normalizePermissionMode(settings.permissionMode ?? "auto");

  const savePermissions = async (patch: HarnessSettingsPatch, warning?: string) => {
    setFeedback(null);
    setBusy(true);
    try {
      await updateSettings(patch);
      if (warning) setFeedback({ kind: "warning", text: warning });
      return true;
    } catch (err) {
      setFeedback({
        kind: "error",
        text: err instanceof Error ? err.message : String(err)
      });
      return false;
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

    const blockedByOrg = bucket === "allow" ? incoming.filter((p) => orgDeniedTools.includes(p)) : [];
    const warning = blockedByOrg.length > 0 ? `组织策略仍会拦截：${blockedByOrg.join(", ")}。` : undefined;
    if (await savePermissions({ toolPermissionRules: nextRules }, warning)) {
      setDrafts((prev) => ({ ...prev, [bucket]: "" }));
    }
  };

  const handleRemoveRule = async (bucket: ToolPermissionDecision, pattern: string) => {
    const nextRules = normalizeToolPermissionRules({
      ...rules,
      [bucket]: rules[bucket].filter((item) => item !== pattern)
    });
    await savePermissions({ toolPermissionRules: nextRules });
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
        <h3 className="flex items-center gap-1.5 text-sm font-semibold">
          <Shield className="h-3.5 w-3.5 text-accent" />
          权限与工具规则
        </h3>
      )}

      {feedback && (
        <div
          role="alert"
          data-testid="settings-permissions-feedback"
          className={`rounded-lg px-2.5 py-1.5 text-[11px] ${
            feedback.kind === "warning" ? "bg-status-warn-bg text-status-warn-fg" : "bg-danger/10 text-danger"
          }`}
        >
          {feedback.text}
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
          <label htmlFor="settings-default-permission-mode" className="text-xs font-medium">
            默认权限模式
          </label>
          <Select
            ref={permissionModeSelectRef}
            id="settings-default-permission-mode"
            data-testid="settings-default-permission-mode"
            aria-label="默认权限模式"
            disabled={busy}
            value={currentDefaultMode}
            onChange={(e) => void savePermissions({ permissionMode: e.target.value as PermissionMode })}
            className="shrink-0"
          >
            {PERMISSION_MODE_METADATA.map((m) => {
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
      {orgDeniedTools.length > 0 && (
        <Card
          data-testid="settings-org-denied-tools"
          data-setting-anchor="permissions-org-denied"
          variant="sidebar"
          padding="sm"
          className={`space-y-2 ${highlightedAnchor === "permissions-org-denied" ? "ring-2 ring-accent/50 transition" : ""}`}
        >
          <div className="flex items-center gap-1.5 text-xs font-medium">
            <Lock className="h-3.5 w-3.5 text-danger" />
            <span>组织策略禁用列表</span>
          </div>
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
        </Card>
      )}

      {/* Personal Per-Tool Rules (Allow / Ask / Deny) */}
      <Card
        data-testid="settings-tool-permission-rules"
        data-setting-anchor="permissions-tool-rules"
        variant="sidebar"
        padding="none"
        className={`overflow-hidden ${highlightedAnchor === "permissions-tool-rules" ? "ring-2 ring-accent/50 transition" : ""}`}
      >
        <div className="flex items-center gap-1.5 border-b border-subtle px-3.5 py-2.5 text-xs font-medium">
          <ShieldCheck className="h-3.5 w-3.5 text-accent" />
          <span>按工具权限规则</span>
        </div>

        <div className="divide-y divide-subtle">
          {RULE_BUCKETS.map((bucket) => {
            const list = rules[bucket.key];
            const isQuickAddOpen = activeBucket === bucket.key && availableSuggestions.length > 0;
            return (
              <div
                key={bucket.key}
                data-testid={`tool-rule-bucket-${bucket.key}`}
                className="space-y-2 px-3.5 py-3"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="block text-xs font-medium text-fg">{bucket.title}</span>
                  {availableSuggestions.length > 0 && (
                    <button
                      type="button"
                      data-testid={`tool-rule-quick-toggle-${bucket.key}`}
                      aria-expanded={isQuickAddOpen}
                      onClick={() =>
                        setActiveBucket((cur) => (cur === bucket.key ? null : bucket.key))
                      }
                      className="inline-flex items-center gap-1 rounded-md border border-subtle bg-elevated px-2 py-0.5 text-[11px] font-medium text-fg-secondary transition hover:border-strong hover:bg-hover hover:text-fg"
                    >
                      {isQuickAddOpen ? (
                        <ChevronDown className="h-3 w-3 shrink-0" aria-hidden="true" />
                      ) : (
                        <ChevronRight className="h-3 w-3 shrink-0" aria-hidden="true" />
                      )}
                      <span>{isQuickAddOpen ? "收起建议" : "常用工具"}</span>
                    </button>
                  )}
                </div>

                {list.length > 0 && (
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
                )}

                <div className="flex flex-wrap items-center gap-1.5">
                  <Input
                    type="text"
                    disabled={busy}
                    data-testid={`tool-rule-input-${bucket.key}`}
                    aria-label={`${bucket.title}工具匹配模式`}
                    placeholder="工具名称"
                    value={drafts[bucket.key]}
                    onFocus={() => setActiveBucket(bucket.key)}
                    onChange={(e) =>
                      setDrafts((prev) => ({ ...prev, [bucket.key]: e.target.value }))
                    }
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        void handleAddRule(bucket.key, drafts[bucket.key]);
                      }
                    }}
                    surface="elevated"
                    controlSize="xs"
                    className="font-code min-w-[160px] flex-1 px-2.5"
                  />
                  <Button
                    variant="secondary"
                    size="xs"
                    disabled={busy || !drafts[bucket.key].trim()}
                    data-testid={`tool-rule-add-${bucket.key}`}
                    onClick={() => void handleAddRule(bucket.key, drafts[bucket.key])}
                    className="shrink-0 gap-1 bg-elevated px-2.5 disabled:opacity-45"
                  >
                    <Plus className="h-3 w-3" />
                    <span>添加规则</span>
                  </Button>
                </div>

                {isQuickAddOpen && (
                  <div
                    data-testid={`tool-rule-suggestions-${bucket.key}`}
                    className="flex flex-wrap items-center gap-1 text-[10px]"
                  >
                    {availableSuggestions.map((preset) => (
                      <button
                        key={preset}
                        type="button"
                        disabled={busy}
                        onClick={() => void handleAddRule(bucket.key, preset)}
                        className="font-code rounded border border-subtle bg-elevated px-1.5 py-0.5 text-fg-secondary transition hover:border-strong hover:bg-hover hover:text-fg disabled:opacity-40"
                      >
                        +{preset}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </Card>
    </section>
  );
};
