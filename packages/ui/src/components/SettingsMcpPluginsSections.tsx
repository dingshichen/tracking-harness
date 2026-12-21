import React, { useEffect, useRef, useState } from "react";
import {
  Blocks,
  BookOpen,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  Lock,
  MoreHorizontal,
  Pencil,
  Plug,
  Plus,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Trash2,
  Unlink,
  Wrench,
  X
} from "lucide-react";
import {
  BUILTIN_MCP_TEMPLATES,
  CLOUD_ONE_CLICK_GITHUB_TEMPLATE_ID,
  filterCloudAllowedMcpServers,
  isMaskedMcpValue,
  isSafeMcpEnvReferenceValue,
  isSensitiveMcpEntry,
  isSensitiveMcpKey,
  type CloudConnectionStatus,
  type McpCatalogTemplate,
  type McpOAuthStatus,
  type McpServerConfig,
  type McpServerOAuthConfig,
  type McpTestResult,
  type OrgMcpCatalogItem,
  type PluginConfig
} from "@tracking-harness/protocol";
import { Button, DropdownButton, Input, Select, Switch } from "../primitives/index.js";
import { formatMcpCategoryLabel, redactUrlForDisplay } from "../utils/labels.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { useScopedConfigData } from "./ConfigScopeSwitch.js";
import { McpCapabilitiesPanel } from "./McpCapabilitiesPanel.js";

type McpTransport = McpServerConfig["transport"];

const MCP_TRANSPORT_META: Record<
  McpTransport,
  { label: string; shortLabel: string; urlPlaceholder?: string }
> = {
  stdio: {
    label: "Stdio（本地进程）",
    shortLabel: "Stdio"
  },
  streamable_http: {
    label: "Streamable HTTP",
    shortLabel: "HTTP",
    urlPlaceholder: "https://mcp.example.com/mcp"
  },
  sse: {
    label: "SSE（服务器推送事件）",
    shortLabel: "SSE",
    urlPlaceholder: "https://mcp.example.com/sse"
  }
};

interface McpKvDraftRow {
  key: string;
  value: string;
  secret: boolean;
  secretPinned?: boolean;
  showPlain: boolean;
  maskedFromServer: boolean;
  placeholder?: string;
}

/**
 * 解析命令行空格分隔参数，支持单双引号包裹含空格的片段（保留 Windows 路径反斜杠）。
 * @author ding.shichen
 */
function parseMcpArgs(raw: string): string[] {
  const out: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let hasToken = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        out.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (hasToken) {
    out.push(current);
  }
  return out;
}

