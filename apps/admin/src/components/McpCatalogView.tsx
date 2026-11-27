import React, { useEffect, useState } from "react";
import { Lock, Pencil, Plus, RefreshCw, Sparkles, Trash2 } from "lucide-react";
import {
  BUILTIN_MCP_TEMPLATES,
  isMaskedMcpValue,
  isSensitiveMcpKey,
  type McpCatalogCategory,
  type McpCatalogTemplate,
  type OrgMcpCatalogItem
} from "@tracking-harness/protocol";
import type { AdminControlCenterClient } from "../api/admin-client.js";
import { InlineConfirmAction, PanelCard, StatusBadge, useBusyGuard } from "./AdminPrimitives.js";

interface KvDraftRow {
  key: string;
  value: string;
  secret: boolean;
  secretPinned?: boolean;
}

const CATEGORIES: Array<{ id: McpCatalogCategory; label: string }> = [
  { id: "developer", label: "开发协作" },
  { id: "docs", label: "文档检索" },
  { id: "filesystem", label: "文件系统" },
  { id: "browser", label: "浏览器自动化" },
  { id: "web", label: "网页抓取" },
  { id: "data", label: "数据与分析" },
  { id: "custom", label: "自定义" }
];

function parseArgsInput(raw: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  let has = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      has = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (has) {
        out.push(cur);
        cur = "";
        has = false;
      }
      continue;
    }
    cur += ch;
    has = true;
  }
  if (has) out.push(cur);
  return out;
}

function toKvRows(
  record?: Record<string, string>,
  secretKeys?: readonly string[]
): KvDraftRow[] {
  if (!record) return [];
  const secSet = new Set(secretKeys ?? []);
  return Object.entries(record).map(([key, value]) => ({
    key,
    value,
    secret: secSet.has(key) || isSensitiveMcpKey(key) || isMaskedMcpValue(value),
    secretPinned: secSet.has(key) && !isSensitiveMcpKey(key)
  }));
}

function fromKvRows(rows: readonly KvDraftRow[]): {
  record: Record<string, string>;
  secretKeys: string[];
} {
  const record: Record<string, string> = {};
  const secretKeys: string[] = [];
  for (const row of rows) {
    const key = row.key.trim();
    if (!key) continue;
    record[key] = row.value;
    if (row.secret || isSensitiveMcpKey(key)) {
      secretKeys.push(key);
    }
  }
  return { record, secretKeys };
}

/**
 * 组织级推荐 MCP 连接器目录管理视图：支持从内置模板一键预填发布、自定义 env/headers 加密托管与启停管理。
 * @author ding.shichen
 */
