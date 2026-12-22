import React, { useState } from "react";
import { Eye, EyeOff, KeyRound, Terminal } from "lucide-react";
import type {
  ControlProviderSummary,
  ControlProviderUpsertInput,
  LlmProviderId
} from "@tracking-harness/protocol";
import { Badge, Button, Input, Select, Switch } from "@tracking-harness/ui/primitives";

const PROVIDER_TYPE_OPTIONS: Array<{
  id: LlmProviderId;
  label: string;
  placeholderUrl: string;
  envPlaceholder: string;
}> = [
  {
    id: "openai",
    label: "OpenAI Completions 协议",
    placeholderUrl: "https://api.openai.com/v1",
    envPlaceholder: "OPENAI_API_KEY"
  },
  {
    id: "openai-responses",
    label: "OpenAI Responses 协议",
    placeholderUrl: "https://api.openai.com/v1",
    envPlaceholder: "OPENAI_API_KEY"
  },
  {
    id: "anthropic",
    label: "Anthropic",
    placeholderUrl: "https://api.anthropic.com",
    envPlaceholder: "ANTHROPIC_API_KEY"
  },
  {
    id: "google-genai",
    label: "Google Gemini 协议",
    placeholderUrl: "https://generativelanguage.googleapis.com",
    envPlaceholder: "GEMINI_API_KEY"
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    placeholderUrl: "https://api.deepseek.com",
    envPlaceholder: "DEEPSEEK_API_KEY"
  },
  {
    id: "mock",
    label: "Mock（离线测试）",
    placeholderUrl: "离线 Mock 无需地址",
    envPlaceholder: ""
  }
];

const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

type CredentialSource = "direct" | "env";

export interface OrgProviderEditorFormProps {
  provider: ControlProviderSummary;
  onSubmit: (patch: Partial<ControlProviderUpsertInput>) => Promise<void>;
  onCancel: () => void;
}

/**
 * 组织级模型供应商编辑表单：支持修改协议类型、显示名称、Base URL、密钥/环境变量切换、启用状态与备注。
 * @author ding.shichen
 */