function formatMcpArgs(args?: string[]): string {
  if (!args || args.length === 0) return "";
  return args
    .map((arg) => (/[\s"']/.test(arg) ? `"${arg.replace(/"/g, "'")}"` : arg))
    .join(" ");
}

function validateMcpHttpUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return "HTTP / SSE 传输方式必须填写服务器 URL。";
  }
  if (!/^https?:\/\//i.test(trimmed)) {
    return "服务器 URL 必须以 http:// 或 https:// 开头。";
  }
  try {
    const parsed = new URL(trimmed);
    if (!parsed.hostname) {
      return "请输入有效的 http(s):// URL。";
    }
  } catch {
    return "请输入有效的 http(s):// URL。";
  }
  return null;
}

function createSlugId(name: string, existingIds: Set<string>, fallback = "mcp"): string {
  const base =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 24) || fallback;
  let candidate = base;
  let idx = 2;
  while (existingIds.has(candidate)) {
    candidate = `${base}-${idx}`;
    idx += 1;
  }
  return candidate;
}

function toKvDraftRows(
  record?: Record<string, string>,
  secretKeys?: readonly string[]
): McpKvDraftRow[] {
  if (!record) return [];
  const explicitSet = new Set(secretKeys ?? []);
  return Object.entries(record).map(([key, value]) => {
    const masked = isMaskedMcpValue(value);
    const pinned = explicitSet.has(key);
    const isEnvRef = isSafeMcpEnvReferenceValue(value);
    const secret = masked || isSensitiveMcpEntry(key, value, Array.from(explicitSet));
    const isEmptySecretPlaceholder = value.trim() === "" && secret;
    return {
      key,
      value,
      secret,
      secretPinned: pinned && !isSensitiveMcpKey(key),
      showPlain: isEnvRef,
      maskedFromServer: masked,
      ...(isEmptySecretPlaceholder ? { placeholder: "输入本机凭据或 ${环境变量名}" } : {})
    };
  });
}

function fromKvDraftRows(rows: readonly McpKvDraftRow[]): {
  record?: Record<string, string>;
  secretKeys?: string[];
} {
  const record: Record<string, string> = {};
  const secretKeys: string[] = [];
  for (const row of rows) {
    const key = row.key.trim();
    if (!key) continue;
    // 对预填模板里尚未填写的可选空值凭据，仅在用户实际填写后才写入 env/headers
    if (row.value === "" && row.placeholder) continue;
    record[key] = row.value;
    if (row.secret || isSensitiveMcpEntry(key, row.value)) {
      secretKeys.push(key);
    }
  }
  return {
    record: Object.keys(record).length > 0 ? record : undefined,
    secretKeys: secretKeys.length > 0 ? Array.from(new Set(secretKeys)) : undefined
  };
}

/**
 * Settings 弹窗内的 MCP Connectors 进阶配置面板：
 * 支持 stdio env / HTTP headers 键值对编辑（敏感值脱敏回显）、连通性测试与 toolCount 刷新、
 * 以及内置常用模板与组织中控推荐 MCP 目录的一键预填。
 *
 * @author ding.shichen
 */
function formatMcpOAuthStatusLabel(status: McpOAuthStatus | undefined): string {
  switch (status) {
    case "pending":
      return "等待回调";
    case "connected":
      return "已授权";
    case "expired":
      return "已过期";
    case "revoked":
      return "已撤销";
    case "error":
      return "授权异常";
    default:
      return "未授权";
  }
}

export interface CloudOneClickConnectionItem {
  id: string;
  name: string;
  connected: boolean;
  status?: CloudConnectionStatus;
  accountLabel?: string;
  busy?: boolean;
  errorText?: string | null;
  oauthAvailable?: boolean;
  patFallbackAvailable?: boolean;
  onConnect?: () => void;
  onDisconnect?: () => void;
  onSubmitPat?: (token: string) => Promise<void> | void;
}

/**
 * 云端一键连接展示区：
 * - 未连接首屏只显示一键连接按钮，不出现个人访问令牌、客户端编号、地址、命令或说明文字；
 * - 个人访问令牌仅作为授权进行中或失败后的退路按需展开；
 * - 已连接时保持安静，仅展示所连账号与断开入口，断开时执行简洁后果确认；
 * - 全程不出现「已同步」「MCP」「远程服务」「连接器」等字眼。
 *
 * @author ding.shichen
 */
export const CloudOneClickConnectionsView: React.FC<{
  connections: readonly CloudOneClickConnectionItem[];
}> = ({ connections }) => {
  const [confirmDisconnectId, setConfirmDisconnectId] = useState<string | null>(null);
  const [patOpenById, setPatOpenById] = useState<Record<string, boolean>>({});
  const [patDraftById, setPatDraftById] = useState<Record<string, string>>({});
  const [patBusyById, setPatBusyById] = useState<Record<string, boolean>>({});
  const [patErrorById, setPatErrorById] = useState<Record<string, string | null>>({});

  useEffect(() => {
    const connectedIds = new Set(connections.filter((c) => c.connected).map((c) => c.id));
    setConfirmDisconnectId((prev) => (prev && connectedIds.has(prev) ? prev : null));
    setPatOpenById((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const id of connectedIds) {
        if (next[id]) {
          delete next[id];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [connections]);

  if (connections.length === 0) {
    return <div data-testid="cloud-connections-list" />;
  }

  const handlePatSubmit = async (item: CloudOneClickConnectionItem) => {
    if (!item.onSubmitPat) return;
    const raw = (patDraftById[item.id] ?? "").trim();
    if (!raw) {
      setPatErrorById((prev) => ({ ...prev, [item.id]: "请输入个人访问令牌。" }));
      return;
    }
    setPatBusyById((prev) => ({ ...prev, [item.id]: true }));
    setPatErrorById((prev) => ({ ...prev, [item.id]: null }));
    try {
      await item.onSubmitPat(raw);
      setPatDraftById((prev) => ({ ...prev, [item.id]: "" }));
      setPatOpenById((prev) => ({ ...prev, [item.id]: false }));
    } catch (err) {
      setPatErrorById((prev) => ({
        ...prev,
        [item.id]: err instanceof Error ? err.message : "连接失败，请检查令牌后重试。"
      }));
    } finally {
      setPatBusyById((prev) => ({ ...prev, [item.id]: false }));
    }
  };

  return (
    <div data-testid="cloud-connections-list" className="space-y-2">
      {connections.map((item) => {
        const effStatus: CloudConnectionStatus =
          item.status ?? (item.connected ? "connected" : "disconnected");
        const isConnected = effStatus === "connected" || item.connected;
        const isExpired = effStatus === "expired";
        const isPending = effStatus === "pending";
        const isConfirmingDisconnect = isConnected && confirmDisconnectId === item.id;
        const isPatOpen = !isConnected && Boolean(patOpenById[item.id]);
        const showPatFallbackTrigger =
          !isConnected &&
          !isPatOpen &&
          Boolean(item.patFallbackAvailable && item.onSubmitPat) &&
          (item.oauthAvailable === false ||
            isPending ||
            effStatus === "error" ||
            Boolean(item.errorText));
        const patBusy = Boolean(patBusyById[item.id]);
        const patError = patErrorById[item.id];

        return (
          <div
            key={item.id}
            data-testid={`cloud-connection-item-${item.id}`}
            className="space-y-2.5 rounded-xl border border-subtle bg-sidebar px-3.5 py-2.5"
          >
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0 flex-1">
                <div className="truncate text-xs font-medium text-fg">{item.name}</div>
                {isConnected && item.accountLabel && (
                  <div className="mt-0.5 truncate text-[11px] text-fg-secondary">
                    {item.accountLabel}
                  </div>
                )}
                {isExpired && (
                  <div className="mt-0.5 truncate text-[11px] text-status-warn-fg">
                    {item.accountLabel ? `${item.accountLabel} · 授权已失效` : "授权已失效"}
                  </div>
                )}
                {!isConnected && !isExpired && item.errorText && (
                  <div className="mt-0.5 break-words text-[11px] text-danger">
                    {item.errorText}
                  </div>
                )}
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                {showPatFallbackTrigger && (
                  <Button
                    variant="ghost"
                    size="xs"
                    data-testid={`cloud-connection-pat-fallback-btn-${item.id}`}
                    disabled={item.busy || patBusy}
                    onClick={() => {
                      setPatErrorById((prev) => ({ ...prev, [item.id]: null }));
                      setPatOpenById((prev) => ({ ...prev, [item.id]: true }));
                    }}
                  >
                    使用个人访问令牌
                  </Button>
                )}

                {isConnected ? (
                  item.onDisconnect ? (
                    <Button
                      variant="secondary"
                      size="xs"
                      data-testid={`cloud-connection-disconnect-${item.id}`}
                      disabled={item.busy || isConfirmingDisconnect}
                      onClick={() => setConfirmDisconnectId(item.id)}
                    >
                      断开
                    </Button>
                  ) : null
                ) : (
                  <Button
                    variant="primary"
                    size="xs"
                    data-testid={
                      isExpired
                        ? `cloud-connection-reconnect-${item.id}`
                        : `cloud-connection-connect-${item.id}`
                    }
                    disabled={item.busy || patBusy}
                    onClick={item.onConnect}
                  >
                    {item.busy ? "连接中..." : isExpired ? "重新连接" : `连接 ${item.name}`}
                  </Button>
                )}
              </div>
            </div>

            {isConfirmingDisconnect && (
              <div
                data-testid={`cloud-connection-disconnect-confirm-${item.id}`}
                className="flex flex-wrap items-center justify-between gap-2 border-t border-subtle pt-2.5"
              >
                <span className="text-[11px] text-fg-secondary">
                  断开后，你的对话和自己的 Bot 将无法继续访问 {item.name}。
                </span>
                <div className="flex shrink-0 items-center gap-1.5">
                  <Button
                    variant="secondary"
                    size="xs"
                    disabled={item.busy}
                    onClick={() => setConfirmDisconnectId(null)}
                  >
                    取消
                  </Button>
                  <Button
                    variant="dangerSolid"
                    size="xs"
                    data-testid={`cloud-connection-confirm-disconnect-${item.id}`}
                    disabled={item.busy}
                    onClick={() => {
                      setConfirmDisconnectId(null);
                      item.onDisconnect?.();
                    }}
                  >
                    确认断开
                  </Button>
                </div>
              </div>
            )}

            {isPatOpen && (
              <form
                data-testid={`cloud-connection-pat-panel-${item.id}`}
                onSubmit={(e) => {
                  e.preventDefault();
                  void handlePatSubmit(item);
                }}
                className="space-y-2 border-t border-subtle pt-2.5"
              >
                <div className="flex items-center gap-2">
                  <Input
                    type="password"
                    surface="elevated"
                    controlSize="xs"
                    fullWidth
                    autoComplete="off"
                    aria-label={`${item.name} 个人访问令牌`}
                    data-testid={`cloud-connection-pat-input-${item.id}`}
                    placeholder="输入个人访问令牌"
                    value={patDraftById[item.id] ?? ""}
                    disabled={patBusy}
                    onChange={(e) => {
                      const val = e.target.value;
                      setPatDraftById((prev) => ({ ...prev, [item.id]: val }));
                      if (patError) {
                        setPatErrorById((prev) => ({ ...prev, [item.id]: null }));
                      }
                    }}
                  />
                  <Button
                    type="button"
                    variant="secondary"
                    size="xs"
                    disabled={patBusy}
                    onClick={() => {
                      setPatOpenById((prev) => ({ ...prev, [item.id]: false }));
                      setPatDraftById((prev) => ({ ...prev, [item.id]: "" }));
                      setPatErrorById((prev) => ({ ...prev, [item.id]: null }));
                    }}
                  >
                    取消
                  </Button>
                  <Button
                    type="submit"
                    variant="primary"
                    size="xs"
                    data-testid={`cloud-connection-pat-submit-${item.id}`}
                    disabled={patBusy}
                  >
                    {patBusy ? "连接中..." : "确认连接"}
                  </Button>
                </div>
                {patError && (
                  <div className="break-words text-[11px] text-danger">{patError}</div>
                )}
              </form>
            )}
          </div>
        );
      })}
    </div>
  );
};

export const SettingsMcpSection: React.FC<{
  modalOpen: boolean;
  embedded?: boolean;
  highlightedAnchor?: string | null;
  cloudConnections?: readonly CloudOneClickConnectionItem[];
}> = ({ modalOpen, embedded = false, highlightedAnchor = null, cloudConnections }) => {
  const {
    authStatus,
    controlCenterUrl,
    platformBridge,
    settingsFocusSection,
    clearSettingsFocusSection,
    effectiveCatalog,
    mcpOAuthConnections,
    mcpCapabilitiesByServer,
    cloudConnections: storeCloudConnections,
    loadMcpOAuthConnections,
    loadCloudConnections,
    startCloudConnectionOAuth,
    connectCloudConnectionPat,
    disconnectCloudConnection,
    loadMcpCapabilities,
    startMcpOAuthFlow,
    completeMcpOAuthCallback,
    refreshMcpOAuthConnection,
    revokeMcpOAuthConnection,
    upsertMcpServer,
    deleteMcpServer,
    toggleMcpServer,
    testMcpServer,
    showToast
  } = useHarnessStore();
  const { settings, effectiveMode: executionMode } = useScopedConfigData();

  const [mcpFormOpen, setMcpFormOpen] = useState(false);
  const [templatesOpen, setTemplatesOpen] = useState(false);

  useEffect(() => {
    if (!mcpFormOpen && !templatesOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (mcpFormOpen) setMcpFormOpen(false);
        else setTemplatesOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [mcpFormOpen, templatesOpen]);
  const [editingMcpId, setEditingMcpId] = useState<string | null>(null);
  const [mcpTemplateId, setMcpTemplateId] = useState<string | undefined>(undefined);
  const [mcpName, setMcpName] = useState("");
  const [mcpDescription, setMcpDescription] = useState("");
  const [mcpTransport, setMcpTransport] = useState<McpTransport>("stdio");
  const [mcpCommand, setMcpCommand] = useState("");
  const [mcpArgsInput, setMcpArgsInput] = useState("");
  const [mcpUrl, setMcpUrl] = useState("");
  const [mcpEnvRows, setMcpEnvRows] = useState<McpKvDraftRow[]>([]);
  const [mcpHeaderRows, setMcpHeaderRows] = useState<McpKvDraftRow[]>([]);
  const [mcpOAuthEnabled, setMcpOAuthEnabled] = useState(false);
  const [mcpOAuthAuthUrl, setMcpOAuthAuthUrl] = useState("");
  const [mcpOAuthTokenUrl, setMcpOAuthTokenUrl] = useState("");
  const [mcpOAuthClientId, setMcpOAuthClientId] = useState("");
  const [mcpOAuthClientSecret, setMcpOAuthClientSecret] = useState("");
  const [mcpOAuthScopesInput, setMcpOAuthScopesInput] = useState("");
  const [mcpEnabled, setMcpEnabled] = useState(true);
  const [mcpDraftToolCount, setMcpDraftToolCount] = useState(0);
  const [mcpDraftResourceCount, setMcpDraftResourceCount] = useState<number | undefined>(undefined);
  const [mcpDraftPromptCount, setMcpDraftPromptCount] = useState<number | undefined>(undefined);
  const [mcpDraftTestStatus, setMcpDraftTestStatus] = useState<"ok" | "error" | undefined>(undefined);
  const [mcpDraftTestError, setMcpDraftTestError] = useState<string | undefined>(undefined);
  const [mcpDraftTestedAt, setMcpDraftTestedAt] = useState<string | undefined>(undefined);

  const [mcpFormBusy, setMcpFormBusy] = useState(false);
  const [mcpFormError, setMcpFormError] = useState<string | null>(null);
  const [mcpFeedback, setMcpFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [mcpTestingForm, setMcpTestingForm] = useState(false);
  const [mcpFormTestResult, setMcpFormTestResult] = useState<McpTestResult | null>(null);
  const [testingById, setTestingById] = useState<Record<string, boolean>>({});
  const [expandedCapsById, setExpandedCapsById] = useState<Record<string, boolean>>({});
  const [oauthBusyById, setOauthBusyById] = useState<Record<string, boolean>>({});
  const [pendingOAuthStateById, setPendingOAuthStateById] = useState<Record<string, string>>({});
  const [pendingOAuthSecretById, setPendingOAuthSecretById] = useState<Record<string, string>>({});
  const [manualOAuthCodeById, setManualOAuthCodeById] = useState<Record<string, string>>({});
  const [confirmDeleteMcpId, setConfirmDeleteMcpId] = useState<string | null>(null);
  const [confirmRevokeOAuthId, setConfirmRevokeOAuthId] = useState<string | null>(null);
  const [cloudBusyById, setCloudBusyById] = useState<Record<string, boolean>>({});
  const [cloudErrorById, setCloudErrorById] = useState<Record<string, string | null>>({});

  const mcpSectionRef = useRef<HTMLElement>(null);
  const addMcpButtonRef = useRef<HTMLButtonElement>(null);
  const mcpNameInputRef = useRef<HTMLInputElement>(null);
  const pendingFocusMcpNameRef = useRef(false);
  // 表单世代计数：防止上一次保存收尾在用户已切入新增/编辑表单后误重置当前表单 (@author ding.shichen)
  const mcpFormEpochRef = useRef(0);

  const resetMcpForm = () => {
    mcpFormEpochRef.current += 1;
    setMcpFormBusy(false);
    setMcpFormOpen(false);
    setEditingMcpId(null);
    setMcpTemplateId(undefined);
    setMcpName("");
    setMcpDescription("");
    setMcpTransport("stdio");
    setMcpCommand("");
    setMcpArgsInput("");
    setMcpUrl("");
    setMcpEnvRows([]);
    setMcpHeaderRows([]);
    setMcpOAuthEnabled(false);
    setMcpOAuthAuthUrl("");
    setMcpOAuthTokenUrl("");
    setMcpOAuthClientId("");
    setMcpOAuthClientSecret("");
    setMcpOAuthScopesInput("");
    setMcpEnabled(true);
    setMcpDraftToolCount(0);
    setMcpDraftResourceCount(undefined);
    setMcpDraftPromptCount(undefined);
    setMcpDraftTestStatus(undefined);
    setMcpDraftTestError(undefined);
    setMcpDraftTestedAt(undefined);
    setMcpFormError(null);
    setMcpFormTestResult(null);
    setMcpTestingForm(false);
    pendingFocusMcpNameRef.current = false;
  };

  const openAddMcpForm = () => {
    mcpFormEpochRef.current += 1;
    setMcpFormBusy(false);
    setEditingMcpId(null);
    setMcpTemplateId(undefined);
    setMcpName("");
    setMcpDescription("");
    setMcpTransport("stdio");
    setMcpCommand("");
    setMcpArgsInput("");
    setMcpUrl("");
    setMcpEnvRows([]);
    setMcpHeaderRows([]);
    setMcpOAuthEnabled(false);
    setMcpOAuthAuthUrl("");
    setMcpOAuthTokenUrl("");
    setMcpOAuthClientId("");
    setMcpOAuthClientSecret("");
    setMcpOAuthScopesInput("");
    setMcpEnabled(true);
    setMcpDraftToolCount(0);
    setMcpDraftResourceCount(undefined);
    setMcpDraftPromptCount(undefined);
    setMcpDraftTestStatus(undefined);
    setMcpDraftTestError(undefined);
    setMcpDraftTestedAt(undefined);
    setMcpFormError(null);
    setMcpFormTestResult(null);
    setMcpTestingForm(false);
    pendingFocusMcpNameRef.current = true;
    setMcpFormOpen(true);
  };

  const openEditMcpForm = (srv: McpServerConfig) => {
    mcpFormEpochRef.current += 1;
    setMcpFormBusy(false);
    setTemplatesOpen(false);
    setEditingMcpId(srv.id);
    setMcpTemplateId(srv.templateId);
    setMcpName(srv.name);
    setMcpDescription(srv.description ?? "");
    setMcpTransport(srv.transport);
    setMcpCommand(srv.command ?? "");
    setMcpArgsInput(formatMcpArgs(srv.args));
    setMcpUrl(srv.url ?? "");
    setMcpEnvRows(toKvDraftRows(srv.env, srv.secretEnvKeys));
    setMcpHeaderRows(toKvDraftRows(srv.headers, srv.secretHeaderKeys));
    setMcpOAuthEnabled(Boolean(srv.oauth?.enabled));
    setMcpOAuthAuthUrl(srv.oauth?.authorizationUrl ?? "");
    setMcpOAuthTokenUrl(srv.oauth?.tokenUrl ?? "");
    setMcpOAuthClientId(srv.oauth?.clientId ?? "");
    setMcpOAuthClientSecret("");
    setMcpOAuthScopesInput((srv.oauth?.scopes ?? []).join(" "));
    setMcpEnabled(srv.enabled);
    setMcpDraftToolCount(srv.toolCount ?? 0);
    setMcpDraftResourceCount(srv.resourceCount);
    setMcpDraftPromptCount(srv.promptCount);
    setMcpDraftTestStatus(srv.lastTestStatus);
    setMcpDraftTestError(srv.lastTestError);
    setMcpDraftTestedAt(srv.lastTestedAt);
    setMcpFormError(null);
    setMcpFormTestResult(null);
    setMcpTestingForm(false);
    pendingFocusMcpNameRef.current = true;
    setMcpFormOpen(true);
  };

  const applyBuiltinTemplate = (tpl: McpCatalogTemplate) => {
    mcpFormEpochRef.current += 1;
    setMcpFormBusy(false);
    setEditingMcpId(null);
    setMcpTemplateId(tpl.id);
    setMcpName(tpl.name);
    setMcpDescription(tpl.description);
    setMcpTransport(tpl.transport);
    setMcpCommand(tpl.command ?? "");
    setMcpArgsInput(formatMcpArgs(tpl.args));
    setMcpUrl(tpl.url ?? "");
    setMcpEnvRows(
      tpl.recommendedEnvKeys.map((hint) => ({
        key: hint.key,
        value: "",
        secret: hint.secret,
        showPlain: false,
        maskedFromServer: false,
        placeholder: hint.placeholder ?? hint.description
      }))
    );
    setMcpHeaderRows(
      tpl.recommendedHeaderKeys.map((hint) => ({
        key: hint.key,
        value: "",
        secret: hint.secret,
        showPlain: false,
        maskedFromServer: false,
        placeholder: hint.placeholder ?? hint.description
      }))
    );
    setMcpOAuthEnabled(false);
    setMcpOAuthAuthUrl("");
    setMcpOAuthTokenUrl("");
    setMcpOAuthClientId("");
    setMcpOAuthClientSecret("");
    setMcpOAuthScopesInput("");
    setMcpEnabled(true);
    setMcpDraftToolCount(0);
    setMcpDraftResourceCount(undefined);
    setMcpDraftPromptCount(undefined);
    setMcpDraftTestStatus(undefined);
    setMcpDraftTestError(undefined);
    setMcpDraftTestedAt(undefined);
    setMcpFormError(null);
    setMcpFormTestResult(null);
    setTemplatesOpen(false);
    pendingFocusMcpNameRef.current = true;
    setMcpFormOpen(true);
  };

  const applyOrgCatalogTemplate = (item: OrgMcpCatalogItem) => {
    mcpFormEpochRef.current += 1;
    setMcpFormBusy(false);
    setEditingMcpId(null);
    setMcpTemplateId(item.id);
    setMcpName(item.name);
    setMcpDescription(item.description);
    setMcpTransport(item.transport);
    setMcpCommand(item.command ?? "");
    setMcpArgsInput(formatMcpArgs(item.args));
    setMcpUrl(item.url ?? "");
    setMcpEnvRows(
      Object.entries(item.env ?? {}).map(([key, value]) => {
        const masked = isMaskedMcpValue(value);
        const secret = masked || item.secretEnvKeys.includes(key) || isSensitiveMcpKey(key);
        return {
          key,
          value: masked ? "" : value,
          secret,
          showPlain: false,
          maskedFromServer: false,
          placeholder: masked ? `组织模板要求填写 ${key}（${value}）` : undefined
        };
      })
    );
    setMcpHeaderRows(
      Object.entries(item.headers ?? {}).map(([key, value]) => {
        const masked = isMaskedMcpValue(value);
        const secret = masked || item.secretHeaderKeys.includes(key) || isSensitiveMcpKey(key);
        return {
          key,
          value: masked ? "" : value,
          secret,
          showPlain: false,
          maskedFromServer: false,
          placeholder: masked ? `组织模板要求填写 ${key}（${value}）` : undefined
        };
      })
    );
    setMcpOAuthEnabled(false);
    setMcpOAuthAuthUrl("");
    setMcpOAuthTokenUrl("");
    setMcpOAuthClientId("");
    setMcpOAuthClientSecret("");
    setMcpOAuthScopesInput("");
    setMcpEnabled(true);
    setMcpDraftToolCount(0);
    setMcpDraftResourceCount(undefined);
    setMcpDraftPromptCount(undefined);
    setMcpDraftTestStatus(undefined);
    setMcpDraftTestError(undefined);
    setMcpDraftTestedAt(undefined);
    setMcpFormError(null);
    setMcpFormTestResult(null);
    setTemplatesOpen(false);
    pendingFocusMcpNameRef.current = true;
    setMcpFormOpen(true);
  };

  const hasExternalCloudConnections = cloudConnections !== undefined;

  useEffect(() => {
    if (!modalOpen) {
      resetMcpForm();
      setTemplatesOpen(false);
      setMcpFeedback(null);
      setExpandedCapsById({});
      setCloudBusyById({});
      setCloudErrorById({});
      return;
    }
    if (authStatus === "authenticated") {
      if (!hasExternalCloudConnections) {
        void loadCloudConnections();
      }
      if (executionMode !== "cloud") {
        void loadMcpOAuthConnections();
      }
    }
  }, [
    modalOpen,
    authStatus,
    executionMode,
    hasExternalCloudConnections,
    loadCloudConnections,
    loadMcpOAuthConnections
  ]);

  useEffect(() => {
    if (!modalOpen || settingsFocusSection !== "mcp") return;
    clearSettingsFocusSection();
    mcpSectionRef.current?.scrollIntoView?.({ block: "nearest" });
    if (executionMode !== "cloud") {
      if ((settings?.mcpServers ?? []).length === 0) {
        openAddMcpForm();
      } else {
        addMcpButtonRef.current?.focus();
      }
    }
  }, [modalOpen, settingsFocusSection, settings?.mcpServers?.length, executionMode, clearSettingsFocusSection]);

  useEffect(() => {
    if (mcpFormOpen && pendingFocusMcpNameRef.current) {
      pendingFocusMcpNameRef.current = false;
      mcpNameInputRef.current?.focus();
    }
  }, [mcpFormOpen]);

  const resolvedCloudItems: readonly CloudOneClickConnectionItem[] =
    cloudConnections !== undefined
      ? cloudConnections
      : authStatus === "authenticated"
        ? (storeCloudConnections.length > 0
            ? storeCloudConnections
            : [
                {
                  id: "github" as const,
                  name: "GitHub",
                  status: "disconnected" as const,
                  connected: false,
                  accountLabel: null,
                  accountLogin: null,
                  accountName: null,
                  accountAvatarUrl: null,
                  authMethod: null,
                  oauthAvailable: true,
                  patFallbackAvailable: true,
                  lastError: null,
                  updatedAt: null
                }
              ]
          ).map((conn) => ({
            id: conn.id,
            name: conn.name,
            connected: conn.connected,
            status: conn.status,
            accountLabel: conn.accountLabel ?? undefined,
            busy: Boolean(cloudBusyById[conn.id]),
            errorText: cloudErrorById[conn.id] ?? conn.lastError ?? null,
            oauthAvailable: conn.oauthAvailable,
            patFallbackAvailable: conn.patFallbackAvailable,
            onConnect: () => {
              setCloudBusyById((prev) => ({ ...prev, [conn.id]: true }));
              setCloudErrorById((prev) => ({ ...prev, [conn.id]: null }));
              void startCloudConnectionOAuth(conn.id)
                .catch((err) => {
                  const msg = err instanceof Error ? err.message : String(err);
                  setCloudErrorById((prev) => ({ ...prev, [conn.id]: msg }));
                })
                .finally(() => {
                  setCloudBusyById((prev) => ({ ...prev, [conn.id]: false }));
                });
            },
            onDisconnect: () => {
              setCloudBusyById((prev) => ({ ...prev, [conn.id]: true }));
              setCloudErrorById((prev) => ({ ...prev, [conn.id]: null }));
              void disconnectCloudConnection(conn.id)
                .then(() => {
                  showToast(`已断开 ${conn.name}`);
                })
                .catch((err) => {
                  const msg = err instanceof Error ? err.message : String(err);
                  setCloudErrorById((prev) => ({ ...prev, [conn.id]: msg }));
                })
                .finally(() => {
                  setCloudBusyById((prev) => ({ ...prev, [conn.id]: false }));
                });
            },
            onSubmitPat: async (token: string) => {
              setCloudErrorById((prev) => ({ ...prev, [conn.id]: null }));
              await connectCloudConnectionPat(conn.id, token);
              showToast(`已连接 ${conn.name}`);
            }
          }))
        : [];

  if (executionMode === "cloud") {
    return (
      <section
        ref={mcpSectionRef}
        tabIndex={-1}
        data-testid="settings-mcp-section"
        data-setting-anchor="mcp-connectors"
        className={`${
          embedded
            ? "space-y-3 outline-none"
            : "space-y-3 pt-4 outline-none border-t border-subtle"
        } ${
          highlightedAnchor === "mcp-connectors" || highlightedAnchor === "cloud-connections"
            ? "rounded-xl p-2 -mx-2 ring-2 ring-accent/50 transition"
            : ""
        }`}
      >
        <div data-setting-anchor="cloud-connections">
          <CloudOneClickConnectionsView connections={resolvedCloudItems} />
        </div>
      </section>
    );
  }

  if (!settings) return null;

  const mcpServers = settings.mcpServers ?? [];
  const workspaceMcpIssues = settings.workspaceMcpIssues ?? [];
  const editingServer = editingMcpId
    ? mcpServers.find((s) => s.id === editingMcpId)
    : undefined;
  const orgMcpCatalog = (effectiveCatalog?.mcpCatalog ?? []).filter((item) => item.enabled);

  const buildDraftMcpServer = (): { server?: McpServerConfig; error?: string } => {
    const trimmedName = mcpName.trim();
    if (!trimmedName) {
      return { error: "连接器名称不能为空。" };
    }
    if (mcpTransport === "stdio") {
      if (!mcpCommand.trim()) {
        return { error: "Stdio 传输方式必须填写启动命令。" };
      }
    } else {
      const urlErr = validateMcpHttpUrl(mcpUrl);
      if (urlErr) {
        return { error: urlErr };
      }
      if (mcpOAuthEnabled) {
        const authErr = validateMcpHttpUrl(mcpOAuthAuthUrl);
        if (authErr) {
          return { error: `OAuth Authorization URL 无效：${authErr}` };
        }
        const tokenErr = validateMcpHttpUrl(mcpOAuthTokenUrl);
        if (tokenErr) {
          return { error: `OAuth Token URL 无效：${tokenErr}` };
        }
        if (!mcpOAuthClientId.trim()) {
          return { error: "启用 OAuth 2.0 时必须填写 Client ID。" };
        }
      }
    }

    const existing = editingMcpId
      ? mcpServers.find((s) => s.id === editingMcpId)
      : undefined;
    const existingIds = new Set(mcpServers.map((s) => s.id));
    const id = existing?.id ?? createSlugId(trimmedName, existingIds, "mcp");
    const parsedArgs = mcpTransport === "stdio" ? parseMcpArgs(mcpArgsInput) : [];
    const envParsed = mcpTransport === "stdio" ? fromKvDraftRows(mcpEnvRows) : {};
    const headersParsed = mcpTransport !== "stdio" ? fromKvDraftRows(mcpHeaderRows) : {};
    const oauthConfig: McpServerOAuthConfig | undefined =
      mcpTransport !== "stdio" && mcpOAuthEnabled
        ? {
            enabled: true,
            authorizationUrl: mcpOAuthAuthUrl.trim(),
            tokenUrl: mcpOAuthTokenUrl.trim(),
            clientId: mcpOAuthClientId.trim(),
            scopes: mcpOAuthScopesInput
              .split(/[\s,]+/)
              .map((item) => item.trim())
              .filter(Boolean)
          }
        : undefined;

    return {
      server: {
        id,
        name: trimmedName,
        description: mcpDescription.trim() || undefined,
        transport: mcpTransport,
        command: mcpTransport === "stdio" ? mcpCommand.trim() : undefined,
        args: mcpTransport === "stdio" && parsedArgs.length > 0 ? parsedArgs : undefined,
        env: envParsed.record,
        secretEnvKeys: envParsed.secretKeys,
        url: mcpTransport !== "stdio" ? mcpUrl.trim() : undefined,
        headers: headersParsed.record,
        secretHeaderKeys: headersParsed.secretKeys,
        oauth: oauthConfig,
        templateId: mcpTemplateId ?? existing?.templateId,
        enabled: mcpEnabled,
        toolCount: mcpDraftToolCount,
        ...(mcpDraftResourceCount !== undefined ? { resourceCount: mcpDraftResourceCount } : {}),
        ...(mcpDraftPromptCount !== undefined ? { promptCount: mcpDraftPromptCount } : {}),
        lastTestedAt: mcpDraftTestedAt,
        lastTestStatus: mcpDraftTestStatus,
        lastTestError: mcpDraftTestError
      }
    };
  };

  const handleTestDraftConnection = async () => {
    const built = buildDraftMcpServer();
    if (built.error || !built.server) {
      setMcpFormError(built.error ?? "连接器配置无效。");
      return;
    }
    setMcpFormError(null);
    setMcpFormTestResult(null);
    setMcpTestingForm(true);
    try {
      const res = await testMcpServer({
        id: editingMcpId ?? undefined,
        server: built.server
      });
      setMcpFormTestResult(res);
      setMcpDraftTestedAt(res.testedAt);
      setMcpDraftTestStatus(res.ok ? "ok" : "error");
      setMcpDraftTestError(res.ok ? undefined : res.error);
      if (res.ok) {
        setMcpDraftToolCount(res.toolCount);
        setMcpDraftResourceCount(res.resourceCount);
        setMcpDraftPromptCount(res.promptCount);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setMcpFormTestResult({
        ok: false,
        latencyMs: 0,
        toolCount: 0,
        tools: [],
        error: msg,
        testedAt: new Date().toISOString()
      });
    } finally {
      setMcpTestingForm(false);
    }
  };

  const handleSaveMcpServer = async () => {
    const built = buildDraftMcpServer();
    if (built.error || !built.server) {
      setMcpFormError(built.error ?? "连接器配置无效。");
      return;
    }
    const existing = editingMcpId
      ? mcpServers.find((s) => s.id === editingMcpId)
      : undefined;
    const nextServer = built.server;
    const testedSnapshot =
      mcpFormTestResult?.ok &&
      ((mcpFormTestResult.resources?.length ?? 0) > 0 ||
        (mcpFormTestResult.prompts?.length ?? 0) > 0 ||
        Boolean(mcpFormTestResult.resourcesError) ||
        Boolean(mcpFormTestResult.promptsError))
        ? mcpFormTestResult
        : null;
    const submitEpoch = mcpFormEpochRef.current;
    setMcpFormBusy(true);
    setMcpFormError(null);
    setMcpFeedback(null);
    try {
      await upsertMcpServer(nextServer);
      if (testedSnapshot) {
        useHarnessStore.setState((s) => ({
          mcpCapabilitiesByServer: {
            ...s.mcpCapabilitiesByServer,
            [nextServer.id]: {
              serverId: nextServer.id,
              serverName: nextServer.name,
              enabled: nextServer.enabled,
              resources: testedSnapshot.resources ?? [],
              prompts: testedSnapshot.prompts ?? [],
              ...(testedSnapshot.resourcesError
                ? { resourcesError: testedSnapshot.resourcesError }
                : {}),
              ...(testedSnapshot.promptsError
                ? { promptsError: testedSnapshot.promptsError }
                : {}),
              discoveredAt: testedSnapshot.testedAt
            }
          }
        }));
      }
      if (mcpFormEpochRef.current === submitEpoch) {
        const trimmedSecret = mcpOAuthEnabled ? mcpOAuthClientSecret.trim() : "";
        if (trimmedSecret) {
          setPendingOAuthSecretById((prev) => ({ ...prev, [nextServer.id]: trimmedSecret }));
        }
        resetMcpForm();
      }
      setMcpFeedback({
        ok: true,
        text: existing
          ? `已更新连接器「${nextServer.name}」。`
          : `已添加连接器「${nextServer.name}」。`
      });
    } catch (err) {
      if (mcpFormEpochRef.current === submitEpoch) {
        setMcpFormError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (mcpFormEpochRef.current === submitEpoch) {
        setMcpFormBusy(false);
      }
    }
  };

  const handleTestSavedServer = async (srv: McpServerConfig) => {
    setTestingById((prev) => ({ ...prev, [srv.id]: true }));
    setMcpFeedback(null);
    try {
      const res = await testMcpServer({ id: srv.id });
      const resCount = res.resourceCount ?? res.resources?.length ?? 0;
      const promptCount = res.promptCount ?? res.prompts?.length ?? 0;
      const capParts = [
        `${res.toolCount} 个工具`,
        ...(resCount > 0 ? [`${resCount} 个资源`] : []),
        ...(promptCount > 0 ? [`${promptCount} 个提示词`] : [])
      ].join(" · ");
      setMcpFeedback({
        ok: res.ok,
        text: res.ok
          ? `「${srv.name}」已连通（${capParts} · ${res.latencyMs}ms）。`
          : `「${srv.name}」测试失败：${res.error ?? "连接错误"}`
      });
      if (
        res.ok &&
        (resCount > 0 || promptCount > 0 || Boolean(res.resourcesError) || Boolean(res.promptsError))
      ) {
        setExpandedCapsById((prev) => ({ ...prev, [srv.id]: true }));
      }
    } catch (err) {
      setMcpFeedback({
        ok: false,
        text: `测试「${srv.name}」失败：${err instanceof Error ? err.message : String(err)}`
      });
    } finally {
      setTestingById((prev) => ({ ...prev, [srv.id]: false }));
    }
  };

  const handleToggleServerCapabilities = (srv: McpServerConfig) => {
    const nextOpen = !expandedCapsById[srv.id];
    setExpandedCapsById((prev) => ({ ...prev, [srv.id]: nextOpen }));
    if (nextOpen && srv.enabled && !mcpCapabilitiesByServer[srv.id]) {
      void loadMcpCapabilities(srv.id).catch(() => {});
    }
  };

  const handleToggleMcpServer = async (srv: McpServerConfig, enabled: boolean) => {
    setMcpFeedback(null);
    try {
      await toggleMcpServer(srv.id, enabled);
    } catch (err) {
      setMcpFeedback({
        ok: false,
        text: `切换「${srv.name}」状态失败：${err instanceof Error ? err.message : String(err)}`
      });
    }
  };

  const handleDeleteMcpServer = async (srv: McpServerConfig) => {
    setMcpFeedback(null);
    try {
      if (editingMcpId === srv.id) resetMcpForm();
      setConfirmDeleteMcpId(null);
      setPendingOAuthSecretById((prev) => {
        if (!prev[srv.id]) return prev;
        const next = { ...prev };
        delete next[srv.id];
        return next;
      });
      await deleteMcpServer(srv.id);
      setMcpFeedback({
        ok: true,
        text:
          srv.scope === "project"
            ? `已清除连接器「${srv.name}」的本机覆盖，已恢复项目默认配置。`
            : `已移除连接器「${srv.name}」。`
      });
    } catch (err) {
      setMcpFeedback({
        ok: false,
        text: `移除「${srv.name}」失败：${err instanceof Error ? err.message : String(err)}`
      });
    }
  };

  const handleStartMcpOAuth = async (srv: McpServerConfig) => {
    const authorizationUrl = srv.oauth?.authorizationUrl?.trim();
    const tokenUrl = srv.oauth?.tokenUrl?.trim();
    const clientId = srv.oauth?.clientId?.trim();
    if (!srv.oauth?.enabled || !srv.url || !authorizationUrl || !tokenUrl || !clientId) {
      setMcpFeedback({
        ok: false,
        text: `请先在编辑面板补全「${srv.name}」的 OAuth 2.0 授权端点、令牌端点和 Client ID。`
      });
      return;
    }
    setOauthBusyById((prev) => ({ ...prev, [srv.id]: true }));
    setMcpFeedback(null);
    const useDesktopLoopback = Boolean(
      platformBridge?.isDesktop &&
        platformBridge.startSsoLoopback &&
        platformBridge.awaitSsoLoopback &&
        platformBridge.openExternalUrl
    );
    try {
      const redirectUri = `${controlCenterUrl.replace(/\/+$/, "")}/api/mcp-oauth/callback`;
      const secret =
        (editingMcpId === srv.id ? mcpOAuthClientSecret.trim() : "") ||
        pendingOAuthSecretById[srv.id]?.trim() ||
        undefined;
      if (useDesktopLoopback && platformBridge) {
        const loopback = await platformBridge.startSsoLoopback!();
        let res: Awaited<ReturnType<typeof startMcpOAuthFlow>>;
        try {
          res = await startMcpOAuthFlow({
            mcpServerId: srv.id,
            serverName: srv.name,
            serverUrl: srv.url,
            authorizationUrl,
            tokenUrl,
            clientId,
            clientSecret: secret,
            scopes: srv.oauth.scopes ?? [],
            redirectUri,
            clientType: "desktop",
            loopbackUri: loopback.redirectUri
          });
        } catch (err) {
          await platformBridge.cancelSsoLoopback?.().catch(() => {});
          throw err;
        }
        if (secret) {
          setMcpOAuthClientSecret("");
          setPendingOAuthSecretById((prev) => {
            if (!prev[srv.id]) return prev;
            const next = { ...prev };
            delete next[srv.id];
            return next;
          });
        }
        setPendingOAuthStateById((prev) => ({ ...prev, [srv.id]: res.state }));
        await platformBridge.openExternalUrl!(res.authorizeUrl);
        setMcpFeedback({
          ok: true,
          text: `已为「${srv.name}」打开外部浏览器完成授权。`
        });
        void (async () => {
          try {
            const cb = await platformBridge.awaitSsoLoopback!(res.state, 300_000);
            if (cb.error) {
              setMcpFeedback({
                ok: false,
                text: `完成「${srv.name}」OAuth 回调失败：${cb.errorDescription || cb.error}`
              });
              return;
            }
            if (cb.code && cb.state === res.state) {
              await completeMcpOAuthCallback({ state: cb.state, code: cb.code });
              setPendingOAuthStateById((prev) => {
                const next = { ...prev };
                delete next[srv.id];
                return next;
              });
              showToast(`「${srv.name}」已完成 OAuth 2.0 授权绑定`);
              setMcpFeedback({ ok: true, text: `「${srv.name}」已完成 OAuth 2.0 授权绑定。` });
            }
          } catch {
            // 忽略超时或用户取消回环监听
          } finally {
            await platformBridge.cancelSsoLoopback?.().catch(() => {});
          }
        })();
        return;
      }

      const openerOrigin =
        typeof window !== "undefined" && /^https?:\/\//i.test(window.location.origin)
          ? window.location.origin
          : undefined;
      const res = await startMcpOAuthFlow({
        mcpServerId: srv.id,
        serverName: srv.name,
        serverUrl: srv.url,
        authorizationUrl,
        tokenUrl,
        clientId,
        clientSecret: secret,
        scopes: srv.oauth.scopes ?? [],
        redirectUri,
        clientType: "web",
        ...(openerOrigin ? { openerOrigin } : {})
      });
      if (secret) {
        setMcpOAuthClientSecret("");
        setPendingOAuthSecretById((prev) => {
          if (!prev[srv.id]) return prev;
          const next = { ...prev };
          delete next[srv.id];
          return next;
        });
      }
      setPendingOAuthStateById((prev) => ({ ...prev, [srv.id]: res.state }));
      let popupBlocked = false;
      if (typeof window !== "undefined" && typeof window.open === "function") {
        try {
          const width = 640;
          const height = 760;
          const left = Math.max(0, Math.round(window.screenX + (window.outerWidth - width) / 2));
          const top = Math.max(0, Math.round(window.screenY + (window.outerHeight - height) / 2));
          const popup = window.open(
            res.authorizeUrl,
            "tracking-harness-mcp-oauth",
            `popup=yes,width=${width},height=${height},left=${left},top=${top}`
          );
          if (!popup) {
            popupBlocked = true;
          }
        } catch {
          popupBlocked = true;
        }
      }
      setMcpFeedback(
        popupBlocked
          ? {
              ok: false,
              text: "授权窗口被浏览器拦截，请允许弹窗后重试。"
            }
          : {
              ok: true,
              text: `已为「${srv.name}」打开授权窗口，完成后将自动返回连接。`
            }
      );
    } catch (err) {
      setMcpFeedback({
        ok: false,
        text: `发起「${srv.name}」OAuth 授权失败：${err instanceof Error ? err.message : String(err)}`
      });
    } finally {
      setOauthBusyById((prev) => ({ ...prev, [srv.id]: false }));
    }
  };

  const handleCompleteManualOAuth = async (srv: McpServerConfig) => {
    const state = pendingOAuthStateById[srv.id]?.trim();
    const code = manualOAuthCodeById[srv.id]?.trim();
    if (!state || !code) return;
    setOauthBusyById((prev) => ({ ...prev, [srv.id]: true }));
    setMcpFeedback(null);
    try {
      await completeMcpOAuthCallback({ state, code });
      setPendingOAuthStateById((prev) => {
        const next = { ...prev };
        delete next[srv.id];
        return next;
      });
      setManualOAuthCodeById((prev) => {
        const next = { ...prev };
        delete next[srv.id];
        return next;
      });
      showToast(`「${srv.name}」已完成 OAuth 2.0 授权绑定`);
      setMcpFeedback({ ok: true, text: `「${srv.name}」已完成 OAuth 2.0 授权绑定。` });
    } catch (err) {
      setMcpFeedback({
        ok: false,
        text: `完成「${srv.name}」OAuth 回调失败：${err instanceof Error ? err.message : String(err)}`
      });
    } finally {
      setOauthBusyById((prev) => ({ ...prev, [srv.id]: false }));
    }
  };

  const handleRefreshMcpOAuth = async (srv: McpServerConfig) => {
    setOauthBusyById((prev) => ({ ...prev, [srv.id]: true }));
    setMcpFeedback(null);
    try {
      await refreshMcpOAuthConnection(srv.id);
      setMcpFeedback({ ok: true, text: `「${srv.name}」的 OAuth 令牌已刷新。` });
    } catch (err) {
      setMcpFeedback({
        ok: false,
        text: `刷新「${srv.name}」OAuth 令牌失败：${err instanceof Error ? err.message : String(err)}`
      });
    } finally {
      setOauthBusyById((prev) => ({ ...prev, [srv.id]: false }));
    }
  };

  const handleRevokeMcpOAuth = async (srv: McpServerConfig) => {
    setOauthBusyById((prev) => ({ ...prev, [srv.id]: true }));
    setMcpFeedback(null);
    try {
      await revokeMcpOAuthConnection(srv.id);
      setPendingOAuthStateById((prev) => {
        const next = { ...prev };
        delete next[srv.id];
        return next;
      });
      setMcpFeedback({ ok: true, text: `已撤销「${srv.name}」的 OAuth 授权。` });
    } catch (err) {
      setMcpFeedback({
        ok: false,
        text: `撤销「${srv.name}」OAuth 授权失败：${err instanceof Error ? err.message : String(err)}`
      });
    } finally {
      setOauthBusyById((prev) => ({ ...prev, [srv.id]: false }));
    }
  };

  const kvRows = mcpTransport === "stdio" ? mcpEnvRows : mcpHeaderRows;
  const setKvRows = mcpTransport === "stdio" ? setMcpEnvRows : setMcpHeaderRows;
  const isEnvMode = mcpTransport === "stdio";

  const handleKvValueChange = (idx: number, nextRaw: string) => {
    setKvRows((prev) =>
      prev.map((row, i) => {
        if (i !== idx) return row;
        if (row.maskedFromServer && nextRaw !== row.value) {
          // 当用户编辑服务器回显的掩码值时，自动清掉掩码占位，防止旧掩码片段混入新凭据 (@author ding.shichen)
          const cleaned = isMaskedMcpValue(nextRaw)
            ? nextRaw.length > row.value.length
              ? nextRaw.slice(row.value.length)
              : ""
            : nextRaw;
          return {
            ...row,
            value: cleaned,
            maskedFromServer: false
          };
        }
        return {
          ...row,
          value: nextRaw,
          maskedFromServer: false
        };
      })
    );
  };

  return (
    <section
      ref={mcpSectionRef}
      tabIndex={-1}
      data-testid="settings-mcp-section"
      data-setting-anchor="mcp-connectors"
      className={`${
        embedded
          ? "space-y-3 outline-none"
          : "space-y-3 pt-4 outline-none border-t border-subtle"
      } ${highlightedAnchor === "mcp-connectors" ? "rounded-xl p-2 -mx-2 ring-2 ring-accent/50 transition" : ""}`}
    >
      {resolvedCloudItems.length > 0 && (
        <div
          data-testid="local-cloud-connections-section"
          data-setting-anchor="cloud-connections"
          className={`space-y-2 pb-3 border-b border-subtle ${
            highlightedAnchor === "cloud-connections"
              ? "rounded-xl p-2 -mx-2 ring-2 ring-accent/50 transition"
              : ""
          }`}
        >
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-xs font-semibold text-fg">一键连接</h3>
          </div>
          <CloudOneClickConnectionsView connections={resolvedCloudItems} />
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          {!embedded ? (
            <h3 className="flex items-center gap-1.5 text-sm font-semibold">
              <Plug className="h-3.5 w-3.5 text-accent" />
              <span>MCP 连接器</span>
            </h3>
          ) : (
            <h3 className="text-xs font-semibold text-fg">已配置连接器</h3>
          )}
          <p className="mt-0.5 text-[11px] text-fg-secondary" />
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            aria-label="浏览 MCP 模板"
            aria-expanded={templatesOpen}
            onClick={() => setTemplatesOpen((v) => !v)}
            className={`flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-[11px] font-medium hover:bg-hover border border-subtle ${templatesOpen ? "bg-accent-soft" : "bg-elevated"} ${templatesOpen ? "text-accent" : "text-fg"}`}
          >
            <BookOpen className="h-3.5 w-3.5" />
            <span>模板库</span>
          </button>
          {!mcpFormOpen && (
            <button
              ref={addMcpButtonRef}
              type="button"
              onClick={openAddMcpForm}
              className="flex shrink-0 items-center gap-1 rounded-lg px-3 py-1.5 font-medium text-on-solid bg-accent"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>添加连接器</span>
            </button>
          )}
        </div>
      </div>

      {workspaceMcpIssues.length > 0 && (
        <div
          role="alert"
          data-testid="workspace-mcp-issues-banner"
          className="space-y-1 rounded-xl px-3 py-2 text-[11px] bg-status-warn-bg border border-strong text-status-warn-fg"
        >
          <div className="font-medium">项目配置 .tracking-harness/mcp.json 存在异常</div>
          <ul className="space-y-0.5 pl-4 list-disc">
            {workspaceMcpIssues.map((issue, idx) => (
              <li key={`${issue.code}-${issue.serverId ?? idx}`} data-testid="workspace-mcp-issue-item">
                {issue.message}
              </li>
            ))}
          </ul>
        </div>
      )}

      {templatesOpen && (
        <div
          data-testid="mcp-templates-panel"
          className="space-y-3 rounded-xl p-3 bg-sidebar border border-strong"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-xs font-semibold">
              <Sparkles className="h-3.5 w-3.5 text-accent" />
              <span>连接器目录与快捷模板</span>
            </div>
            <button
              type="button"
              aria-label="关闭 MCP 模板"
              onClick={() => setTemplatesOpen(false)}
              className="rounded p-1 hover:bg-hover text-fg-muted"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>

          {orgMcpCatalog.length > 0 && (
            <div className="space-y-1.5">
              <div className="text-[11px] font-semibold text-fg-secondary">
                组织推荐（{orgMcpCatalog.length}）
              </div>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {orgMcpCatalog.map((item) => (
                  <div
                    key={item.id}
                    data-testid={`org-mcp-template-${item.id}`}
                    className="flex flex-col justify-between gap-2 rounded-xl p-2.5 bg-elevated border border-subtle"
                  >
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-semibold">{item.name}</span>
                        <span
                          className="rounded px-1.5 py-0.5 text-[10px] font-medium bg-accent-soft text-accent"
                        >
                          组织
                        </span>
                        <span
                          className="font-code rounded px-1.5 py-0.5 text-[10px] bg-sidebar text-fg-secondary"
                        >
                          {MCP_TRANSPORT_META[item.transport].shortLabel}
                        </span>
                      </div>
                      {item.description && (
                        <div className="text-[11px] text-fg-secondary">
                          {item.description}
                        </div>
                      )}
                    </div>
                    <button
                      type="button"
                      aria-label={`使用组织模板 ${item.name}`}
                      onClick={() => applyOrgCatalogTemplate(item)}
                      className="self-start rounded-lg px-2.5 py-1 text-[11px] font-medium text-on-solid bg-accent"
                    >
                      使用模板
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="space-y-1.5">
            <div className="text-[11px] font-semibold text-fg-secondary">
              内置模板（{BUILTIN_MCP_TEMPLATES.length}）
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {BUILTIN_MCP_TEMPLATES.map((tpl) => (
                <div
                  key={tpl.id}
                  data-testid={`builtin-mcp-template-${tpl.id}`}
                  className="flex flex-col justify-between gap-2 rounded-xl p-2.5 bg-elevated border border-subtle"
                >
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-semibold">{tpl.name}</span>
                      <span
                        className="font-code rounded px-1.5 py-0.5 text-[10px] bg-sidebar text-fg-secondary"
                      >
                        {MCP_TRANSPORT_META[tpl.transport].shortLabel}
                      </span>
                      <span
                        className="rounded px-1.5 py-0.5 text-[10px] bg-sidebar text-fg-muted"
                      >
                        {formatMcpCategoryLabel(tpl.category)}
                      </span>
                    </div>
                    <div className="text-[11px] text-fg-secondary">
                      {tpl.description}
                    </div>
                  </div>
                  <button
                    type="button"
                    aria-label={`使用模板 ${tpl.name}`}
                    onClick={() => applyBuiltinTemplate(tpl)}
                    className="self-start rounded-lg px-2.5 py-1 text-[11px] font-medium hover:bg-hover bg-sidebar text-accent border border-subtle"
                  >
                    使用模板
                  </button>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {mcpFormOpen && (
        <div
          className="space-y-2.5 rounded-xl p-3.5 bg-sidebar border border-strong"
        >
          <div className="flex items-center justify-between">
            <div className="font-semibold">
              {editingMcpId
                ? editingServer?.scope === "project"
                  ? "编辑项目连接器（本机覆盖）"
                  : "编辑 MCP 连接器"
                : "添加 MCP 连接器"}
            </div>
            <button
              type="button"
              onClick={resetMcpForm}
              className="rounded px-2 py-0.5 text-[11px] hover:bg-hover text-fg-secondary"
            >
              取消
            </button>
          </div>

          <div className="grid grid-cols-2 gap-2">
            <div>
              <label
                className="mb-1 block text-[11px] text-fg-secondary"
              >
                连接器名称
              </label>
              <input
                ref={mcpNameInputRef}
                type="text"
                aria-label="MCP 连接器名称"
                placeholder="例如 Context7 或 Filesystem"
                value={mcpName}
                onChange={(e) => {
                  setMcpName(e.target.value);
                  if (mcpFormError) setMcpFormError(null);
                }}
                className="w-full rounded-lg px-2.5 py-1.5 outline-none bg-elevated text-fg border border-subtle"
              />
            </div>

            <div>
              <label
                className="mb-1 block text-[11px] text-fg-secondary"
              >
                传输方式
              </label>
              <Select
                aria-label="MCP 传输方式"
                surface="elevated"
                controlSize="sm"
                fullWidth
                value={mcpTransport}
                onValueChange={(val) => {
                  setMcpTransport(val as McpTransport);
                  if (mcpFormError) setMcpFormError(null);
                }}
                options={(Object.keys(MCP_TRANSPORT_META) as McpTransport[]).map((key) => ({
                  value: key,
                  label: MCP_TRANSPORT_META[key].label
                }))}
              />
            </div>
          </div>

          <div>
            <label
              className="mb-1 block text-[11px] text-fg-secondary"
            >
              描述（可选）
            </label>
            <input
              type="text"
              aria-label="MCP 描述"
              placeholder="可选说明该连接器提供的工具用途"
              value={mcpDescription}
              onChange={(e) => setMcpDescription(e.target.value)}
              className="w-full rounded-lg px-2.5 py-1.5 outline-none bg-elevated text-fg border border-subtle"
            />
          </div>

          {mcpTransport === "stdio" ? (
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label
                  className="mb-1 block text-[11px] text-fg-secondary"
                >
                  启动命令
                </label>
                <input
                  type="text"
                  aria-label="MCP 启动命令"
                  placeholder="例如 npx、uvx、node"
                  value={mcpCommand}
                  onChange={(e) => {
                    setMcpCommand(e.target.value);
                    if (mcpFormError) setMcpFormError(null);
                  }}
                  className="font-code w-full rounded-lg px-2.5 py-1.5 outline-none bg-elevated text-fg border border-subtle"
                />
              </div>

              <div>
                <label
                  className="mb-1 block text-[11px] text-fg-secondary"
                >
                  启动参数（可选）
                </label>
                <input
                  type="text"
                  aria-label="MCP 启动参数"
                  placeholder="例如 -y @upstash/context7-mcp"
                  value={mcpArgsInput}
                  onChange={(e) => setMcpArgsInput(e.target.value)}
                  className="font-code w-full rounded-lg px-2.5 py-1.5 outline-none bg-elevated text-fg border border-subtle"
                />
              </div>
            </div>
          ) : (
            <div>
              <label
                className="mb-1 block text-[11px] text-fg-secondary"
              >
                服务器 URL
              </label>
              <input
                type="url"
                aria-label="MCP 服务器 URL"
                placeholder={MCP_TRANSPORT_META[mcpTransport].urlPlaceholder}
                value={mcpUrl}
                onChange={(e) => {
                  setMcpUrl(e.target.value);
                  if (mcpFormError) setMcpFormError(null);
                }}
                className="font-code w-full rounded-lg px-2.5 py-1.5 outline-none bg-elevated text-fg border border-subtle"
              />
            </div>
          )}

          {/* 环境变量 (stdio) 或请求头 (HTTP/SSE) 键值对编辑区 */}
          <div
            data-testid={isEnvMode ? "mcp-env-editor" : "mcp-headers-editor"}
            className="space-y-2 rounded-xl p-2.5 bg-elevated border border-subtle"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="text-[11px] font-medium text-fg-secondary">
                {isEnvMode ? "环境变量" : "HTTP 请求头"}
              </div>
              <button
                type="button"
                aria-label={isEnvMode ? "添加 MCP 环境变量" : "添加 MCP 请求头"}
                onClick={() =>
                  setKvRows((prev) => [
                    ...prev,
                    {
                      key: "",
                      value: "",
                      secret: false,
                      secretPinned: false,
                      showPlain: false,
                      maskedFromServer: false
                    }
                  ])
                }
                className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium hover:bg-hover bg-sidebar text-fg border border-subtle"
              >
                <Plus className="h-3 w-3" />
                <span>{isEnvMode ? "添加变量" : "添加请求头"}</span>
              </button>
            </div>

            {kvRows.length === 0 ? (
              <div className="text-[11px] text-fg-muted">
                {isEnvMode ? "暂未配置环境变量" : "暂未配置 HTTP 请求头"}
              </div>
            ) : (
              <div className="space-y-1.5">
                {kvRows.map((row, idx) => (
                  <div key={idx} className="flex flex-wrap items-center gap-1.5">
                    <input
                      type="text"
                      aria-label={isEnvMode ? `环境变量名 ${idx + 1}` : `请求头名 ${idx + 1}`}
                      placeholder={isEnvMode ? "GITHUB_TOKEN" : "Authorization"}
                      value={row.key}
                      onChange={(e) => {
                        const nextKey = e.target.value;
                        setKvRows((prev) =>
                          prev.map((r, i) =>
                            i === idx
                              ? {
                                  ...r,
                                  key: nextKey,
                                  secret: r.secretPinned ? r.secret : isSensitiveMcpKey(nextKey)
                                }
                              : r
                          )
                        );
                      }}
                      className="font-code min-w-[130px] flex-1 rounded-lg px-2 py-1 text-[11px] outline-none bg-sidebar text-fg border border-subtle"
                    />
                    <div className="flex min-w-[160px] flex-[1.4] items-center gap-1">
                      <input
                        type={row.secret && !row.showPlain && !row.maskedFromServer ? "password" : "text"}
                        aria-label={isEnvMode ? `环境变量值 ${idx + 1}` : `请求头值 ${idx + 1}`}
                        placeholder={
                          row.placeholder ??
                          (row.secret ? "敏感值" : isEnvMode ? "变量值" : "请求头值")
                        }
                        value={row.value}
                        onChange={(e) => handleKvValueChange(idx, e.target.value)}
                        title={
                          row.maskedFromServer
                            ? "已保存的敏感值已脱敏，输入新值即可替换。"
                            : undefined
                        }
                        className="font-code min-w-0 flex-1 rounded-lg px-2 py-1 text-[11px] outline-none bg-sidebar text-fg border border-subtle"
                      />
                      {row.secret && !row.maskedFromServer && (
                        <button
                          type="button"
                          title={row.showPlain ? "隐藏敏感值" : "显示敏感值"}
                          aria-label={
                            isEnvMode
                              ? `${row.showPlain ? "隐藏" : "显示"}环境变量值 ${idx + 1}`
                              : `${row.showPlain ? "隐藏" : "显示"}请求头值 ${idx + 1}`
                          }
                          onClick={() =>
                            setKvRows((prev) =>
                              prev.map((r, i) =>
                                i === idx ? { ...r, showPlain: !r.showPlain } : r
                              )
                            )
                          }
                          className="rounded-lg p-1 hover:bg-hover text-fg-muted"
                        >
                          {row.showPlain ? (
                            <EyeOff className="h-3.5 w-3.5" />
                          ) : (
                            <Eye className="h-3.5 w-3.5" />
                          )}
                        </button>
                      )}
                    </div>
                    <button
                      type="button"
                      title={row.secret ? "已标记为敏感值（读取时脱敏）" : "普通明文值"}
                      aria-label={
                        isEnvMode
                          ? `切换环境变量敏感标记 ${idx + 1}`
                          : `切换请求头敏感标记 ${idx + 1}`
                      }
                      onClick={() =>
                        setKvRows((prev) =>
                          prev.map((r, i) =>
                            i === idx ? { ...r, secret: !r.secret, secretPinned: true } : r
                          )
                        )
                      }
                      className={`rounded-lg p-1 border border-subtle ${row.secret ? "bg-accent-soft" : "bg-sidebar"} ${row.secret ? "text-accent" : "text-fg-muted"}`}
                    >
                      <Lock className="h-3 w-3" />
                    </button>
                    <button
                      type="button"
                      title="移除条目"
                      aria-label={isEnvMode ? `移除环境变量行 ${idx + 1}` : `移除请求头行 ${idx + 1}`}
                      onClick={() =>
                        setKvRows((prev) => prev.filter((_, i) => i !== idx))
                      }
                      className="rounded-lg p-1 hover:bg-hover text-fg-muted"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          {mcpTransport !== "stdio" && (
            <div
              data-testid="mcp-oauth-config-section"
              className="space-y-2 rounded-lg p-2.5 bg-elevated border border-subtle"
            >
              <label className="flex cursor-pointer items-center gap-2 text-[11px] font-medium">
                <Switch
                  data-testid="mcp-oauth-enabled-toggle"
                  aria-label="启用 OAuth 2.0 认证"
                  checked={mcpOAuthEnabled}
                  onCheckedChange={setMcpOAuthEnabled}
                />
                <KeyRound className="h-3.5 w-3.5" />
                <span>启用远程 MCP OAuth 2.0（PKCE）托管认证</span>
              </label>

              {mcpOAuthEnabled && (
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <label className="block">
                    <span className="mb-1 block text-[11px] text-fg-secondary">
                      Authorization URL *
                    </span>
                    <input
                      type="url"
                      data-testid="mcp-oauth-auth-url"
                      aria-label="OAuth Authorization URL"
                      value={mcpOAuthAuthUrl}
                      onChange={(e) => setMcpOAuthAuthUrl(e.target.value)}
                      placeholder="https://auth.example.com/oauth/authorize"
                      className="font-code w-full rounded-lg px-2 py-1 text-[11px] outline-none bg-canvas border border-strong"
                    />
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-[11px] text-fg-secondary">
                      Token URL *
                    </span>
                    <input
                      type="url"
                      data-testid="mcp-oauth-token-url"
                      aria-label="OAuth Token URL"
                      value={mcpOAuthTokenUrl}
                      onChange={(e) => setMcpOAuthTokenUrl(e.target.value)}
                      placeholder="https://auth.example.com/oauth/token"
                      className="font-code w-full rounded-lg px-2 py-1 text-[11px] outline-none bg-canvas border border-strong"
                    />
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-[11px] text-fg-secondary">
                      Client ID *
                    </span>
                    <input
                      type="text"
                      data-testid="mcp-oauth-client-id"
                      aria-label="OAuth Client ID"
                      value={mcpOAuthClientId}
                      onChange={(e) => setMcpOAuthClientId(e.target.value)}
                      placeholder="client_xxx"
                      className="font-code w-full rounded-lg px-2 py-1 text-[11px] outline-none bg-canvas border border-strong"
                    />
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-[11px] text-fg-secondary">
                      Client Secret（可选，仅加密托管于中控）
                    </span>
                    <input
                      type="password"
                      data-testid="mcp-oauth-client-secret"
                      aria-label="OAuth Client Secret"
                      value={mcpOAuthClientSecret}
                      onChange={(e) => setMcpOAuthClientSecret(e.target.value)}
                      placeholder="留空则使用纯 PKCE"
                      className="font-code w-full rounded-lg px-2 py-1 text-[11px] outline-none bg-canvas border border-strong"
                    />
                  </label>
                  <label className="block sm:col-span-2">
                    <span className="mb-1 block text-[11px] text-fg-secondary">
                      Scopes（空格或逗号分隔）
                    </span>
                    <input
                      type="text"
                      data-testid="mcp-oauth-scopes"
                      aria-label="OAuth Scopes"
                      value={mcpOAuthScopesInput}
                      onChange={(e) => setMcpOAuthScopesInput(e.target.value)}
                      placeholder="read write offline_access"
                      className="font-code w-full rounded-lg px-2 py-1 text-[11px] outline-none bg-canvas border border-strong"
                    />
                  </label>
                </div>
              )}
            </div>
          )}

          <label className="flex cursor-pointer items-center gap-2 text-[11px]">
            <Switch
              aria-label="启用 MCP 连接器"
              checked={mcpEnabled}
              onCheckedChange={setMcpEnabled}
            />
            <span>启用此连接器</span>
          </label>

          {mcpFormTestResult && (
            <div
              role="status"
              data-testid="mcp-test-result"
              className={`space-y-1.5 rounded-lg px-2.5 py-2 text-[11px] ${
                mcpFormTestResult.ok ? "bg-accent-soft text-fg" : "bg-danger/10 text-diff-del-fg"
              }`}
            >
              <div className="flex items-center gap-1.5 font-medium">
                {mcpFormTestResult.ok ? (
                  <>
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-accent" />
                    <span>
                      已连通 · {mcpFormTestResult.toolCount} 个工具
                      {(mcpFormTestResult.resourceCount ?? 0) > 0
                        ? ` · ${mcpFormTestResult.resourceCount} 个资源`
                        : ""}
                      {(mcpFormTestResult.promptCount ?? 0) > 0
                        ? ` · ${mcpFormTestResult.promptCount} 个提示词`
                        : ""}
                      {" · "}
                      {mcpFormTestResult.latencyMs}ms
                    </span>
                  </>
                ) : (
                  <span>
                    连接测试失败（{mcpFormTestResult.latencyMs}ms）：{" "}
                    {mcpFormTestResult.error ?? "未知错误"}
                  </span>
                )}
              </div>
              {mcpFormTestResult.ok && mcpFormTestResult.tools.length > 0 && (
                <div className="flex flex-wrap gap-1">
                  {mcpFormTestResult.tools.slice(0, 8).map((tool) => (
                    <span
                      key={tool.name}
                      className="font-code rounded px-1.5 py-0.5 text-[10px] bg-elevated text-fg-secondary"
                    >
                      {tool.name}
                    </span>
                  ))}
                  {mcpFormTestResult.tools.length > 8 && (
                    <span className="text-[10px] text-fg-muted">
                      另有 {mcpFormTestResult.tools.length - 8} 个
                    </span>
                  )}
                </div>
              )}
              {mcpFormTestResult.ok && (mcpFormTestResult.resources?.length ?? 0) > 0 && (
                <div className="flex flex-wrap items-center gap-1 pt-0.5">
                  <span className="text-[10px] text-fg-secondary">资源：</span>
                  {mcpFormTestResult.resources!.slice(0, 6).map((res) => (
                    <span
                      key={res.uri}
                      title={res.uri}
                      className="font-code rounded px-1.5 py-0.5 text-[10px] bg-elevated text-fg-secondary"
                    >
                      {res.title || res.name}
                    </span>
                  ))}
                  {mcpFormTestResult.resources!.length > 6 && (
                    <span className="text-[10px] text-fg-muted">
                      另有 {mcpFormTestResult.resources!.length - 6} 个
                    </span>
                  )}
                </div>
              )}
              {mcpFormTestResult.ok && (mcpFormTestResult.prompts?.length ?? 0) > 0 && (
                <div className="flex flex-wrap items-center gap-1 pt-0.5">
                  <span className="text-[10px] text-fg-secondary">提示词：</span>
                  {mcpFormTestResult.prompts!.slice(0, 6).map((prompt) => (
                    <span
                      key={prompt.name}
                      title={prompt.description || prompt.name}
                      className="font-code rounded px-1.5 py-0.5 text-[10px] bg-elevated text-fg-secondary"
                    >
                      {prompt.title || prompt.name}
                    </span>
                  ))}
                  {mcpFormTestResult.prompts!.length > 6 && (
                    <span className="text-[10px] text-fg-muted">
                      另有 {mcpFormTestResult.prompts!.length - 6} 个
                    </span>
                  )}
                </div>
              )}
              {mcpFormTestResult.ok && mcpFormTestResult.resourcesError && (
                <div className="text-[10.5px] text-diff-del-fg">
                  资源加载失败：{mcpFormTestResult.resourcesError}
                </div>
              )}
              {mcpFormTestResult.ok && mcpFormTestResult.promptsError && (
                <div className="text-[10.5px] text-diff-del-fg">
                  提示词加载失败：{mcpFormTestResult.promptsError}
                </div>
              )}
            </div>
          )}

          {mcpFormError && (
            <div
              role="alert"
              data-testid="mcp-form-error"
              className="rounded-lg bg-danger/10 px-2.5 py-1.5 text-[11px] text-diff-del-fg"
            >
              {mcpFormError}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <button
              type="button"
              data-testid="mcp-test-connection-btn"
              aria-label="测试 MCP 连接"
              disabled={mcpTestingForm || mcpFormBusy}
              onClick={() => void handleTestDraftConnection()}
              className="flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-medium hover:bg-hover disabled:opacity-50 bg-elevated text-fg border border-subtle"
            >
              {mcpTestingForm ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Wrench className="h-3.5 w-3.5 text-accent" />
              )}
              <span>{mcpTestingForm ? "正在测试..." : "测试连接"}</span>
            </button>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={resetMcpForm}
                className="rounded-lg px-3 py-1.5 font-medium hover:bg-hover bg-elevated border border-subtle"
              >
                取消
              </button>
              <button
                type="button"
                disabled={mcpFormBusy}
                onClick={() => void handleSaveMcpServer()}
                className="flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-medium text-on-solid disabled:opacity-50 bg-accent"
              >
                {mcpFormBusy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                <span>{editingMcpId ? "更新连接器" : "保存连接器"}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {mcpFeedback && (
        <div
          role="status"
          className={`flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-[11px] ${
            mcpFeedback.ok ? "bg-accent-soft text-fg" : "bg-danger/10 text-diff-del-fg"
          }`}
        >
          <span className="min-w-0 flex-1 break-words">{mcpFeedback.text}</span>
          <button
            type="button"
            aria-label="关闭提示"
            onClick={() => setMcpFeedback(null)}
            className="shrink-0 rounded p-0.5 text-fg-muted hover:bg-hover hover:text-fg"
          >
            <X className="h-3 w-3" aria-hidden="true" />
          </button>
        </div>
      )}

      {mcpServers.length === 0 && !mcpFormOpen && (
        <div
          data-testid="mcp-empty-state"
          className="flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-subtle px-4 py-6 text-center text-xs text-fg-muted"
        >
          <span>尚未配置 MCP 连接器</span>
          <Button
            type="button"
            variant="secondary"
            size="xs"
            onClick={openAddMcpForm}
          >
            <Plus className="h-3 w-3" aria-hidden="true" />
            <span>添加连接器</span>
          </Button>
        </div>
      )}

      {mcpServers.length > 0 && (
        <div className="space-y-2">
          {mcpServers.map((srv) => {
            const detailLine =
              srv.transport === "stdio"
                ? [srv.command, formatMcpArgs(srv.args)].filter(Boolean).join(" ")
                : redactUrlForDisplay(srv.url ?? "");
            const envCount = Object.keys(srv.env ?? {}).length;
            const headerCount = Object.keys(srv.headers ?? {}).length;
            const isTesting = Boolean(testingById[srv.id]);
            const cachedCaps = mcpCapabilitiesByServer[srv.id];
            const resourceCount = cachedCaps ? cachedCaps.resources.length : (srv.resourceCount ?? 0);
            const promptCount = cachedCaps ? cachedCaps.prompts.length : (srv.promptCount ?? 0);
            const isCapsExpanded = Boolean(expandedCapsById[srv.id]);
            const isCloudOneClick = srv.templateId === CLOUD_ONE_CLICK_GITHUB_TEMPLATE_ID;
            const metaParts: string[] = [MCP_TRANSPORT_META[srv.transport].shortLabel];
            if (srv.toolCount > 0 || srv.lastTestStatus === "ok") {
              metaParts.push(`${srv.toolCount} 个工具`);
            }
            if (resourceCount > 0) metaParts.push(`${resourceCount} 个资源`);
            if (promptCount > 0) metaParts.push(`${promptCount} 个提示词`);
            if (envCount > 0) metaParts.push(`${envCount} 个环境变量`);
            if (headerCount > 0) metaParts.push(`${headerCount} 个请求头`);
            const oauthConn =
              srv.transport !== "stdio" && srv.oauth?.enabled
                ? mcpOAuthConnections.find((c) => c.mcpServerId === srv.id)
                : undefined;
            const hasPendingSecret = Boolean(pendingOAuthSecretById[srv.id]);
            const isConfirmingDelete = confirmDeleteMcpId === srv.id;

            return (
              <div
                key={srv.id}
                data-testid={`mcp-item-${srv.id}`}
                className={`space-y-2 rounded-xl px-3 py-2.5 bg-sidebar border border-subtle ${
                  srv.enabled ? "" : "opacity-75"
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                    <Switch
                      aria-label={`启用连接器 ${srv.name}`}
                      checked={srv.enabled}
                      onCheckedChange={(checked) => void handleToggleMcpServer(srv, checked)}
                    />
                    <span className="truncate font-semibold">{srv.name}</span>
                    {isCloudOneClick && (
                      <span
                        data-testid={`mcp-one-click-badge-${srv.id}`}
                        className="rounded px-1.5 py-0.5 text-[10px] font-medium bg-accent-soft text-accent"
                      >
                        一键连接
                      </span>
                    )}
                    {srv.scope === "project" && (
                      <span
                        data-testid={`mcp-scope-project-${srv.id}`}
                        className="rounded px-1.5 py-0.5 text-[10px] font-medium border border-strong bg-elevated text-fg"
                      >
                        {srv.hasLocalOverride ? "项目 · 本机覆盖" : "项目"}
                      </span>
                    )}
                    {srv.lastTestStatus === "error" && (
                      <span
                        data-testid={`mcp-status-error-${srv.id}`}
                        className="rounded px-1.5 py-0.5 text-[10px] font-medium bg-status-danger-bg text-status-danger-fg"
                      >
                        连接失败
                      </span>
                    )}
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 pl-11 text-[11px] text-fg-muted">
                    <span className="font-code" data-testid={`mcp-tool-count-${srv.id}`}>
                      {metaParts.join(" · ")}
                    </span>
                    {srv.transport !== "stdio" && srv.oauth?.enabled && (
                      <span
                        data-testid={`mcp-oauth-status-${srv.id}`}
                        className={
                          oauthConn?.status === "connected" ? "text-success" : "text-fg-secondary"
                        }
                      >
                        · OAuth {formatMcpOAuthStatusLabel(oauthConn?.status)}
                        {oauthConn?.tokenMasked ? `（${oauthConn.tokenMasked}）` : ""}
                      </span>
                    )}
                  </div>
                  {srv.description && (
                    <div
                      className="mt-0.5 truncate pl-11 text-[11px] text-fg-secondary"
                    >
                      {srv.description}
                    </div>
                  )}
                  {detailLine && (
                    <div
                      title={detailLine}
                      className="font-code mt-0.5 truncate pl-11 text-[11px] text-fg-muted"
                    >
                      {detailLine}
                    </div>
                  )}
                  {srv.lastTestStatus === "error" && srv.lastTestError && (
                    <div
                      data-testid={`mcp-last-error-${srv.id}`}
                      title={srv.lastTestError}
                      className="mt-1 truncate pl-11 text-[11px] text-status-danger-fg"
                    >
                      {srv.lastTestError}
                    </div>
                  )}
                  {!isCloudOneClick &&
                    authStatus === "authenticated" &&
                    srv.transport !== "stdio" &&
                    srv.oauth?.enabled && (() => {
                      const oauthBusy = Boolean(oauthBusyById[srv.id]);
                      const pendingState = pendingOAuthStateById[srv.id];
                      const isConfirmingRevoke = confirmRevokeOAuthId === srv.id;
                      return (
                        <div className="mt-1.5 space-y-1.5 pl-11">
                          {hasPendingSecret && (
                            <div className="text-[11px] text-status-accent-fg">
                              已暂存 Client Secret，点击「授权连接」时将安全提交托管。
                            </div>
                          )}
                          <div className="flex flex-wrap items-center gap-1.5">
                            <button
                              type="button"
                              data-testid={`mcp-oauth-authorize-${srv.id}`}
                              disabled={oauthBusy}
                              onClick={() => void handleStartMcpOAuth(srv)}
                              className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium bg-accent-soft text-accent"
                            >
                              <ExternalLink className="h-3 w-3" />
                              <span>{oauthConn?.status === "connected" ? "重新授权" : "授权连接"}</span>
                            </button>
                            {oauthConn?.hasRefreshToken &&
                              (oauthConn.status === "connected" || oauthConn.status === "expired") && (
                                <button
                                  type="button"
                                  data-testid={`mcp-oauth-refresh-${srv.id}`}
                                  disabled={oauthBusy}
                                  onClick={() => void handleRefreshMcpOAuth(srv)}
                                  className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] bg-elevated text-fg-secondary"
                                >
                                  <RefreshCw className="h-3 w-3" />
                                  <span>刷新令牌</span>
                                </button>
                              )}
                            {oauthConn && oauthConn.status !== "revoked" && (
                              isConfirmingRevoke ? (
                                <>
                                  <button
                                    type="button"
                                    disabled={oauthBusy}
                                    onClick={() => {
                                      setConfirmRevokeOAuthId(null);
                                      void handleRevokeMcpOAuth(srv);
                                    }}
                                    className="rounded bg-danger px-2 py-0.5 text-[11px] font-medium text-on-solid"
                                  >
                                    确认撤销
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setConfirmRevokeOAuthId(null)}
                                    className="rounded border border-subtle bg-elevated px-2 py-0.5 text-[11px] text-fg-secondary"
                                  >
                                    取消
                                  </button>
                                </>
                              ) : (
                                <button
                                  type="button"
                                  data-testid={`mcp-oauth-revoke-${srv.id}`}
                                  disabled={oauthBusy}
                                  onClick={() => setConfirmRevokeOAuthId(srv.id)}
                                  className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] bg-elevated text-fg-muted"
                                >
                                  <Unlink className="h-3 w-3" />
                                  <span>撤销授权</span>
                                </button>
                              )
                            )}
                          </div>
                          {pendingState && (
                            <div className="flex items-center gap-1.5">
                              <input
                                type="text"
                                data-testid={`mcp-oauth-manual-code-${srv.id}`}
                                value={manualOAuthCodeById[srv.id] ?? ""}
                                onChange={(e) =>
                                  setManualOAuthCodeById((prev) => ({
                                    ...prev,
                                    [srv.id]: e.target.value
                                  }))
                                }
                                placeholder="输入备用授权码"
                                className="font-code w-44 rounded px-2 py-0.5 text-[11px] outline-none bg-elevated border border-strong"
                              />
                              <button
                                type="button"
                                data-testid={`mcp-oauth-manual-submit-${srv.id}`}
                                disabled={oauthBusy || !(manualOAuthCodeById[srv.id] ?? "").trim()}
                                onClick={() => void handleCompleteManualOAuth(srv)}
                                className="rounded px-2 py-0.5 text-[11px] font-medium text-on-solid disabled:opacity-50 bg-accent"
                              >
                                完成授权
                              </button>
                            </div>
                          )}
                        </div>
                      );
                    })()}
                </div>

                <div className="flex shrink-0 items-center gap-1 whitespace-nowrap">
                  {isConfirmingDelete ? (
                    <>
                      <Button
                        type="button"
                        variant="danger"
                        size="xs"
                        onClick={() => void handleDeleteMcpServer(srv)}
                      >
                        {srv.scope === "project" ? "确认重置" : "确认删除"}
                      </Button>
                      <Button
                        type="button"
                        variant="secondary"
                        size="xs"
                        onClick={() => setConfirmDeleteMcpId(null)}
                      >
                        取消
                      </Button>
                    </>
                  ) : (
                    <>
                      {srv.enabled && (
                        <button
                          type="button"
                          data-testid={`mcp-capabilities-toggle-${srv.id}`}
                          title="资源与提示词"
                          aria-expanded={isCapsExpanded}
                          aria-label={`查看连接器 ${srv.name} 的资源与提示词`}
                          onClick={() => handleToggleServerCapabilities(srv)}
                          className="rounded-lg p-1.5 hover:bg-hover text-fg-secondary"
                        >
                          {isCapsExpanded ? (
                            <ChevronDown className="h-3.5 w-3.5" />
                          ) : (
                            <ChevronRight className="h-3.5 w-3.5" />
                          )}
                        </button>
                      )}
                      <Button
                        type="button"
                        variant="secondary"
                        size="xs"
                        aria-label={`测试连接器 ${srv.name}`}
                        disabled={isTesting}
                        onClick={() => void handleTestSavedServer(srv)}
                      >
                        {isTesting ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          <span>测试</span>
                        )}
                      </Button>
                      {!isCloudOneClick && (
                        <DropdownButton
                          variant="secondary"
                          size="xs"
                          hideChevron
                          placement="bottom-end"
                          icon={<MoreHorizontal className="h-3.5 w-3.5" />}
                          label=""
                          aria-label={`更多操作 ${srv.name}`}
                          groups={[
                            {
                              items: [
                                {
                                  id: "edit",
                                  label: "编辑",
                                  icon: <Pencil className="h-3.5 w-3.5" />,
                                  onSelect: () => openEditMcpForm(srv)
                                }
                              ]
                            },
                            ...(srv.scope === "project"
                              ? srv.hasLocalOverride
                                ? [
                                    {
                                      items: [
                                        {
                                          id: "reset",
                                          label: "重置本机覆盖",
                                          icon: <RotateCcw className="h-3.5 w-3.5" />,
                                          tone: "danger" as const,
                                          onSelect: () => setConfirmDeleteMcpId(srv.id)
                                        }
                                      ]
                                    }
                                  ]
                                : []
                              : [
                                  {
                                    items: [
                                      {
                                        id: "delete",
                                        label: "删除",
                                        icon: <Trash2 className="h-3.5 w-3.5" />,
                                        tone: "danger" as const,
                                        onSelect: () => setConfirmDeleteMcpId(srv.id)
                                      }
                                    ]
                                  }
                                ])
                          ]}
                        />
                      )}
                    </>
                  )}
                </div>
                </div>
                {srv.enabled && isCapsExpanded && (
                  <div className="pl-11">
                    <McpCapabilitiesPanel server={srv} />
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
};

/**
 * Settings 弹窗内的 Plugins（轻量化能力包）管理面板：
 * 支持将一组 Skills 与连接打包为可一键启停的插件，并保持配置同步生效。
 *
 * @author ding.shichen
 */
export const SettingsPluginsSection: React.FC<{
  modalOpen: boolean;
  embedded?: boolean;
  highlightedAnchor?: string | null;
}> = ({ modalOpen, embedded = false, highlightedAnchor = null }) => {
  const {
    settingsFocusSection,
    clearSettingsFocusSection,
    togglePlugin,
    upsertPlugin,
    deletePlugin
  } = useHarnessStore();
  const { settings, skills, effectiveMode: executionMode } = useScopedConfigData();

  const [formOpen, setFormOpen] = useState(false);
  const [editingPluginId, setEditingPluginId] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [selectedSkills, setSelectedSkills] = useState<string[]>([]);
  const [customSkillsInput, setCustomSkillsInput] = useState("");
  const [selectedMcps, setSelectedMcps] = useState<string[]>([]);
  const [enabled, setEnabled] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [confirmDeletePluginId, setConfirmDeletePluginId] = useState<string | null>(null);

  const sectionRef = useRef<HTMLElement>(null);
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);

  const resetForm = () => {
    setFormOpen(false);
    setEditingPluginId(null);
    setName("");
    setDescription("");
    setSelectedSkills([]);
    setCustomSkillsInput("");
    setSelectedMcps([]);
    setEnabled(true);
    setError(null);
  };

  const openAddForm = () => {
    resetForm();
    setFormOpen(true);
    queueMicrotask(() => nameInputRef.current?.focus());
  };

  const openEditForm = (pl: PluginConfig) => {
    const discoveredSet = new Set(skills.map((s) => s.id));
    const allowedMcpIds =
      executionMode === "cloud"
        ? new Set(filterCloudAllowedMcpServers(settings?.mcpServers ?? []).map((s) => s.id))
        : null;
    setEditingPluginId(pl.id);
    setName(pl.name);
    setDescription(pl.description);
    setSelectedSkills(pl.skills.filter((id) => discoveredSet.has(id)));
    setCustomSkillsInput(pl.skills.filter((id) => !discoveredSet.has(id)).join(", "));
    setSelectedMcps(
      allowedMcpIds
        ? pl.mcpServerIds.filter((id) => allowedMcpIds.has(id))
        : [...pl.mcpServerIds]
    );
    setEnabled(pl.enabled);
    setError(null);
    setFormOpen(true);
    queueMicrotask(() => nameInputRef.current?.focus());
  };

  useEffect(() => {
    if (!modalOpen) {
      resetForm();
      setFeedback(null);
      return;
    }
    if (settingsFocusSection === "plugins") {
      clearSettingsFocusSection();
      sectionRef.current?.scrollIntoView?.({ block: "nearest" });
      if ((settings?.plugins ?? []).length === 0) {
        openAddForm();
      } else {
        addButtonRef.current?.focus();
      }
    }
  }, [modalOpen, settingsFocusSection, settings?.plugins?.length, clearSettingsFocusSection]);

  if (!settings) return null;

  const plugins = settings.plugins ?? [];
  const isCloudMode = executionMode === "cloud";
  const mcpServers = isCloudMode
    ? filterCloudAllowedMcpServers(settings.mcpServers ?? [])
    : (settings.mcpServers ?? []);
  const allowedMcpIdSet = isCloudMode ? new Set(mcpServers.map((s) => s.id)) : null;
  const showConnectorPicker = !isCloudMode || mcpServers.length > 0;

  const handleSave = async () => {
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError("插件名称不能为空。");
      return;
    }
    const extraSkills = customSkillsInput
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const mergedSkills = Array.from(new Set([...selectedSkills, ...extraSkills]));
    const effectiveSelectedMcps = allowedMcpIdSet
      ? selectedMcps.filter((id) => allowedMcpIdSet.has(id))
      : selectedMcps;
    const existingIds = new Set(plugins.map((p) => p.id));
    const id = editingPluginId ?? createSlugId(trimmedName, existingIds, "plugin");

    setBusy(true);
    setError(null);
    setFeedback(null);
    try {
      await upsertPlugin({
        id,
        name: trimmedName,
        description:
          description.trim() ||
          (isCloudMode
            ? effectiveSelectedMcps.length > 0
              ? `${mergedSkills.length} 个 Skill、${effectiveSelectedMcps.length} 个连接`
              : `${mergedSkills.length} 个 Skill`
            : `${mergedSkills.length} 个 Skill、${effectiveSelectedMcps.length} 个连接器`),
        enabled,
        skills: mergedSkills,
        mcpServerIds: effectiveSelectedMcps
      });
      resetForm();
      setFeedback({
        ok: true,
        text: editingPluginId ? `已更新插件「${trimmedName}」。` : `已添加插件「${trimmedName}」。`
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleToggle = async (pl: PluginConfig, nextEnabled: boolean) => {
    setFeedback(null);
    try {
      await togglePlugin(pl.id, nextEnabled);
    } catch (err) {
      setFeedback({
        ok: false,
        text: `切换插件「${pl.name}」状态失败：${err instanceof Error ? err.message : String(err)}`
      });
    }
  };

  const handleDelete = async (pl: PluginConfig) => {
    setFeedback(null);
    try {
      if (editingPluginId === pl.id) resetForm();
      await deletePlugin(pl.id);
      setFeedback({ ok: true, text: `已移除插件「${pl.name}」。` });
    } catch (err) {
      setFeedback({
        ok: false,
        text: `移除插件「${pl.name}」失败：${err instanceof Error ? err.message : String(err)}`
      });
    }
  };

  return (
    <section
      ref={sectionRef}
      tabIndex={-1}
      data-testid="settings-plugins-section"
      data-setting-anchor="plugins-packs"
      className={`${
        embedded
          ? "space-y-3 outline-none"
          : "space-y-3 pt-4 outline-none border-t border-subtle"
      } ${highlightedAnchor === "plugins-packs" ? "rounded-xl p-2 -mx-2 ring-2 ring-accent/50 transition" : ""}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          {!embedded ? (
            <h3 className="flex items-center gap-1.5 text-sm font-semibold">
              <Blocks className="h-3.5 w-3.5 text-accent" />
              <span>插件与能力包</span>
            </h3>
          ) : (
            <h3 className="text-xs font-semibold text-fg">能力包列表</h3>
          )}
          {!isCloudMode && null}
        </div>
        {!formOpen && (
          <button
            ref={addButtonRef}
            type="button"
            aria-label="添加插件"
            onClick={openAddForm}
            className="flex shrink-0 items-center gap-1 rounded-lg px-3 py-1.5 font-medium text-on-solid bg-accent"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>添加插件</span>
          </button>
        )}
      </div>

      {formOpen && (
        <div
          data-testid="plugin-form"
          className="space-y-2.5 rounded-xl p-3.5 bg-sidebar border border-strong"
        >
          <div className="flex items-center justify-between">
            <div className="font-semibold">
              {editingPluginId ? "编辑插件包" : "创建插件包"}
            </div>
            <button
              type="button"
              onClick={resetForm}
              className="rounded px-2 py-0.5 text-[11px] hover:bg-hover text-fg-secondary"
            >
              取消
            </button>
          </div>

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-[11px] text-fg-secondary">
                插件名称
              </label>
              <input
                ref={nameInputRef}
                type="text"
                aria-label="插件名称"
                placeholder="例如：前端调研能力包"
                value={name}
                onChange={(e) => {
                  setName(e.target.value);
                  if (error) setError(null);
                }}
                className="w-full rounded-lg px-2.5 py-1.5 outline-none bg-elevated text-fg border border-subtle"
              />
            </div>

            <div>
              <label className="mb-1 block text-[11px] text-fg-secondary">
                描述
              </label>
              <input
                type="text"
                aria-label="插件描述"
                placeholder={
                  isCloudMode
                    ? showConnectorPicker
                      ? "同步启用的 Skills 与连接"
                      : "同步启用的 Skills"
                    : "一键同步启用的 Skills 与连接器"
                }
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                className="w-full rounded-lg px-2.5 py-1.5 outline-none bg-elevated text-fg border border-subtle"
              />
            </div>
          </div>

          <div className={`grid grid-cols-1 gap-2.5 ${showConnectorPicker ? "sm:grid-cols-2" : ""}`}>
            <div
              className="space-y-1.5 rounded-xl p-2.5 bg-elevated border border-subtle"
            >
              <div className="text-[11px] font-medium text-fg-secondary">
                已关联 Skills（{selectedSkills.length}）
              </div>
              {skills.length === 0 ? (
                <div className="text-[11px] text-fg-muted">
                  暂未发现工作区 Skills。
                </div>
              ) : (
                <div className="slim-scroll max-h-28 space-y-1 overflow-y-auto">
                  {skills.map((sk) => {
                    const checked = selectedSkills.includes(sk.id);
                    return (
                      <label key={sk.id} className="flex cursor-pointer items-center gap-2 text-[11px]">
                        <Switch
                          aria-label={`包含 Skill ${sk.name}`}
                          checked={checked}
                          onCheckedChange={(next) =>
                            setSelectedSkills((prev) =>
                              next
                                ? [...prev, sk.id]
                                : prev.filter((id) => id !== sk.id)
                            )
                          }
                        />
                        <span className="truncate">{sk.name}</span>
                      </label>
                    );
                  })}
                </div>
              )}
              <input
                type="text"
                aria-label="额外 Skill ID"
                placeholder="额外 Skill ID（逗号分隔）"
                value={customSkillsInput}
                onChange={(e) => setCustomSkillsInput(e.target.value)}
                className="font-code w-full rounded-lg px-2 py-1 text-[11px] outline-none bg-sidebar text-fg border border-subtle"
              />
            </div>

            {showConnectorPicker && (
              <div
                className="space-y-1.5 rounded-xl p-2.5 bg-elevated border border-subtle"
              >
                <div className="text-[11px] font-medium text-fg-secondary">
                  {isCloudMode
                    ? `已关联连接（${selectedMcps.length}）`
                    : `已关联 MCP 连接器（${selectedMcps.length}）`}
                </div>
                {mcpServers.length > 0 && (
                  <div className="slim-scroll max-h-36 space-y-1 overflow-y-auto">
                    {mcpServers.map((srv) => {
                      const checked = selectedMcps.includes(srv.id);
                      return (
                        <label key={srv.id} className="flex cursor-pointer items-center gap-2 text-[11px]">
                          <Switch
                            aria-label={`${isCloudMode ? "包含连接" : "包含连接器"} ${srv.name}`}
                            checked={checked}
                            onCheckedChange={(next) =>
                              setSelectedMcps((prev) =>
                                next
                                  ? [...prev, srv.id]
                                  : prev.filter((id) => id !== srv.id)
                              )
                            }
                          />
                          <span className="truncate">{srv.name}</span>
                          {!isCloudMode && (
                            <span className="font-code text-[10px] text-fg-muted">
                              （{MCP_TRANSPORT_META[srv.transport].shortLabel}）
                            </span>
                          )}
                        </label>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>

          <label className="flex cursor-pointer items-center gap-2 text-[11px]">
            <Switch
              aria-label="启用插件"
              checked={enabled}
              onCheckedChange={setEnabled}
            />
            <span>
              {isCloudMode
                ? showConnectorPicker
                  ? "启用插件（同步关联的 Skills 与连接）"
                  : "启用插件（同步关联的 Skills）"
                : "启用插件"}
            </span>
          </label>

          {error && (
            <div
              role="alert"
              data-testid="plugin-form-error"
              className="rounded-lg bg-danger/10 px-2.5 py-1.5 text-[11px] text-diff-del-fg"
            >
              {error}
            </div>
          )}

          <div className="flex justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={resetForm}
              className="rounded-lg px-3 py-1.5 font-medium hover:bg-hover bg-elevated border border-subtle"
            >
              取消
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleSave()}
              className="flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-medium text-on-solid disabled:opacity-50 bg-accent"
            >
              {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              <span>{editingPluginId ? "更新插件" : "保存插件"}</span>
            </button>
          </div>
        </div>
      )}

      {feedback && (
        <div
          role="status"
          className={`rounded-lg px-2.5 py-1.5 text-[11px] ${
            feedback.ok ? "bg-accent-soft text-fg" : "bg-danger/10 text-diff-del-fg"
          }`}
        >
          {feedback.text}
        </div>
      )}

      {plugins.length === 0 ? (
        !formOpen ? (
          <div
            data-testid="plugins-empty-state"
            className="flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-subtle px-4 py-6 text-center text-xs text-fg-muted"
          >
            <span>尚未创建插件</span>
            <Button type="button" variant="secondary" size="xs" onClick={openAddForm}>
              <Plus className="h-3 w-3" aria-hidden="true" />
              <span>新建插件</span>
            </Button>
          </div>
        ) : null
      ) : (
        <div className="space-y-2">
          {plugins.map((pl) => (
            <div
              key={pl.id}
              data-testid={`plugin-item-${pl.id}`}
              className={`flex items-center justify-between gap-2 rounded-xl px-3 py-2.5 bg-sidebar border border-subtle ${
                pl.enabled ? "" : "opacity-75"
              }`}
            >
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <Switch
                    aria-label={`启用插件 ${pl.name}`}
                    checked={pl.enabled}
                    onCheckedChange={(next) => void handleToggle(pl, next)}
                  />
                  <span className="truncate font-semibold">{pl.name}</span>
                  <span className="font-code text-[11px] text-fg-muted">
                    {(() => {
                      const visibleMcpCount = allowedMcpIdSet
                        ? pl.mcpServerIds.filter((id) => allowedMcpIdSet.has(id)).length
                        : pl.mcpServerIds.length;
                      return isCloudMode && visibleMcpCount === 0
                        ? `${pl.skills.length} 个 Skill`
                        : `${pl.skills.length} 个 Skill · ${visibleMcpCount} 个 ${isCloudMode ? "连接" : "MCP"}`;
                    })()}
                  </span>
                </div>
                {pl.description && (
                  <div
                    className="mt-0.5 truncate pl-11 text-[11px] text-fg-secondary"
                  >
                    {pl.description}
                  </div>
                )}
              </div>

              <div className="flex shrink-0 items-center gap-1 whitespace-nowrap">
                {confirmDeletePluginId === pl.id ? (
                  <>
                    <Button
                      type="button"
                      variant="danger"
                      size="xs"
                      onClick={() => {
                        setConfirmDeletePluginId(null);
                        void handleDelete(pl);
                      }}
                    >
                      确认删除
                    </Button>
                    <Button
                      type="button"
                      variant="secondary"
                      size="xs"
                      onClick={() => setConfirmDeletePluginId(null)}
                    >
                      取消
                    </Button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      title="编辑插件"
                      aria-label={`编辑插件 ${pl.name}`}
                      onClick={() => openEditForm(pl)}
                      className="rounded-lg p-1.5 hover:bg-hover"
                    >
                      <Pencil className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      title="删除插件"
                      aria-label={`删除插件 ${pl.name}`}
                      onClick={() => setConfirmDeletePluginId(pl.id)}
                      className="rounded-lg p-1.5 hover:bg-hover"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
};
