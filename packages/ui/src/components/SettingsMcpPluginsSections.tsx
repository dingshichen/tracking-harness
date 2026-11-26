import React, { useEffect, useRef, useState } from "react";
import {
  Blocks,
  BookOpen,
  CheckCircle2,
  Eye,
  EyeOff,
  Loader2,
  Lock,
  Pencil,
  Plug,
  Plus,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Trash2,
  Wrench,
  X
} from "lucide-react";
import {
  BUILTIN_MCP_TEMPLATES,
  isMaskedMcpValue,
  isSensitiveMcpEntry,
  isSensitiveMcpKey,
  type McpCatalogTemplate,
  type McpServerConfig,
  type McpTestResult,
  type OrgMcpCatalogItem,
  type PluginConfig
} from "@tracking-harness/protocol";
import { useHarnessStore } from "../store/useHarnessStore.js";

type McpTransport = McpServerConfig["transport"];

const MCP_TRANSPORT_META: Record<
  McpTransport,
  { label: string; shortLabel: string; urlPlaceholder?: string }
> = {
  stdio: {
    label: "Stdio (Local Process)",
    shortLabel: "stdio"
  },
  streamable_http: {
    label: "Streamable HTTP",
    shortLabel: "HTTP",
    urlPlaceholder: "https://mcp.example.com/mcp"
  },
  sse: {
    label: "SSE (Server-Sent Events)",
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
    return "Server URL is required for HTTP/SSE transport.";
  }
  if (!/^https?:\/\//i.test(trimmed)) {
    return "Server URL must start with http:// or https://.";
  }
  try {
    const parsed = new URL(trimmed);
    if (!parsed.hostname) {
      return "Please enter a valid http(s):// URL.";
    }
  } catch {
    return "Please enter a valid http(s):// URL.";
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
    const secret = masked || isSensitiveMcpEntry(key, value, Array.from(explicitSet));
    return {
      key,
      value,
      secret,
      secretPinned: pinned && !isSensitiveMcpKey(key),
      showPlain: false,
      maskedFromServer: masked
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
export const SettingsMcpSection: React.FC<{ modalOpen: boolean }> = ({ modalOpen }) => {
  const {
    settings,
    settingsFocusSection,
    clearSettingsFocusSection,
    executionMode,
    effectiveCatalog,
    upsertMcpServer,
    deleteMcpServer,
    toggleMcpServer,
    testMcpServer
  } = useHarnessStore();

  const [mcpFormOpen, setMcpFormOpen] = useState(false);
  const [templatesOpen, setTemplatesOpen] = useState(false);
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
  const [mcpEnabled, setMcpEnabled] = useState(true);
  const [mcpDraftToolCount, setMcpDraftToolCount] = useState(0);
  const [mcpDraftTestStatus, setMcpDraftTestStatus] = useState<"ok" | "error" | undefined>(undefined);
  const [mcpDraftTestError, setMcpDraftTestError] = useState<string | undefined>(undefined);
  const [mcpDraftTestedAt, setMcpDraftTestedAt] = useState<string | undefined>(undefined);

  const [mcpFormBusy, setMcpFormBusy] = useState(false);
  const [mcpFormError, setMcpFormError] = useState<string | null>(null);
  const [mcpFeedback, setMcpFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [mcpTestingForm, setMcpTestingForm] = useState(false);
  const [mcpFormTestResult, setMcpFormTestResult] = useState<McpTestResult | null>(null);
  const [testingById, setTestingById] = useState<Record<string, boolean>>({});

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
    setMcpEnabled(true);
    setMcpDraftToolCount(0);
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
    setMcpEnabled(true);
    setMcpDraftToolCount(0);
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
    setMcpEnabled(srv.enabled);
    setMcpDraftToolCount(srv.toolCount ?? 0);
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
    setMcpEnabled(true);
    setMcpDraftToolCount(0);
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
          placeholder: masked ? `Org template requires ${key} (${value})` : undefined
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
          placeholder: masked ? `Org template requires ${key} (${value})` : undefined
        };
      })
    );
    setMcpEnabled(true);
    setMcpDraftToolCount(0);
    setMcpDraftTestStatus(undefined);
    setMcpDraftTestError(undefined);
    setMcpDraftTestedAt(undefined);
    setMcpFormError(null);
    setMcpFormTestResult(null);
    setTemplatesOpen(false);
    pendingFocusMcpNameRef.current = true;
    setMcpFormOpen(true);
  };

  useEffect(() => {
    if (!modalOpen) {
      resetMcpForm();
      setTemplatesOpen(false);
      setMcpFeedback(null);
      return;
    }
    if (settingsFocusSection === "mcp") {
      clearSettingsFocusSection();
      mcpSectionRef.current?.scrollIntoView?.({ block: "nearest" });
      if ((settings?.mcpServers ?? []).length === 0) {
        openAddMcpForm();
      } else {
        addMcpButtonRef.current?.focus();
      }
    }
  }, [modalOpen, settingsFocusSection, settings?.mcpServers?.length, clearSettingsFocusSection]);

  useEffect(() => {
    if (mcpFormOpen && pendingFocusMcpNameRef.current) {
      pendingFocusMcpNameRef.current = false;
      mcpNameInputRef.current?.focus();
    }
  }, [mcpFormOpen]);

  if (!settings) return null;

  const mcpServers = settings.mcpServers ?? [];
  const orgMcpCatalog = (effectiveCatalog?.mcpCatalog ?? []).filter((item) => item.enabled);
  const sandboxPolicy = executionMode === "cloud" ? effectiveCatalog?.policy?.mcpPolicy : undefined;
  const hasSandboxPolicyRestrictions = Boolean(
    sandboxPolicy &&
      (sandboxPolicy.allowCustomMcpInSandbox === false ||
        sandboxPolicy.allowedTransports.length < 3 ||
        sandboxPolicy.allowedStdioCommands.length > 0 ||
        sandboxPolicy.blockedStdioCommands.length > 0 ||
        sandboxPolicy.allowedRemoteHostPatterns.length > 0)
  );

  const buildDraftMcpServer = (): { server?: McpServerConfig; error?: string } => {
    const trimmedName = mcpName.trim();
    if (!trimmedName) {
      return { error: "Connector name is required." };
    }
    if (mcpTransport === "stdio") {
      if (!mcpCommand.trim()) {
        return { error: "Command is required for stdio transport." };
      }
    } else {
      const urlErr = validateMcpHttpUrl(mcpUrl);
      if (urlErr) {
        return { error: urlErr };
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
        templateId: mcpTemplateId ?? existing?.templateId,
        enabled: mcpEnabled,
        toolCount: mcpDraftToolCount,
        lastTestedAt: mcpDraftTestedAt,
        lastTestStatus: mcpDraftTestStatus,
        lastTestError: mcpDraftTestError
      }
    };
  };

  const handleTestDraftConnection = async () => {
    const built = buildDraftMcpServer();
    if (built.error || !built.server) {
      setMcpFormError(built.error ?? "Invalid connector configuration.");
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
      setMcpFormError(built.error ?? "Invalid connector configuration.");
      return;
    }
    const existing = editingMcpId
      ? mcpServers.find((s) => s.id === editingMcpId)
      : undefined;
    const nextServer = built.server;
    const submitEpoch = mcpFormEpochRef.current;
    setMcpFormBusy(true);
    setMcpFormError(null);
    setMcpFeedback(null);
    try {
      await upsertMcpServer(nextServer);
      if (mcpFormEpochRef.current === submitEpoch) {
        resetMcpForm();
      }
      setMcpFeedback({
        ok: true,
        text: existing
          ? `Updated connector "${nextServer.name}".`
          : `Added connector "${nextServer.name}".`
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
      setMcpFeedback({
        ok: res.ok,
        text: res.ok
          ? `"${srv.name}" connected (${res.toolCount} tools · ${res.latencyMs}ms).`
          : `"${srv.name}" test failed: ${res.error ?? "connection error"}`
      });
    } catch (err) {
      setMcpFeedback({
        ok: false,
        text: `Failed to test "${srv.name}": ${err instanceof Error ? err.message : String(err)}`
      });
    } finally {
      setTestingById((prev) => ({ ...prev, [srv.id]: false }));
    }
  };

  const handleToggleMcpServer = async (srv: McpServerConfig, enabled: boolean) => {
    setMcpFeedback(null);
    try {
      await toggleMcpServer(srv.id, enabled);
    } catch (err) {
      setMcpFeedback({
        ok: false,
        text: `Failed to toggle "${srv.name}": ${err instanceof Error ? err.message : String(err)}`
      });
    }
  };

  const handleDeleteMcpServer = async (srv: McpServerConfig) => {
    setMcpFeedback(null);
    try {
      if (editingMcpId === srv.id) resetMcpForm();
      await deleteMcpServer(srv.id);
      setMcpFeedback({ ok: true, text: `Removed connector "${srv.name}".` });
    } catch (err) {
      setMcpFeedback({
        ok: false,
        text: `Failed to remove "${srv.name}": ${err instanceof Error ? err.message : String(err)}`
      });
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
      className="space-y-3 pt-4 outline-none"
      style={{ borderTop: "1px solid var(--border-subtle)" }}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="flex items-center gap-1.5 text-sm font-semibold">
            <Plug className="h-3.5 w-3.5" style={{ color: "var(--accent)" }} />
            <span>MCP Connectors</span>
          </h3>
          <p className="mt-0.5 text-[11px]" style={{ color: "var(--text-secondary)" }}>
            Connect local stdio commands or remote SSE / Streamable HTTP MCP servers with env vars, headers, and live connection tests.
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            aria-label="Browse MCP Templates"
            aria-expanded={templatesOpen}
            onClick={() => setTemplatesOpen((v) => !v)}
            className="flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-[11px] font-medium hover:bg-[var(--bg-hover)]"
            style={{
              backgroundColor: templatesOpen ? "var(--accent-soft)" : "var(--bg-elevated)",
              color: templatesOpen ? "var(--accent)" : "var(--text-primary)",
              border: "1px solid var(--border-subtle)"
            }}
          >
            <BookOpen className="h-3.5 w-3.5" />
            <span>Templates</span>
          </button>
          {!mcpFormOpen && (
            <button
              ref={addMcpButtonRef}
              type="button"
              onClick={openAddMcpForm}
              className="flex shrink-0 items-center gap-1 rounded-lg px-3 py-1.5 font-medium text-white"
              style={{ backgroundColor: "var(--accent)" }}
            >
              <Plus className="h-3.5 w-3.5" />
              <span>Add Connector</span>
            </button>
          )}
        </div>
      </div>

      {hasSandboxPolicyRestrictions && sandboxPolicy && (
        <div
          data-testid="mcp-sandbox-policy-banner"
          className="flex items-start gap-2 rounded-xl px-3 py-2 text-[11px]"
          style={{
            backgroundColor: "var(--bg-sidebar)",
            border: "1px solid var(--border-strong)",
            color: "var(--text-secondary)"
          }}
        >
          <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" style={{ color: "var(--accent)" }} />
          <div className="space-y-0.5">
            <div className="font-medium" style={{ color: "var(--text-primary)" }}>
              Cloud Sandbox MCP Policy Active
            </div>
            <div>
              Allowed transports: {sandboxPolicy.allowedTransports.join(", ")}
              {sandboxPolicy.allowCustomMcpInSandbox === false
                ? " · Custom MCPs outside Organization Catalog are blocked."
                : ""}
              {sandboxPolicy.allowedStdioCommands.length > 0
                ? ` · Allowed commands: ${sandboxPolicy.allowedStdioCommands.join(", ")}`
                : ""}
              {sandboxPolicy.blockedStdioCommands.length > 0
                ? ` · Blocked commands: ${sandboxPolicy.blockedStdioCommands.join(", ")}`
                : ""}
              {sandboxPolicy.allowedRemoteHostPatterns.length > 0
                ? ` · Allowed hosts: ${sandboxPolicy.allowedRemoteHostPatterns.join(", ")}`
                : ""}
            </div>
          </div>
        </div>
      )}

      {templatesOpen && (
        <div
          data-testid="mcp-templates-panel"
          className="space-y-3 rounded-xl p-3"
          style={{
            backgroundColor: "var(--bg-sidebar)",
            border: "1px solid var(--border-strong)"
          }}
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-xs font-semibold">
              <Sparkles className="h-3.5 w-3.5" style={{ color: "var(--accent)" }} />
              <span>Connector Catalog &amp; Quick Templates</span>
            </div>
            <button
              type="button"
              aria-label="Close MCP Templates"
              onClick={() => setTemplatesOpen(false)}
              className="rounded p-1 hover:bg-[var(--bg-hover)]"
              style={{ color: "var(--text-muted)" }}
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>

          {orgMcpCatalog.length > 0 && (
            <div className="space-y-1.5">
              <div className="text-[11px] font-semibold" style={{ color: "var(--text-secondary)" }}>
                Organization Recommended ({orgMcpCatalog.length})
              </div>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {orgMcpCatalog.map((item) => (
                  <div
                    key={item.id}
                    data-testid={`org-mcp-template-${item.id}`}
                    className="flex flex-col justify-between gap-2 rounded-xl p-2.5"
                    style={{
                      backgroundColor: "var(--bg-elevated)",
                      border: "1px solid var(--border-subtle)"
                    }}
                  >
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-semibold">{item.name}</span>
                        <span
                          className="rounded px-1.5 py-0.5 text-[10px] font-medium"
                          style={{ backgroundColor: "var(--accent-soft)", color: "var(--accent)" }}
                        >
                          Org
                        </span>
                        <span
                          className="font-code rounded px-1.5 py-0.5 text-[10px]"
                          style={{ backgroundColor: "var(--bg-sidebar)", color: "var(--text-secondary)" }}
                        >
                          {MCP_TRANSPORT_META[item.transport].shortLabel}
                        </span>
                      </div>
                      {item.description && (
                        <div className="text-[11px]" style={{ color: "var(--text-secondary)" }}>
                          {item.description}
                        </div>
                      )}
                    </div>
                    <button
                      type="button"
                      aria-label={`Use org template ${item.name}`}
                      onClick={() => applyOrgCatalogTemplate(item)}
                      className="self-start rounded-lg px-2.5 py-1 text-[11px] font-medium text-white"
                      style={{ backgroundColor: "var(--accent)" }}
                    >
                      Use Template
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="space-y-1.5">
            <div className="text-[11px] font-semibold" style={{ color: "var(--text-secondary)" }}>
              Built-in Templates ({BUILTIN_MCP_TEMPLATES.length})
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {BUILTIN_MCP_TEMPLATES.map((tpl) => (
                <div
                  key={tpl.id}
                  data-testid={`builtin-mcp-template-${tpl.id}`}
                  className="flex flex-col justify-between gap-2 rounded-xl p-2.5"
                  style={{
                    backgroundColor: "var(--bg-elevated)",
                    border: "1px solid var(--border-subtle)"
                  }}
                >
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-semibold">{tpl.name}</span>
                      <span
                        className="font-code rounded px-1.5 py-0.5 text-[10px]"
                        style={{ backgroundColor: "var(--bg-sidebar)", color: "var(--text-secondary)" }}
                      >
                        {MCP_TRANSPORT_META[tpl.transport].shortLabel}
                      </span>
                      <span
                        className="rounded px-1.5 py-0.5 text-[10px]"
                        style={{ backgroundColor: "var(--bg-sidebar)", color: "var(--text-muted)" }}
                      >
                        {tpl.category}
                      </span>
                    </div>
                    <div className="text-[11px]" style={{ color: "var(--text-secondary)" }}>
                      {tpl.description}
                    </div>
                  </div>
                  <button
                    type="button"
                    aria-label={`Use template ${tpl.name}`}
                    onClick={() => applyBuiltinTemplate(tpl)}
                    className="self-start rounded-lg px-2.5 py-1 text-[11px] font-medium hover:bg-[var(--bg-hover)]"
                    style={{
                      backgroundColor: "var(--bg-sidebar)",
                      color: "var(--accent)",
                      border: "1px solid var(--border-subtle)"
                    }}
                  >
                    Use Template
                  </button>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {mcpFormOpen && (
        <div
          className="space-y-2.5 rounded-xl p-3.5"
          style={{
            backgroundColor: "var(--bg-sidebar)",
            border: "1px solid var(--border-strong)"
          }}
        >
          <div className="flex items-center justify-between">
            <div className="font-semibold">
              {editingMcpId ? "Edit MCP Connector" : "Add MCP Connector"}
            </div>
            <button
              type="button"
              onClick={resetMcpForm}
              className="rounded px-2 py-0.5 text-[11px] hover:bg-[var(--bg-hover)]"
              style={{ color: "var(--text-secondary)" }}
            >
              Cancel
            </button>
          </div>

          <div className="grid grid-cols-2 gap-2">
            <div>
              <label
                className="mb-1 block text-[11px]"
                style={{ color: "var(--text-secondary)" }}
              >
                Connector Name
              </label>
              <input
                ref={mcpNameInputRef}
                type="text"
                aria-label="MCP Connector Name"
                placeholder="e.g. Context7 or Filesystem"
                value={mcpName}
                onChange={(e) => {
                  setMcpName(e.target.value);
                  if (mcpFormError) setMcpFormError(null);
                }}
                className="w-full rounded-lg px-2.5 py-1.5 outline-none"
                style={{
                  backgroundColor: "var(--bg-elevated)",
                  color: "var(--text-primary)",
                  border: "1px solid var(--border-subtle)"
                }}
              />
            </div>

            <div>
              <label
                className="mb-1 block text-[11px]"
                style={{ color: "var(--text-secondary)" }}
              >
                Transport
              </label>
              <select
                aria-label="MCP Transport"
                value={mcpTransport}
                onChange={(e) => {
                  setMcpTransport(e.target.value as McpTransport);
                  if (mcpFormError) setMcpFormError(null);
                }}
                className="w-full rounded-lg px-2.5 py-1.5 outline-none"
                style={{
                  backgroundColor: "var(--bg-elevated)",
                  color: "var(--text-primary)",
                  border: "1px solid var(--border-subtle)"
                }}
              >
                {(Object.keys(MCP_TRANSPORT_META) as McpTransport[]).map((key) => (
                  <option key={key} value={key}>
                    {MCP_TRANSPORT_META[key].label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div>
            <label
              className="mb-1 block text-[11px]"
              style={{ color: "var(--text-secondary)" }}
            >
              Description (optional)
            </label>
            <input
              type="text"
              aria-label="MCP Description"
              placeholder="Optional note about what tools this connector provides"
              value={mcpDescription}
              onChange={(e) => setMcpDescription(e.target.value)}
              className="w-full rounded-lg px-2.5 py-1.5 outline-none"
              style={{
                backgroundColor: "var(--bg-elevated)",
                color: "var(--text-primary)",
                border: "1px solid var(--border-subtle)"
              }}
            />
          </div>

          {mcpTransport === "stdio" ? (
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label
                  className="mb-1 block text-[11px]"
                  style={{ color: "var(--text-secondary)" }}
                >
                  Command
                </label>
                <input
                  type="text"
                  aria-label="MCP Command"
                  placeholder="e.g. npx, uvx, node"
                  value={mcpCommand}
                  onChange={(e) => {
                    setMcpCommand(e.target.value);
                    if (mcpFormError) setMcpFormError(null);
                  }}
                  className="font-code w-full rounded-lg px-2.5 py-1.5 outline-none"
                  style={{
                    backgroundColor: "var(--bg-elevated)",
                    color: "var(--text-primary)",
                    border: "1px solid var(--border-subtle)"
                  }}
                />
              </div>

              <div>
                <label
                  className="mb-1 block text-[11px]"
                  style={{ color: "var(--text-secondary)" }}
                >
                  Arguments (optional)
                </label>
                <input
                  type="text"
                  aria-label="MCP Arguments"
                  placeholder="e.g. -y @upstash/context7-mcp"
                  value={mcpArgsInput}
                  onChange={(e) => setMcpArgsInput(e.target.value)}
                  className="font-code w-full rounded-lg px-2.5 py-1.5 outline-none"
                  style={{
                    backgroundColor: "var(--bg-elevated)",
                    color: "var(--text-primary)",
                    border: "1px solid var(--border-subtle)"
                  }}
                />
              </div>
            </div>
          ) : (
            <div>
              <label
                className="mb-1 block text-[11px]"
                style={{ color: "var(--text-secondary)" }}
              >
                Server URL
              </label>
              <input
                type="url"
                aria-label="MCP Server URL"
                placeholder={MCP_TRANSPORT_META[mcpTransport].urlPlaceholder}
                value={mcpUrl}
                onChange={(e) => {
                  setMcpUrl(e.target.value);
                  if (mcpFormError) setMcpFormError(null);
                }}
                className="font-code w-full rounded-lg px-2.5 py-1.5 outline-none"
                style={{
                  backgroundColor: "var(--bg-elevated)",
                  color: "var(--text-primary)",
                  border: "1px solid var(--border-subtle)"
                }}
              />
            </div>
          )}

          {/* 环境变量 (stdio) 或请求头 (HTTP/SSE) 键值对编辑区 */}
          <div
            data-testid={isEnvMode ? "mcp-env-editor" : "mcp-headers-editor"}
            className="space-y-2 rounded-xl p-2.5"
            style={{
              backgroundColor: "var(--bg-elevated)",
              border: "1px solid var(--border-subtle)"
            }}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="text-[11px] font-medium" style={{ color: "var(--text-secondary)" }}>
                {isEnvMode ? "Environment Variables (env)" : "HTTP Headers (headers)"}
              </div>
              <button
                type="button"
                aria-label={isEnvMode ? "Add MCP env variable" : "Add MCP header"}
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
                className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium hover:bg-[var(--bg-hover)]"
                style={{
                  backgroundColor: "var(--bg-sidebar)",
                  color: "var(--text-primary)",
                  border: "1px solid var(--border-subtle)"
                }}
              >
                <Plus className="h-3 w-3" />
                <span>{isEnvMode ? "Add Variable" : "Add Header"}</span>
              </button>
            </div>

            {kvRows.length === 0 ? (
              <div className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                {isEnvMode
                  ? "No environment variables configured. Sensitive values (tokens/keys/secrets) are masked on reload."
                  : "No HTTP headers configured. Authorization and API key headers are masked on reload."}
              </div>
            ) : (
              <div className="space-y-1.5">
                {kvRows.map((row, idx) => (
                  <div key={idx} className="flex flex-wrap items-center gap-1.5">
                    <input
                      type="text"
                      aria-label={isEnvMode ? `Env key ${idx + 1}` : `Header key ${idx + 1}`}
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
                      className="font-code min-w-[130px] flex-1 rounded-lg px-2 py-1 text-[11px] outline-none"
                      style={{
                        backgroundColor: "var(--bg-sidebar)",
                        color: "var(--text-primary)",
                        border: "1px solid var(--border-subtle)"
                      }}
                    />
                    <div className="flex min-w-[160px] flex-[1.4] items-center gap-1">
                      <input
                        type={row.secret && !row.showPlain && !row.maskedFromServer ? "password" : "text"}
                        aria-label={isEnvMode ? `Env value ${idx + 1}` : `Header value ${idx + 1}`}
                        placeholder={
                          row.placeholder ??
                          (row.secret ? "Secret value" : isEnvMode ? "value" : "Header value")
                        }
                        value={row.value}
                        onChange={(e) => handleKvValueChange(idx, e.target.value)}
                        title={
                          row.maskedFromServer
                            ? "Stored secret is masked. Type a new value to replace it."
                            : undefined
                        }
                        className="font-code min-w-0 flex-1 rounded-lg px-2 py-1 text-[11px] outline-none"
                        style={{
                          backgroundColor: "var(--bg-sidebar)",
                          color: "var(--text-primary)",
                          border: "1px solid var(--border-subtle)"
                        }}
                      />
                      {row.secret && !row.maskedFromServer && (
                        <button
                          type="button"
                          title={row.showPlain ? "Hide secret value" : "Show secret value"}
                          aria-label={
                            isEnvMode
                              ? `${row.showPlain ? "Hide" : "Show"} env value ${idx + 1}`
                              : `${row.showPlain ? "Hide" : "Show"} header value ${idx + 1}`
                          }
                          onClick={() =>
                            setKvRows((prev) =>
                              prev.map((r, i) =>
                                i === idx ? { ...r, showPlain: !r.showPlain } : r
                              )
                            )
                          }
                          className="rounded-lg p-1 hover:bg-[var(--bg-hover)]"
                          style={{ color: "var(--text-muted)" }}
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
                      title={row.secret ? "Marked as sensitive (masked on read)" : "Plain value"}
                      aria-label={
                        isEnvMode
                          ? `Toggle env sensitive ${idx + 1}`
                          : `Toggle header sensitive ${idx + 1}`
                      }
                      onClick={() =>
                        setKvRows((prev) =>
                          prev.map((r, i) =>
                            i === idx ? { ...r, secret: !r.secret, secretPinned: true } : r
                          )
                        )
                      }
                      className="rounded-lg p-1"
                      style={{
                        backgroundColor: row.secret ? "var(--accent-soft)" : "var(--bg-sidebar)",
                        color: row.secret ? "var(--accent)" : "var(--text-muted)",
                        border: "1px solid var(--border-subtle)"
                      }}
                    >
                      <Lock className="h-3 w-3" />
                    </button>
                    <button
                      type="button"
                      title="Remove entry"
                      aria-label={isEnvMode ? `Remove env row ${idx + 1}` : `Remove header row ${idx + 1}`}
                      onClick={() =>
                        setKvRows((prev) => prev.filter((_, i) => i !== idx))
                      }
                      className="rounded-lg p-1 hover:bg-[var(--bg-hover)]"
                      style={{ color: "var(--text-muted)" }}
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          <label className="flex cursor-pointer items-center gap-1.5 text-[11px]">
            <input
              type="checkbox"
              aria-label="Enable MCP Connector"
              checked={mcpEnabled}
              onChange={(e) => setMcpEnabled(e.target.checked)}
            />
            <span>Enable connector</span>
          </label>

          {mcpFormTestResult && (
            <div
              role="status"
              data-testid="mcp-test-result"
              className={`space-y-1.5 rounded-lg px-2.5 py-2 text-[11px] ${
                mcpFormTestResult.ok ? "" : "bg-red-500/10"
              }`}
              style={
                mcpFormTestResult.ok
                  ? { backgroundColor: "var(--accent-soft)", color: "var(--text-primary)" }
                  : { color: "var(--diff-del-fg)" }
              }
            >
              <div className="flex items-center gap-1.5 font-medium">
                {mcpFormTestResult.ok ? (
                  <>
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0" style={{ color: "var(--accent)" }} />
                    <span>
                      Connected · {mcpFormTestResult.toolCount} tools · {mcpFormTestResult.latencyMs}ms
                    </span>
                  </>
                ) : (
                  <span>
                    Connection test failed ({mcpFormTestResult.latencyMs}ms):{" "}
                    {mcpFormTestResult.error ?? "Unknown error"}
                  </span>
                )}
              </div>
              {mcpFormTestResult.ok && mcpFormTestResult.tools.length > 0 && (
                <div className="flex flex-wrap gap-1">
                  {mcpFormTestResult.tools.slice(0, 8).map((tool) => (
                    <span
                      key={tool.name}
                      className="font-code rounded px-1.5 py-0.5 text-[10px]"
                      style={{
                        backgroundColor: "var(--bg-elevated)",
                        color: "var(--text-secondary)"
                      }}
                    >
                      {tool.name}
                    </span>
                  ))}
                  {mcpFormTestResult.tools.length > 8 && (
                    <span className="text-[10px]" style={{ color: "var(--text-muted)" }}>
                      +{mcpFormTestResult.tools.length - 8} more
                    </span>
                  )}
                </div>
              )}
            </div>
          )}

          {mcpFormError && (
            <div
              role="alert"
              data-testid="mcp-form-error"
              className="rounded-lg bg-red-500/10 px-2.5 py-1.5 text-[11px]"
              style={{ color: "var(--diff-del-fg)" }}
            >
              {mcpFormError}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <button
              type="button"
              data-testid="mcp-test-connection-btn"
              aria-label="Test MCP Connection"
              disabled={mcpTestingForm || mcpFormBusy}
              onClick={() => void handleTestDraftConnection()}
              className="flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-medium hover:bg-[var(--bg-hover)] disabled:opacity-50"
              style={{
                backgroundColor: "var(--bg-elevated)",
                color: "var(--text-primary)",
                border: "1px solid var(--border-subtle)"
              }}
            >
              {mcpTestingForm ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Wrench className="h-3.5 w-3.5" style={{ color: "var(--accent)" }} />
              )}
              <span>{mcpTestingForm ? "Testing..." : "Test Connection"}</span>
            </button>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={resetMcpForm}
                className="rounded-lg px-3 py-1.5 font-medium hover:bg-[var(--bg-hover)]"
                style={{
                  backgroundColor: "var(--bg-elevated)",
                  border: "1px solid var(--border-subtle)"
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={mcpFormBusy}
                onClick={() => void handleSaveMcpServer()}
                className="flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-medium text-white disabled:opacity-50"
                style={{ backgroundColor: "var(--accent)" }}
              >
                {mcpFormBusy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                <span>{editingMcpId ? "Update Connector" : "Save Connector"}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {mcpFeedback && (
        <div
          role="status"
          className={`rounded-lg px-2.5 py-1.5 text-[11px] ${
            mcpFeedback.ok ? "" : "bg-red-500/10"
          }`}
          style={
            mcpFeedback.ok
              ? { backgroundColor: "var(--accent-soft)", color: "var(--text-primary)" }
              : { color: "var(--diff-del-fg)" }
          }
        >
          {mcpFeedback.text}
        </div>
      )}

      {mcpServers.length === 0 ? (
        !mcpFormOpen && (
          <div
            className="rounded-xl px-3.5 py-3 text-[11px]"
            style={{
              backgroundColor: "var(--bg-sidebar)",
              border: "1px dashed var(--border-strong)",
              color: "var(--text-muted)"
            }}
          >
            No MCP connectors configured yet. Click &quot;Add Connector&quot; to connect local stdio or remote HTTP/SSE servers.
          </div>
        )
      ) : (
        <div className="space-y-2">
          {mcpServers.map((srv) => {
            const detailLine =
              srv.transport === "stdio"
                ? [srv.command, formatMcpArgs(srv.args)].filter(Boolean).join(" ")
                : (srv.url ?? "");
            const envCount = Object.keys(srv.env ?? {}).length;
            const headerCount = Object.keys(srv.headers ?? {}).length;
            const isTesting = Boolean(testingById[srv.id]);

            return (
              <div
                key={srv.id}
                data-testid={`mcp-item-${srv.id}`}
                className="flex items-center justify-between gap-2 rounded-xl px-3 py-2.5"
                style={{
                  backgroundColor: "var(--bg-sidebar)",
                  border: "1px solid var(--border-subtle)"
                }}
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      type="checkbox"
                      aria-label={`Enable connector ${srv.name}`}
                      checked={srv.enabled}
                      onChange={(e) => void handleToggleMcpServer(srv, e.target.checked)}
                    />
                    <span className="truncate font-semibold">{srv.name}</span>
                    <span
                      className="font-code rounded px-1.5 py-0.5 text-[10px]"
                      style={{
                        backgroundColor: "var(--bg-elevated)",
                        color: "var(--text-secondary)"
                      }}
                    >
                      {MCP_TRANSPORT_META[srv.transport].shortLabel}
                    </span>
                    <span
                      className="rounded px-1.5 py-0.5 text-[10px] font-medium"
                      style={
                        srv.enabled
                          ? { backgroundColor: "var(--accent-soft)", color: "var(--accent)" }
                          : { backgroundColor: "var(--bg-elevated)", color: "var(--text-muted)" }
                      }
                    >
                      {srv.enabled ? "Active" : "Off"}
                    </span>
                    {(srv.toolCount > 0 || srv.lastTestStatus === "ok") && (
                      <span
                        data-testid={`mcp-tool-count-${srv.id}`}
                        className="font-code rounded px-1.5 py-0.5 text-[10px]"
                        style={{
                          backgroundColor: "var(--bg-elevated)",
                          color: "var(--text-secondary)"
                        }}
                      >
                        {srv.toolCount} tools
                      </span>
                    )}
                    {envCount > 0 && (
                      <span
                        className="font-code rounded px-1.5 py-0.5 text-[10px]"
                        style={{
                          backgroundColor: "var(--bg-elevated)",
                          color: "var(--text-muted)"
                        }}
                      >
                        {envCount} env
                      </span>
                    )}
                    {headerCount > 0 && (
                      <span
                        className="font-code rounded px-1.5 py-0.5 text-[10px]"
                        style={{
                          backgroundColor: "var(--bg-elevated)",
                          color: "var(--text-muted)"
                        }}
                      >
                        {headerCount} headers
                      </span>
                    )}
                  </div>
                  {srv.description && (
                    <div
                      className="mt-1 truncate pl-6 text-[11px]"
                      style={{ color: "var(--text-secondary)" }}
                    >
                      {srv.description}
                    </div>
                  )}
                  {detailLine && (
                    <div
                      title={detailLine}
                      className="font-code mt-0.5 truncate pl-6 text-[11px]"
                      style={{ color: "var(--text-muted)" }}
                    >
                      {detailLine}
                    </div>
                  )}
                </div>

                <div className="flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    title="Test connection & refresh tool count"
                    aria-label={`Test connector ${srv.name}`}
                    disabled={isTesting}
                    onClick={() => void handleTestSavedServer(srv)}
                    className="rounded-lg p-1.5 hover:bg-[var(--bg-hover)] disabled:opacity-50"
                  >
                    {isTesting ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <RefreshCw className="h-3.5 w-3.5" />
                    )}
                  </button>
                  <button
                    type="button"
                    title="Edit connector"
                    aria-label={`Edit connector ${srv.name}`}
                    onClick={() => openEditMcpForm(srv)}
                    className="rounded-lg p-1.5 hover:bg-[var(--bg-hover)]"
                  >
                    <Pencil className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    title="Delete connector"
                    aria-label={`Delete connector ${srv.name}`}
                    onClick={() => void handleDeleteMcpServer(srv)}
                    className="rounded-lg p-1.5 hover:bg-[var(--bg-hover)]"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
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
 * 支持将一组 Skills 与 MCP Connectors 打包为可一键启停的插件，并与引擎及 Context Monitor 同步生效。
 *
 * @author ding.shichen
 */
export const SettingsPluginsSection: React.FC<{ modalOpen: boolean }> = ({ modalOpen }) => {
  const {
    settings,
    skills,
    settingsFocusSection,
    clearSettingsFocusSection,
    togglePlugin,
    upsertPlugin,
    deletePlugin
  } = useHarnessStore();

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
    setEditingPluginId(pl.id);
    setName(pl.name);
    setDescription(pl.description);
    setSelectedSkills(pl.skills.filter((id) => discoveredSet.has(id)));
    setCustomSkillsInput(pl.skills.filter((id) => !discoveredSet.has(id)).join(", "));
    setSelectedMcps([...pl.mcpServerIds]);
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
  const mcpServers = settings.mcpServers ?? [];

  const handleSave = async () => {
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError("Plugin name is required.");
      return;
    }
    const extraSkills = customSkillsInput
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const mergedSkills = Array.from(new Set([...selectedSkills, ...extraSkills]));
    const existingIds = new Set(plugins.map((p) => p.id));
    const id = editingPluginId ?? createSlugId(trimmedName, existingIds, "plugin");

    setBusy(true);
    setError(null);
    setFeedback(null);
    try {
      await upsertPlugin({
        id,
        name: trimmedName,
        description: description.trim() || `${mergedSkills.length} skills, ${selectedMcps.length} connectors`,
        enabled,
        skills: mergedSkills,
        mcpServerIds: selectedMcps
      });
      resetForm();
      setFeedback({
        ok: true,
        text: editingPluginId ? `Updated plugin "${trimmedName}".` : `Added plugin "${trimmedName}".`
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
        text: `Failed to toggle plugin "${pl.name}": ${err instanceof Error ? err.message : String(err)}`
      });
    }
  };

  const handleDelete = async (pl: PluginConfig) => {
    setFeedback(null);
    try {
      if (editingPluginId === pl.id) resetForm();
      await deletePlugin(pl.id);
      setFeedback({ ok: true, text: `Removed plugin "${pl.name}".` });
    } catch (err) {
      setFeedback({
        ok: false,
        text: `Failed to remove plugin "${pl.name}": ${err instanceof Error ? err.message : String(err)}`
      });
    }
  };

  return (
    <section
      ref={sectionRef}
      tabIndex={-1}
      data-testid="settings-plugins-section"
      className="space-y-3 pt-4 outline-none"
      style={{ borderTop: "1px solid var(--border-subtle)" }}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="flex items-center gap-1.5 text-sm font-semibold">
            <Blocks className="h-3.5 w-3.5" style={{ color: "var(--accent)" }} />
            <span>Plugins &amp; Capability Packs</span>
          </h3>
          <p className="mt-0.5 text-[11px]" style={{ color: "var(--text-secondary)" }}>
            Bundle Skills and MCP Connectors into toggleable capability packs synchronized with the engine and Context Monitor.
          </p>
        </div>
        {!formOpen && (
          <button
            ref={addButtonRef}
            type="button"
            aria-label="Add Plugin"
            onClick={openAddForm}
            className="flex shrink-0 items-center gap-1 rounded-lg px-3 py-1.5 font-medium text-white"
            style={{ backgroundColor: "var(--accent)" }}
          >
            <Plus className="h-3.5 w-3.5" />
            <span>Add Plugin</span>
          </button>
        )}
      </div>

      {formOpen && (
        <div
          data-testid="plugin-form"
          className="space-y-2.5 rounded-xl p-3.5"
          style={{
            backgroundColor: "var(--bg-sidebar)",
            border: "1px solid var(--border-strong)"
          }}
        >
          <div className="flex items-center justify-between">
            <div className="font-semibold">
              {editingPluginId ? "Edit Plugin Pack" : "Create Plugin Pack"}
            </div>
            <button
              type="button"
              onClick={resetForm}
              className="rounded px-2 py-0.5 text-[11px] hover:bg-[var(--bg-hover)]"
              style={{ color: "var(--text-secondary)" }}
            >
              Cancel
            </button>
          </div>

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-[11px]" style={{ color: "var(--text-secondary)" }}>
                Plugin Name
              </label>
              <input
                ref={nameInputRef}
                type="text"
                aria-label="Plugin Name"
                placeholder="e.g. Frontend Research Pack"
                value={name}
                onChange={(e) => {
                  setName(e.target.value);
                  if (error) setError(null);
                }}
                className="w-full rounded-lg px-2.5 py-1.5 outline-none"
                style={{
                  backgroundColor: "var(--bg-elevated)",
                  color: "var(--text-primary)",
                  border: "1px solid var(--border-subtle)"
                }}
              />
            </div>

            <div>
              <label className="mb-1 block text-[11px]" style={{ color: "var(--text-secondary)" }}>
                Description
              </label>
              <input
                type="text"
                aria-label="Plugin Description"
                placeholder="Skills & connectors activated together"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                className="w-full rounded-lg px-2.5 py-1.5 outline-none"
                style={{
                  backgroundColor: "var(--bg-elevated)",
                  color: "var(--text-primary)",
                  border: "1px solid var(--border-subtle)"
                }}
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            <div
              className="space-y-1.5 rounded-xl p-2.5"
              style={{
                backgroundColor: "var(--bg-elevated)",
                border: "1px solid var(--border-subtle)"
              }}
            >
              <div className="text-[11px] font-medium" style={{ color: "var(--text-secondary)" }}>
                Linked Skills ({selectedSkills.length})
              </div>
              {skills.length === 0 ? (
                <div className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                  No workspace skills discovered yet.
                </div>
              ) : (
                <div className="slim-scroll max-h-28 space-y-1 overflow-y-auto">
                  {skills.map((sk) => {
                    const checked = selectedSkills.includes(sk.id);
                    return (
                      <label key={sk.id} className="flex cursor-pointer items-center gap-2 text-[11px]">
                        <input
                          type="checkbox"
                          aria-label={`Include skill ${sk.name}`}
                          checked={checked}
                          onChange={(e) =>
                            setSelectedSkills((prev) =>
                              e.target.checked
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
                aria-label="Extra Skill IDs"
                placeholder="Additional skill IDs (comma-separated)"
                value={customSkillsInput}
                onChange={(e) => setCustomSkillsInput(e.target.value)}
                className="font-code w-full rounded-lg px-2 py-1 text-[11px] outline-none"
                style={{
                  backgroundColor: "var(--bg-sidebar)",
                  color: "var(--text-primary)",
                  border: "1px solid var(--border-subtle)"
                }}
              />
            </div>

            <div
              className="space-y-1.5 rounded-xl p-2.5"
              style={{
                backgroundColor: "var(--bg-elevated)",
                border: "1px solid var(--border-subtle)"
              }}
            >
              <div className="text-[11px] font-medium" style={{ color: "var(--text-secondary)" }}>
                Linked MCP Connectors ({selectedMcps.length})
              </div>
              {mcpServers.length === 0 ? (
                <div className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                  Add MCP connectors above to attach them to this plugin.
                </div>
              ) : (
                <div className="slim-scroll max-h-36 space-y-1 overflow-y-auto">
                  {mcpServers.map((srv) => {
                    const checked = selectedMcps.includes(srv.id);
                    return (
                      <label key={srv.id} className="flex cursor-pointer items-center gap-2 text-[11px]">
                        <input
                          type="checkbox"
                          aria-label={`Include connector ${srv.name}`}
                          checked={checked}
                          onChange={(e) =>
                            setSelectedMcps((prev) =>
                              e.target.checked
                                ? [...prev, srv.id]
                                : prev.filter((id) => id !== srv.id)
                            )
                          }
                        />
                        <span className="truncate">{srv.name}</span>
                        <span className="font-code text-[10px]" style={{ color: "var(--text-muted)" }}>
                          ({MCP_TRANSPORT_META[srv.transport].shortLabel})
                        </span>
                      </label>
                    );
                  })}
                </div>
              )}
            </div>
          </div>

          <label className="flex cursor-pointer items-center gap-1.5 text-[11px]">
            <input
              type="checkbox"
              aria-label="Enable Plugin"
              checked={enabled}
              onChange={(e) => setEnabled(e.target.checked)}
            />
            <span>Enable plugin (syncs linked Skills and MCP connectors)</span>
          </label>

          {error && (
            <div
              role="alert"
              data-testid="plugin-form-error"
              className="rounded-lg bg-red-500/10 px-2.5 py-1.5 text-[11px]"
              style={{ color: "var(--diff-del-fg)" }}
            >
              {error}
            </div>
          )}

          <div className="flex justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={resetForm}
              className="rounded-lg px-3 py-1.5 font-medium hover:bg-[var(--bg-hover)]"
              style={{
                backgroundColor: "var(--bg-elevated)",
                border: "1px solid var(--border-subtle)"
              }}
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleSave()}
              className="flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-medium text-white disabled:opacity-50"
              style={{ backgroundColor: "var(--accent)" }}
            >
              {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              <span>{editingPluginId ? "Update Plugin" : "Save Plugin"}</span>
            </button>
          </div>
        </div>
      )}

      {feedback && (
        <div
          role="status"
          className={`rounded-lg px-2.5 py-1.5 text-[11px] ${
            feedback.ok ? "" : "bg-red-500/10"
          }`}
          style={
            feedback.ok
              ? { backgroundColor: "var(--accent-soft)", color: "var(--text-primary)" }
              : { color: "var(--diff-del-fg)" }
          }
        >
          {feedback.text}
        </div>
      )}

      {plugins.length === 0 ? (
        !formOpen && (
          <div
            className="rounded-xl px-3.5 py-3 text-[11px]"
            style={{
              backgroundColor: "var(--bg-sidebar)",
              border: "1px dashed var(--border-strong)",
              color: "var(--text-muted)"
            }}
          >
            No plugins configured yet. Click &quot;Add Plugin&quot; to bundle Skills and MCP Connectors into toggleable packs.
          </div>
        )
      ) : (
        <div className="space-y-2">
          {plugins.map((pl) => (
            <div
              key={pl.id}
              data-testid={`plugin-item-${pl.id}`}
              className="flex items-center justify-between gap-2 rounded-xl px-3 py-2.5"
              style={{
                backgroundColor: "var(--bg-sidebar)",
                border: "1px solid var(--border-subtle)"
              }}
            >
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="checkbox"
                    aria-label={`Enable plugin ${pl.name}`}
                    checked={pl.enabled}
                    onChange={(e) => void handleToggle(pl, e.target.checked)}
                  />
                  <span className="truncate font-semibold">{pl.name}</span>
                  <span
                    className="rounded px-1.5 py-0.5 text-[10px] font-medium"
                    style={
                      pl.enabled
                        ? { backgroundColor: "var(--accent-soft)", color: "var(--accent)" }
                        : { backgroundColor: "var(--bg-elevated)", color: "var(--text-muted)" }
                    }
                  >
                    {pl.enabled ? "Enabled" : "Disabled"}
                  </span>
                  <span
                    className="font-code rounded px-1.5 py-0.5 text-[10px]"
                    style={{
                      backgroundColor: "var(--bg-elevated)",
                      color: "var(--text-secondary)"
                    }}
                  >
                    {pl.skills.length} skills · {pl.mcpServerIds.length} MCP
                  </span>
                </div>
                {pl.description && (
                  <div
                    className="mt-1 truncate pl-6 text-[11px]"
                    style={{ color: "var(--text-secondary)" }}
                  >
                    {pl.description}
                  </div>
                )}
              </div>

              <div className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  title="Edit plugin"
                  aria-label={`Edit plugin ${pl.name}`}
                  onClick={() => openEditForm(pl)}
                  className="rounded-lg p-1.5 hover:bg-[var(--bg-hover)]"
                >
                  <Pencil className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  title="Delete plugin"
                  aria-label={`Delete plugin ${pl.name}`}
                  onClick={() => void handleDelete(pl)}
                  className="rounded-lg p-1.5 hover:bg-[var(--bg-hover)]"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
};