export const OrgProviderEditorForm: React.FC<OrgProviderEditorFormProps> = ({
  provider,
  onSubmit,
  onCancel
}) => {
  const initialSource: CredentialSource =
    provider.apiKeyEnv && !provider.apiKeyMasked ? "env" : "direct";

  const [type, setType] = useState<LlmProviderId>(provider.type);
  const [name, setName] = useState(provider.name);
  const [baseUrl, setBaseUrl] = useState(provider.baseUrl ?? "");
  const [keySource, setKeySource] = useState<CredentialSource>(initialSource);
  const [apiKey, setApiKey] = useState("");
  const [showApiKey, setShowApiKey] = useState(false);
  const [clearExistingKey, setClearExistingKey] = useState(false);
  const [apiKeyEnv, setApiKeyEnv] = useState(provider.apiKeyEnv ?? "");
  const [remark, setRemark] = useState(provider.remark ?? "");
  const [enabled, setEnabled] = useState(provider.enabled);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const typeMeta =
    PROVIDER_TYPE_OPTIONS.find((item) => item.id === type) ?? PROVIDER_TYPE_OPTIONS[0]!;
  const hasStoredDirectKey = Boolean(provider.apiKeyMasked);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;
    setFormError(null);

    const trimmedName = name.trim();
    if (!trimmedName) {
      setFormError("请输入组织供应商显示名称。");
      return;
    }

    if (type !== "mock") {
      const trimmedBaseUrl = baseUrl.trim();
      if (trimmedBaseUrl) {
        let parsedUrl: URL | null = null;
        try {
          parsedUrl = new URL(trimmedBaseUrl);
        } catch {
          parsedUrl = null;
        }
        if (!parsedUrl || (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:")) {
          setFormError("Base URL 格式不正确，请输入合法的 http:// 或 https:// 地址。");
          return;
        }
      }
    }

    if (type !== "mock" && keySource === "env") {
      const trimmedEnv = apiKeyEnv.trim();
      if (!trimmedEnv) {
        setFormError("请输入中控环境变量名（例如 OPENAI_API_KEY）。");
        return;
      }
      if (!ENV_NAME_PATTERN.test(trimmedEnv)) {
        setFormError("环境变量名仅支持字母、数字和下划线，且不能以数字开头。");
        return;
      }
    }

    const patch: Partial<ControlProviderUpsertInput> = {
      name: trimmedName,
      type,
      enabled,
      remark: remark.trim()
    };

    if (type === "mock") {
      patch.baseUrl = "";
      patch.apiKey = "";
      patch.apiKeyEnv = "";
    } else {
      patch.baseUrl = baseUrl.trim();
      if (keySource === "env") {
        patch.apiKeyEnv = apiKeyEnv.trim();
        patch.apiKey = "";
      } else {
        patch.apiKeyEnv = "";
        const trimmedKey = apiKey.trim();
        if (trimmedKey) {
          patch.apiKey = trimmedKey;
        } else if (clearExistingKey) {
          patch.apiKey = "";
        }
      }
    }

    setSaving(true);
    try {
      await onSubmit(patch);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <form
      data-testid={`admin-edit-provider-form-${provider.id}`}
      onSubmit={(e) => void handleSubmit(e)}
      className="space-y-3.5 text-xs"
    >
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div>
          <label className="mb-1 block text-[11px] text-fg-secondary">协议类型</label>
          <Select
            aria-label="编辑组织供应商协议类型"
            surface="composer"
            controlSize="md"
            fullWidth
            value={type}
            onValueChange={(val) => {
              setType(val as LlmProviderId);
              setFormError(null);
            }}
            options={PROVIDER_TYPE_OPTIONS.map((item) => ({
              value: item.id,
              label: item.label
            }))}
          />
        </div>
        <div>
          <label
            htmlFor={`edit-provider-name-${provider.id}`}
            className="mb-1 block text-[11px] text-fg-secondary"
          >
            供应商显示名
          </label>
          <Input
            id={`edit-provider-name-${provider.id}`}
            type="text"
            aria-label="编辑组织供应商名称"
            surface="composer"
            controlSize="md"
            fullWidth
            placeholder="例如：公司 OpenAI 主线路"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              if (formError) setFormError(null);
            }}
            required
          />
        </div>
      </div>

      {type !== "mock" && (
        <>
          <div>
            <label
              htmlFor={`edit-provider-baseurl-${provider.id}`}
              className="mb-1 block text-[11px] text-fg-secondary"
            >
              Base URL（可选）
            </label>
            <Input
              id={`edit-provider-baseurl-${provider.id}`}
              type="text"
              aria-label="编辑组织供应商 Base URL"
              surface="composer"
              controlSize="md"
              fullWidth
              placeholder={typeMeta.placeholderUrl}
              value={baseUrl}
              onChange={(e) => {
                setBaseUrl(e.target.value);
                if (formError) setFormError(null);
              }}
              className="font-code"
            />
          </div>

          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="text-[11px] text-fg-secondary">
                {keySource === "env"
                  ? "中控环境变量（apiKeyEnv）"
                  : `API Key${hasStoredDirectKey && !clearExistingKey ? "（留空则保留当前密钥）" : ""}`}
              </label>
              <div
                role="radiogroup"
                aria-label="编辑组织供应商凭据来源"
                className="inline-flex rounded-lg border border-subtle bg-sidebar p-0.5 text-[11px]"
              >
                <Button
                  type="button"
                  role="radio"
                  aria-checked={keySource === "direct"}
                  variant="ghost"
                  size="xs"
                  active={keySource === "direct"}
                  onClick={() => {
                    setKeySource("direct");
                    setFormError(null);
                  }}
                  className="gap-1 rounded-md px-2 py-0.5"
                >
                  <KeyRound className="h-3 w-3" />
                  <span>直接填写 API Key</span>
                </Button>
                <Button
                  type="button"
                  role="radio"
                  aria-checked={keySource === "env"}
                  variant="ghost"
                  size="xs"
                  active={keySource === "env"}
                  onClick={() => {
                    setKeySource("env");
                    setClearExistingKey(false);
                    setFormError(null);
                  }}
                  className="gap-1 rounded-md px-2 py-0.5"
                >
                  <Terminal className="h-3 w-3" />
                  <span>环境变量（apiKeyEnv）</span>
                </Button>
              </div>
            </div>

            {keySource === "env" ? (
              <Input
                type="text"
                aria-label="编辑组织供应商 API Key 环境变量"
                surface="composer"
                controlSize="md"
                fullWidth
                placeholder={typeMeta.envPlaceholder || "OPENAI_API_KEY"}
                value={apiKeyEnv}
                onChange={(e) => {
                  setApiKeyEnv(e.target.value);
                  if (formError) setFormError(null);
                }}
                className="font-code"
              />
            ) : (
              <div className="space-y-1.5">
                {hasStoredDirectKey && (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-subtle bg-sidebar px-2.5 py-1.5 text-[11px]">
                    <div className="flex items-center gap-2">
                      <span className="text-fg-secondary">当前密钥：</span>
                      <Badge tone={clearExistingKey ? "neutral" : "accent"} size="xs" mono>
                        {clearExistingKey ? "保存后将清空" : provider.apiKeyMasked}
                      </Badge>
                    </div>
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() => {
                        setClearExistingKey((prev) => !prev);
                        setApiKey("");
                      }}
                      className="px-1.5 py-0.5"
                    >
                      {clearExistingKey ? "撤销清空" : "清空当前密钥"}
                    </Button>
                  </div>
                )}
                <div className="flex items-center gap-1.5">
                  <Input
                    type={showApiKey ? "text" : "password"}
                    aria-label="编辑组织供应商 API Key"
                    autoComplete="new-password"
                    surface="composer"
                    controlSize="md"
                    fullWidth
                    placeholder={
                      hasStoredDirectKey && !clearExistingKey
                        ? "留空保留现有密钥，填写则覆盖更新"
                        : "sk-..."
                    }
                    value={apiKey}
                    onChange={(e) => {
                      setApiKey(e.target.value);
                      if (clearExistingKey && e.target.value.trim()) {
                        setClearExistingKey(false);
                      }
                    }}
                    className="font-code flex-1"
                  />
                  <Button
                    type="button"
                    variant="secondary"
                    size="icon"
                    aria-label={showApiKey ? "隐藏 API Key" : "显示 API Key"}
                    onClick={() => setShowApiKey((v) => !v)}
                  >
                    {showApiKey ? (
                      <EyeOff className="h-3.5 w-3.5" />
                    ) : (
                      <Eye className="h-3.5 w-3.5" />
                    )}
                  </Button>
                </div>
              </div>
            )}
          </div>
        </>
      )}

      <div>
        <label
          htmlFor={`edit-provider-remark-${provider.id}`}
          className="mb-1 block text-[11px] text-fg-secondary"
        >
          备注（可选）
        </label>
        <Input
          id={`edit-provider-remark-${provider.id}`}
          type="text"
          aria-label="编辑组织供应商备注"
          surface="composer"
          controlSize="md"
          fullWidth
          placeholder="说明用途、代理线路或限额备注"
          value={remark}
          onChange={(e) => setRemark(e.target.value)}
        />
      </div>

      <div className="flex items-center justify-between gap-3 rounded-xl border border-subtle bg-sidebar px-3 py-2">
        <div className="min-w-0">
          <div className="font-medium text-fg">启用该供应商</div>
          <div className="text-[11px] text-fg-muted">
            停用后其下模型将从工作台与中控路由目录中隐藏
          </div>
        </div>
        <Switch
          aria-label="启用组织供应商"
          checked={enabled}
          onCheckedChange={setEnabled}
        />
      </div>

      {formError && (
        <div role="alert" className="rounded-lg bg-danger/10 px-2.5 py-1.5 text-[11px] text-danger">
          {formError}
        </div>
      )}

      <div className="flex justify-end gap-2 pt-1">
        <Button type="button" variant="secondary" size="md" onClick={onCancel} disabled={saving}>
          取消
        </Button>
        <Button type="submit" variant="primary" size="md" disabled={saving}>
          {saving ? "保存中..." : "保存修改"}
        </Button>
      </div>
    </form>
  );
};
