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
import { Button, Input, Select, Switch } from "@tracking-harness/ui/primitives";
import { formatMcpCategoryLabel, formatMcpTransportLabel } from "../utils/labels.js";
import { AdminModal, InlineConfirmAction, PanelCard, StatusBadge, useBusyGuard } from "./AdminPrimitives.js";
import { useAdminToast } from "./AdminToast.js";

interface KvDraftRow {
  id: string;
  key: string;
  value: string;
  secret: boolean;
  secretPinned?: boolean;
}

let kvRowSeq = 0;
function nextKvRowId(): string {
  kvRowSeq += 1;
  return `mcp-kv-${kvRowSeq}`;
}

function isValidHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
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
    id: nextKvRowId(),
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
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const toast = useAdminToast();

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
      setLoaded(true);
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
    setFormError(null);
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
        id: nextKvRowId(),
        key: hint.key,
        value: "",
        secret: hint.secret
      }))
    );
    setHeaderRows(
      tpl.recommendedHeaderKeys.map((hint) => ({
        id: nextKvRowId(),
        key: hint.key,
        value: "",
        secret: hint.secret
      }))
    );
    setEnabled(true);
    setFormError(null);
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
    setFormError(null);
    setFormOpen(true);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canWrite || saving) return;
    setError(null);
    setFormError(null);
    const savedName = name.trim();
    if (!savedName) {
      setFormError("请输入有效的连接器名称（不能仅为空格）。");
      return;
    }
    if (transport === "stdio") {
      if (!command.trim()) {
        setFormError("请输入启动命令。");
        return;
      }
    } else {
      const trimmedUrl = url.trim();
      if (!trimmedUrl || !isValidHttpUrl(trimmedUrl)) {
        setFormError("请输入合法的 http:// 或 https:// 服务 URL。");
        return;
      }
    }
    setSaving(true);
    const isEdit = Boolean(editingId);
    try {
      const envData = fromKvRows(envRows);
      const headerData = fromKvRows(headerRows);
      await client.upsertOrgMcpCatalogItem({
        id: editingId ?? undefined,
        name: savedName,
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
      toast.success(isEdit ? `已更新 MCP 模板「${savedName}」` : `已添加 MCP 模板「${savedName}」`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setFormError(msg);
      toast.error(msg);
    } finally {
      setSaving(false);
    }
  };

  const handleToggleItem = async (item: OrgMcpCatalogItem) => {
    if (!canWrite) return;
    await itemBusy.run(item.id, async () => {
      setError(null);
      try {
        const nextEnabled = !item.enabled;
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
          enabled: nextEnabled
        });
        await load();
        toast.success(`已${nextEnabled ? "启用" : "停用"} MCP 模板「${item.name}」`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        toast.error(msg);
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
        toast.success(`已删除 MCP 模板「${item.name}」`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        toast.error(msg);
      }
    });
  };

  const activeRows = transport === "stdio" ? envRows : headerRows;
  const setActiveRows = transport === "stdio" ? setEnvRows : setHeaderRows;

  return (
    <div className="space-y-4" data-testid="admin-mcp-catalog-view">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="font-editorial text-xl font-semibold">组织 MCP 目录</h1>
        <div className="flex items-center gap-2">
          <Button
            variant="secondary"
            size="md"
            onClick={() => void load()}
            className="px-3 py-1.5 font-normal"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            <span>刷新</span>
          </Button>
          {canWrite && (
            <Button
              variant="primary"
              size="md"
              onClick={openCreateForm}
              className="py-1.5"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>发布推荐 MCP</span>
            </Button>
          )}
        </div>
      </div>

      {error && (
        <div role="alert" className="rounded-xl bg-danger/10 px-3 py-2 text-xs text-danger">
          {error}
        </div>
      )}

      <AdminModal
        open={canWrite && formOpen}
        title={editingId ? "编辑组织推荐 MCP" : "发布组织推荐 MCP"}
        onClose={resetForm}
        maxWidthClass="max-w-2xl"
        data-testid="admin-mcp-catalog-modal"
      >
        <form onSubmit={(e) => void handleSubmit(e)} noValidate className="space-y-3 text-xs">
          {!editingId && (
            <div className="space-y-1.5 rounded-xl bg-sidebar p-2.5">
              <div className="flex items-center gap-1.5 text-[11px] font-medium text-fg-secondary">
                <Sparkles className="h-3.5 w-3.5 text-accent" />
                <span>从内置常用模板快速预填：</span>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {BUILTIN_MCP_TEMPLATES.map((tpl) => (
                  <Button
                    key={tpl.id}
                    type="button"
                    variant="secondary"
                    size="xs"
                    onClick={() => applyTemplate(tpl)}
                    className="px-2.5"
                  >
                    {tpl.name}
                  </Button>
                ))}
              </div>
            </div>
          )}

          <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
            <div>
              <label className="mb-1 block font-medium text-fg-secondary">
                连接器名称
              </label>
              <Input
                type="text"
                required
                surface="composer"
                controlSize="md"
                fullWidth
                aria-label="MCP 目录名称"
                placeholder="例如：企业 GitHub"
                value={name}
                onChange={(e) => {
                  setName(e.target.value);
                  if (formError) setFormError(null);
                }}
              />
            </div>
            <div>
              <label className="mb-1 block font-medium text-fg-secondary">
                分类
              </label>
              <Select
                aria-label="MCP 目录分类"
                surface="composer"
                controlSize="md"
                fullWidth
                value={category}
                onValueChange={(val) => setCategory(val as McpCatalogCategory)}
                options={CATEGORIES.map((c) => ({ value: c.id, label: c.label }))}
              />
            </div>
            <div>
              <label className="mb-1 block font-medium text-fg-secondary">
                传输协议
              </label>
              <Select
                aria-label="MCP 目录传输协议"
                surface="composer"
                controlSize="md"
                fullWidth
                value={transport}
                onValueChange={(val) => {
                  setTransport(val as "stdio" | "streamable_http" | "sse");
                  if (formError) setFormError(null);
                }}
                options={[
                  { value: "stdio", label: "Stdio（本地子进程）" },
                  { value: "streamable_http", label: "Streamable HTTP" },
                  { value: "sse", label: "SSE" }
                ]}
              />
            </div>
          </div>

          <div>
            <label className="mb-1 block font-medium text-fg-secondary">
              描述说明
            </label>
            <Input
              type="text"
              surface="composer"
              controlSize="md"
              fullWidth
              aria-label="MCP 目录描述"
              placeholder="简要说明该连接器提供的能力与接入要求"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          </div>

          {transport === "stdio" ? (
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              <div>
                <label className="mb-1 block font-medium text-fg-secondary">
                  启动命令
                </label>
                <Input
                  type="text"
                  required
                  surface="composer"
                  controlSize="md"
                  fullWidth
                  aria-label="MCP 目录命令"
                  placeholder="npx / uvx / node"
                  value={command}
                  onChange={(e) => {
                    setCommand(e.target.value);
                    if (formError) setFormError(null);
                  }}
                  className="font-code"
                />
              </div>
              <div>
                <label className="mb-1 block font-medium text-fg-secondary">
                  启动参数
                </label>
                <Input
                  type="text"
                  surface="composer"
                  controlSize="md"
                  fullWidth
                  aria-label="MCP 目录参数"
                  placeholder="-y @upstash/context7-mcp"
                  value={argsInput}
                  onChange={(e) => setArgsInput(e.target.value)}
                  className="font-code"
                />
              </div>
            </div>
          ) : (
            <div>
              <label className="mb-1 block font-medium text-fg-secondary">
                服务 URL
              </label>
              <Input
                type="url"
                required
                surface="composer"
                controlSize="md"
                fullWidth
                aria-label="MCP 目录 URL"
                placeholder="https://mcp.example.com/mcp"
                value={url}
                onChange={(e) => {
                  setUrl(e.target.value);
                  if (formError) setFormError(null);
                }}
                className="font-code"
              />
            </div>
          )}

          <div className="space-y-2 rounded-xl bg-sidebar p-3">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium">
                {transport === "stdio" ? "环境变量" : "HTTP 请求头"}
              </span>
              <Button
                type="button"
                variant="secondary"
                size="xs"
                onClick={() =>
                  setActiveRows((prev) => [
                    ...prev,
                    { id: nextKvRowId(), key: "", value: "", secret: false, secretPinned: false }
                  ])
                }
                className="gap-1 font-normal"
              >
                <Plus className="h-3 w-3" />
                <span>{transport === "stdio" ? "添加环境变量" : "添加请求头"}</span>
              </Button>
            </div>
            {activeRows.length === 0 ? (
              <div className="text-[11px] text-fg-muted">
                暂无键值项。
              </div>
            ) : (
              <div className="space-y-1.5">
                {activeRows.map((row, idx) => (
                  <div
                    key={row.id}
                    data-row-id={row.id}
                    className="flex flex-wrap items-center gap-2"
                  >
                    <Input
                      type="text"
                      surface="composer"
                      controlSize="sm"
                      aria-label={`键名 ${idx + 1}`}
                      placeholder={transport === "stdio" ? "GITHUB_TOKEN" : "Authorization"}
                      value={row.key}
                      onChange={(e) => {
                        const nextKey = e.target.value;
                        setActiveRows((prev) =>
                          prev.map((r) =>
                            r.id === row.id
                              ? {
                                  ...r,
                                  key: nextKey,
                                  secret: r.secretPinned ? r.secret : isSensitiveMcpKey(nextKey)
                                }
                              : r
                          )
                        );
                      }}
                      className="font-code min-w-[140px] flex-1"
                    />
                    <Input
                      type={row.secret && !isMaskedMcpValue(row.value) ? "password" : "text"}
                      surface="composer"
                      controlSize="sm"
                      aria-label={`键值 ${idx + 1}`}
                      placeholder={row.secret ? "敏感值（可留空由成员填写）" : "值"}
                      value={row.value}
                      onChange={(e) => {
                        const nextVal = e.target.value;
                        setActiveRows((prev) =>
                          prev.map((r) => (r.id === row.id ? { ...r, value: nextVal } : r))
                        );
                      }}
                      className="font-code min-w-[180px] flex-[1.5]"
                    />
                    <Button
                      type="button"
                      variant={row.secret ? "soft" : "secondary"}
                      size="icon"
                      aria-pressed={row.secret}
                      title={row.secret ? "标记为敏感凭据" : "标记为普通文本"}
                      aria-label={`切换敏感标记 ${idx + 1}`}
                      onClick={() =>
                        setActiveRows((prev) =>
                          prev.map((r) =>
                            r.id === row.id
                              ? { ...r, secret: !r.secret, secretPinned: true }
                              : r
                          )
                        )
                      }
                    >
                      <Lock className="h-3.5 w-3.5" />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      title="删除键值项"
                      aria-label={`删除键值项 ${idx + 1}`}
                      onClick={() =>
                        setActiveRows((prev) => prev.filter((r) => r.id !== row.id))
                      }
                      className="hover:bg-danger/10 hover:text-danger"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="flex items-center justify-between gap-3 rounded-xl border border-subtle bg-sidebar px-3 py-2">
            <span className="font-medium text-fg">立即向组织成员发布并启用</span>
            <Switch
              aria-label="立即向组织成员发布并启用"
              checked={enabled}
              onCheckedChange={setEnabled}
            />
          </div>

          {formError && (
            <div
              role="alert"
              data-testid="admin-mcp-catalog-form-error"
              className="rounded-lg bg-danger/10 px-2.5 py-1.5 text-[11px] text-danger"
            >
              {formError}
            </div>
          )}

          <div className="flex justify-end gap-2 border-t border-subtle pt-3">
            <Button type="button" variant="secondary" size="md" onClick={resetForm} className="py-1.5 font-normal">
              取消
            </Button>
            <Button type="submit" variant="primary" size="md" disabled={saving} className="px-4 py-1.5">
              {saving ? "保存中..." : editingId ? "更新目录项" : "发布目录项"}
            </Button>
          </div>
        </form>
      </AdminModal>

      <PanelCard title={loaded ? `已发布组织 MCP 连接器 (${items.length})` : "已发布组织 MCP 连接器"}>
        {!loaded && loading ? (
          <div
            data-testid="admin-mcp-catalog-loading"
            className="py-6 text-center text-xs text-fg-muted"
          >
            正在加载组织 MCP 目录...
          </div>
        ) : items.length === 0 ? (
          <div className="py-6 text-center text-xs text-fg-muted">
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
              const metaParts = [
                formatMcpTransportLabel(item.transport),
                formatMcpCategoryLabel(item.category),
                envCount > 0 ? `${envCount} 个环境变量` : null,
                headerCount > 0 ? `${headerCount} 个请求头` : null
              ].filter(Boolean);
              return (
                <div
                  key={item.id}
                  data-testid={`admin-mcp-catalog-item-${item.id}`}
                  className={`flex items-center justify-between gap-3 rounded-xl bg-sidebar px-3 py-2.5 text-xs ${
                    item.enabled ? "" : "opacity-70"
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold text-fg">{item.name}</span>
                      <StatusBadge
                        tone={item.enabled ? "success" : "neutral"}
                        label={item.enabled ? "已发布" : "已停用"}
                      />
                    </div>
                    <div
                      data-testid={`admin-mcp-catalog-meta-${item.id}`}
                      className="mt-0.5 truncate text-[11px] text-fg-muted"
                    >
                      {metaParts.join(" · ")}
                    </div>
                    {item.description && (
                      <div className="mt-1 truncate text-[11px] text-fg-secondary">
                        {item.description}
                      </div>
                    )}
                    {targetSummary && (
                      <div className="font-code mt-0.5 truncate text-[11px] text-fg-muted">
                        {targetSummary}
                      </div>
                    )}
                  </div>

                  {canWrite && (
                    <div className="flex shrink-0 items-center gap-1.5 whitespace-nowrap">
                      <Button
                        type="button"
                        variant="secondary"
                        size="xs"
                        disabled={rowBusy}
                        onClick={() => void handleToggleItem(item)}
                        className="whitespace-nowrap px-2.5 font-normal"
                      >
                        {item.enabled ? "停用" : "启用"}
                      </Button>
                      <Button
                        type="button"
                        variant="rowAction"
                        size="icon"
                        title="编辑"
                        disabled={rowBusy}
                        aria-label={`编辑 MCP ${item.name}`}
                        onClick={() => openEditForm(item)}
                      >
                        <Pencil className="h-3.5 w-3.5" />
                      </Button>
                      <InlineConfirmAction
                        confirming={confirmDeleteId === item.id}
                        busy={rowBusy}
                        triggerAriaLabel={`删除 MCP ${item.name}`}
                        triggerIcon={<Trash2 className="h-3.5 w-3.5" />}
                        triggerClassName="rounded-lg bg-danger/10 p-1.5 text-danger hover:bg-danger/20 disabled:opacity-50"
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