export const McpCatalogView: React.FC<{
  client: AdminControlCenterClient;
  canWrite: boolean;
}> = ({ client, canWrite }) => {
  const [items, setItems] = useState<OrgMcpCatalogItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [formOpen, setFormOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [category, setCategory] = useState<McpCatalogCategory>("developer");
  const [transport, setTransport] = useState<"stdio" | "streamable_http" | "sse">("stdio");
  const [command, setCommand] = useState("");
  const [argsInput, setArgsInput] = useState("");
  const [url, setUrl] = useState("");
  const [envRows, setEnvRows] = useState<KvDraftRow[]>([]);
  const [headerRows, setHeaderRows] = useState<KvDraftRow[]>([]);
  const [enabled, setEnabled] = useState(true);
  const [saving, setSaving] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const itemBusy = useBusyGuard();

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await client.listOrgMcpCatalog();
      setItems(list);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const resetForm = () => {
    setFormOpen(false);
    setEditingId(null);
    setName("");
    setDescription("");
    setCategory("developer");
    setTransport("stdio");
    setCommand("");
    setArgsInput("");
    setUrl("");
    setEnvRows([]);
    setHeaderRows([]);
    setEnabled(true);
  };

  const openCreateForm = () => {
    resetForm();
    setFormOpen(true);
  };

  const applyTemplate = (tpl: McpCatalogTemplate) => {
    setEditingId(null);
    setName(tpl.name);
    setDescription(tpl.description);
    setCategory(tpl.category);
    setTransport(tpl.transport);
    setCommand(tpl.command ?? "");
    setArgsInput((tpl.args ?? []).join(" "));
    setUrl(tpl.url ?? "");
    setEnvRows(
      tpl.recommendedEnvKeys.map((hint) => ({
        key: hint.key,
        value: "",
        secret: hint.secret
      }))
    );
    setHeaderRows(
      tpl.recommendedHeaderKeys.map((hint) => ({
        key: hint.key,
        value: "",
        secret: hint.secret
      }))
    );
    setEnabled(true);
    setFormOpen(true);
  };

  const openEditForm = (item: OrgMcpCatalogItem) => {
    setEditingId(item.id);
    setName(item.name);
    setDescription(item.description);
    setCategory(item.category);
    setTransport(item.transport);
    setCommand(item.command ?? "");
    setArgsInput(item.args.join(" "));
    setUrl(item.url ?? "");
    setEnvRows(toKvRows(item.env, item.secretEnvKeys));
    setHeaderRows(toKvRows(item.headers, item.secretHeaderKeys));
    setEnabled(item.enabled);
    setFormOpen(true);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canWrite) return;
    setSaving(true);
    setError(null);
    try {
      const envData = fromKvRows(envRows);
      const headerData = fromKvRows(headerRows);
      await client.upsertOrgMcpCatalogItem({
        id: editingId ?? undefined,
        name: name.trim(),
        description: description.trim(),
        category,
        transport,
        command: transport === "stdio" ? command.trim() : undefined,
        args: transport === "stdio" ? parseArgsInput(argsInput) : [],
        env: transport === "stdio" ? envData.record : {},
        secretEnvKeys: transport === "stdio" ? envData.secretKeys : [],
        url: transport !== "stdio" ? url.trim() : undefined,
        headers: transport !== "stdio" ? headerData.record : {},
        secretHeaderKeys: transport !== "stdio" ? headerData.secretKeys : [],
        enabled
      });
      resetForm();
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleToggleItem = async (item: OrgMcpCatalogItem) => {
    if (!canWrite) return;
    await itemBusy.run(item.id, async () => {
      setError(null);
      try {
        await client.upsertOrgMcpCatalogItem({
          id: item.id,
          name: item.name,
          description: item.description,
          category: item.category,
          transport: item.transport,
          command: item.command ?? undefined,
          args: item.args,
          env: item.env,
          secretEnvKeys: item.secretEnvKeys,
          url: item.url ?? undefined,
          headers: item.headers,
          secretHeaderKeys: item.secretHeaderKeys,
          enabled: !item.enabled
        });
        await load();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    });
  };

  const handleDelete = async (item: OrgMcpCatalogItem) => {
    if (!canWrite) return;
    await itemBusy.run(item.id, async () => {
      setError(null);
      try {
        await client.deleteOrgMcpCatalogItem(item.id);
        setConfirmDeleteId((prev) => (prev === item.id ? null : prev));
        if (editingId === item.id) resetForm();
        await load();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    });
  };

  const activeRows = transport === "stdio" ? envRows : headerRows;
  const setActiveRows = transport === "stdio" ? setEnvRows : setHeaderRows;

  return (
    <div className="space-y-4" data-testid="admin-mcp-catalog-view">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="font-editorial text-xl font-semibold">组织 MCP 目录 Org MCP Catalog</h1>
          <p className="text-xs" style={{ color: "var(--text-secondary)" }}>
            向成员发布经组织审批的推荐 MCP 连接器模板；敏感环境变量与请求头采用 AES-256-GCM 加密托管并仅以掩码回显。
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void load()}
            className="flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs hover:bg-[var(--bg-hover)]"
            style={{ backgroundColor: "var(--bg-elevated)", border: "1px solid var(--border-subtle)" }}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            <span>刷新</span>
          </button>
          {canWrite && (
            <button
              type="button"
              onClick={openCreateForm}
              className="flex items-center gap-1.5 rounded-xl px-3.5 py-1.5 text-xs font-medium text-white"
              style={{ backgroundColor: "var(--accent)" }}
            >
              <Plus className="h-3.5 w-3.5" />
              <span>发布推荐 MCP</span>
            </button>
          )}
        </div>
      </div>

      {error && (
        <div role="alert" className="rounded-xl bg-red-500/10 px-3 py-2 text-xs text-red-500">
          {error}
        </div>
      )}

      {canWrite && formOpen && (
        <PanelCard title={editingId ? "编辑组织推荐 MCP" : "发布组织推荐 MCP"}>
          <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3 text-xs">
            {!editingId && (
              <div className="space-y-1.5 rounded-xl p-2.5" style={{ backgroundColor: "var(--bg-sidebar)" }}>
                <div className="flex items-center gap-1.5 text-[11px] font-medium" style={{ color: "var(--text-secondary)" }}>
                  <Sparkles className="h-3.5 w-3.5" style={{ color: "var(--accent)" }} />
                  <span>从内置常用模板快速预填：</span>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {BUILTIN_MCP_TEMPLATES.map((tpl) => (
                    <button
                      key={tpl.id}
                      type="button"
                      onClick={() => applyTemplate(tpl)}
                      className="rounded-lg px-2.5 py-1 text-[11px] font-medium transition hover:bg-[var(--bg-hover)]"
                      style={{
                        backgroundColor: "var(--bg-elevated)",
                        border: "1px solid var(--border-subtle)"
                      }}
                    >
                      {tpl.name}
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
              <div>
                <label className="mb-1 block font-medium" style={{ color: "var(--text-secondary)" }}>
                  连接器名称
                </label>
                <input
                  type="text"
                  required
                  aria-label="MCP 目录名称"
                  placeholder="例如：Enterprise GitHub"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  className="w-full rounded-xl px-3 py-2 outline-none"
                  style={{ backgroundColor: "var(--bg-composer)", border: "1px solid var(--border-subtle)" }}
                />
              </div>
              <div>
                <label className="mb-1 block font-medium" style={{ color: "var(--text-secondary)" }}>
                  分类
                </label>
                <select
                  aria-label="MCP 目录分类"
                  value={category}
                  onChange={(e) => setCategory(e.target.value as McpCatalogCategory)}
                  className="w-full rounded-xl px-3 py-2 outline-none"
                  style={{ backgroundColor: "var(--bg-composer)", border: "1px solid var(--border-subtle)" }}
                >
                  {CATEGORIES.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.label}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="mb-1 block font-medium" style={{ color: "var(--text-secondary)" }}>
                  传输协议
                </label>
                <select
                  aria-label="MCP 目录传输协议"
                  value={transport}
                  onChange={(e) =>
                    setTransport(e.target.value as "stdio" | "streamable_http" | "sse")
                  }
                  className="w-full rounded-xl px-3 py-2 outline-none"
                  style={{ backgroundColor: "var(--bg-composer)", border: "1px solid var(--border-subtle)" }}
                >
                  <option value="stdio">Stdio (本地子进程)</option>
                  <option value="streamable_http">Streamable HTTP</option>
                  <option value="sse">SSE</option>
                </select>
              </div>
            </div>

            <div>
              <label className="mb-1 block font-medium" style={{ color: "var(--text-secondary)" }}>
                描述说明
              </label>
              <input
                type="text"
                aria-label="MCP 目录描述"
                placeholder="简要说明该连接器提供的能力与接入要求"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                className="w-full rounded-xl px-3 py-2 outline-none"
                style={{ backgroundColor: "var(--bg-composer)", border: "1px solid var(--border-subtle)" }}
              />
            </div>

            {transport === "stdio" ? (
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                <div>
                  <label className="mb-1 block font-medium" style={{ color: "var(--text-secondary)" }}>
                    Command
                  </label>
                  <input
                    type="text"
                    required
                    aria-label="MCP 目录命令"
                    placeholder="npx / uvx / node"
                    value={command}
                    onChange={(e) => setCommand(e.target.value)}
                    className="font-code w-full rounded-xl px-3 py-2 outline-none"
                    style={{ backgroundColor: "var(--bg-composer)", border: "1px solid var(--border-subtle)" }}
                  />
                </div>
                <div>
                  <label className="mb-1 block font-medium" style={{ color: "var(--text-secondary)" }}>
                    Arguments
                  </label>
                  <input
                    type="text"
                    aria-label="MCP 目录参数"
                    placeholder="-y @upstash/context7-mcp"
                    value={argsInput}
                    onChange={(e) => setArgsInput(e.target.value)}
                    className="font-code w-full rounded-xl px-3 py-2 outline-none"
                    style={{ backgroundColor: "var(--bg-composer)", border: "1px solid var(--border-subtle)" }}
                  />
                </div>
              </div>
            ) : (
              <div>
                <label className="mb-1 block font-medium" style={{ color: "var(--text-secondary)" }}>
                  Server URL
                </label>
                <input
                  type="url"
                  required
                  aria-label="MCP 目录 URL"
                  placeholder="https://mcp.example.com/mcp"
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                  className="font-code w-full rounded-xl px-3 py-2 outline-none"
                  style={{ backgroundColor: "var(--bg-composer)", border: "1px solid var(--border-subtle)" }}
                />
              </div>
            )}

            <div className="space-y-2 rounded-xl p-3" style={{ backgroundColor: "var(--bg-sidebar)" }}>
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium">
                  {transport === "stdio" ? "环境变量 (env)" : "HTTP 请求头 (headers)"}
                </span>
                <button
                  type="button"
                  onClick={() =>
                    setActiveRows((prev) => [
                      ...prev,
                      { key: "", value: "", secret: false, secretPinned: false }
                    ])
                  }
                  className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] hover:bg-[var(--bg-hover)]"
                  style={{
                    backgroundColor: "var(--bg-elevated)",
                    border: "1px solid var(--border-subtle)"
                  }}
                >
                  <Plus className="h-3 w-3" />
                  <span>{transport === "stdio" ? "添加环境变量" : "添加请求头"}</span>
                </button>
              </div>
              {activeRows.length === 0 ? (
                <div className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                  暂无键值项（敏感字段保存后将自动 AES-256-GCM 加密并仅掩码回显）。
                </div>
              ) : (
                <div className="space-y-1.5">
                  {activeRows.map((row, idx) => (
                    <div key={idx} className="flex flex-wrap items-center gap-2">
                      <input
                        type="text"
                        aria-label={`键名 ${idx + 1}`}
                        placeholder={transport === "stdio" ? "GITHUB_TOKEN" : "Authorization"}
                        value={row.key}
                        onChange={(e) => {
                          const nextKey = e.target.value;
                          setActiveRows((prev) =>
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
                        className="font-code min-w-[140px] flex-1 rounded-lg px-2.5 py-1.5 outline-none"
                        style={{
                          backgroundColor: "var(--bg-composer)",
                          border: "1px solid var(--border-subtle)"
                        }}
                      />
                      <input
                        type={row.secret && !isMaskedMcpValue(row.value) ? "password" : "text"}
                        aria-label={`键值 ${idx + 1}`}
                        placeholder={row.secret ? "敏感值（可留空由成员填写）" : "值"}
                        value={row.value}
                        onChange={(e) => {
                          const nextVal = e.target.value;
                          setActiveRows((prev) =>
                            prev.map((r, i) => (i === idx ? { ...r, value: nextVal } : r))
                          );
                        }}
                        className="font-code min-w-[180px] flex-[1.5] rounded-lg px-2.5 py-1.5 outline-none"
                        style={{
                          backgroundColor: "var(--bg-composer)",
                          border: "1px solid var(--border-subtle)"
                        }}
                      />
                      <button
                        type="button"
                        title={row.secret ? "标记为敏感凭据" : "标记为普通文本"}
                        aria-label={`切换敏感标记 ${idx + 1}`}
                        onClick={() =>
                          setActiveRows((prev) =>
                            prev.map((r, i) =>
                              i === idx ? { ...r, secret: !r.secret, secretPinned: true } : r
                            )
                          )
                        }
                        className="rounded-lg px-2 py-1.5"
                        style={{
                          backgroundColor: row.secret ? "var(--accent-soft)" : "var(--bg-elevated)",
                          color: row.secret ? "var(--accent)" : "var(--text-muted)",
                          border: "1px solid var(--border-subtle)"
                        }}
                      >
                        <Lock className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        title="删除键值项"
                        aria-label={`删除键值项 ${idx + 1}`}
                        onClick={() =>
                          setActiveRows((prev) => prev.filter((_, i) => i !== idx))
                        }
                        className="rounded-lg p-1.5 hover:bg-red-500/10 hover:text-red-500"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <label className="flex cursor-pointer items-center gap-2">
              <input
                type="checkbox"
                checked={enabled}
                onChange={(e) => setEnabled(e.target.checked)}
              />
              <span>立即向组织成员发布并启用</span>
            </label>

            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={resetForm}
                className="rounded-xl px-3.5 py-1.5 hover:bg-[var(--bg-hover)]"
                style={{ backgroundColor: "var(--bg-elevated)", border: "1px solid var(--border-subtle)" }}
              >
                取消
              </button>
              <button
                type="submit"
                disabled={saving}
                className="rounded-xl px-4 py-1.5 font-medium text-white disabled:opacity-50"
                style={{ backgroundColor: "var(--accent)" }}
              >
                {saving ? "保存中..." : editingId ? "更新目录项" : "发布目录项"}
              </button>
            </div>
          </form>
        </PanelCard>
      )}

      <PanelCard title={`已发布组织 MCP 连接器 (${items.length})`}>
        {items.length === 0 ? (
          <div className="py-6 text-center text-xs" style={{ color: "var(--text-muted)" }}>
            暂无组织推荐 MCP 连接器。{canWrite ? "点击右上角「发布推荐 MCP」或从内置模板一键创建。" : ""}
          </div>
        ) : (
          <div className="space-y-2">
            {items.map((item) => {
              const targetSummary =
                item.transport === "stdio"
                  ? [item.command, ...item.args].filter(Boolean).join(" ")
                  : (item.url ?? "");
              const envCount = Object.keys(item.env).length;
              const headerCount = Object.keys(item.headers).length;
              const rowBusy = itemBusy.isBusy(item.id);
              return (
                <div
                  key={item.id}
                  data-testid={`admin-mcp-catalog-item-${item.id}`}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-2.5 text-xs"
                  style={{ backgroundColor: "var(--bg-sidebar)" }}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold">{item.name}</span>
                      <StatusBadge tone="neutral" label={item.transport} />
                      <StatusBadge tone="neutral" label={item.category} />
                      <StatusBadge tone={item.enabled ? "success" : "neutral"} label={item.enabled ? "已发布" : "已停用"} />
                      {envCount > 0 && <StatusBadge tone="accent" label={`${envCount} env`} />}
                      {headerCount > 0 && <StatusBadge tone="accent" label={`${headerCount} headers`} />}
                    </div>
                    {item.description && (
                      <div className="mt-1 truncate text-[11px]" style={{ color: "var(--text-secondary)" }}>
                        {item.description}
                      </div>
                    )}
                    {targetSummary && (
                      <div className="font-code mt-0.5 truncate text-[11px]" style={{ color: "var(--text-muted)" }}>
                        {targetSummary}
                      </div>
                    )}
                  </div>

                  {canWrite && (
                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        disabled={rowBusy}
                        onClick={() => void handleToggleItem(item)}
                        className="rounded-lg px-2.5 py-1 text-[11px] hover:bg-[var(--bg-hover)] disabled:opacity-50"
                        style={{
                          backgroundColor: "var(--bg-elevated)",
                          border: "1px solid var(--border-subtle)"
                        }}
                      >
                        {item.enabled ? "停用" : "启用"}
                      </button>
                      <button
                        type="button"
                        title="编辑"
                        disabled={rowBusy}
                        aria-label={`编辑 MCP ${item.name}`}
                        onClick={() => openEditForm(item)}
                        className="rounded-lg p-1.5 hover:bg-[var(--bg-hover)] disabled:opacity-50"
                      >
                        <Pencil className="h-3.5 w-3.5" />
                      </button>
                      <InlineConfirmAction
                        confirming={confirmDeleteId === item.id}
                        busy={rowBusy}
                        triggerAriaLabel={`删除 MCP ${item.name}`}
                        triggerIcon={<Trash2 className="h-3.5 w-3.5" />}
                        triggerClassName="rounded-lg bg-red-500/10 p-1.5 text-red-500 hover:bg-red-500/20 disabled:opacity-50"
                        confirmLabel="确认删除"
                        confirmAriaLabel={`确认删除 MCP ${item.name}`}
                        confirmIcon={<Trash2 className="h-3 w-3" />}
                        testId={`mcp-delete-confirm-${item.id}`}
                        onRequestConfirm={() => setConfirmDeleteId(item.id)}
                        onConfirm={() => void handleDelete(item)}
                        onCancel={() => setConfirmDeleteId(null)}
                      />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </PanelCard>
    </div>
  );
};
