import React from "react";
import { Eye, EyeOff, KeyRound, Terminal } from "lucide-react";
import type { LlmProviderId, ProviderConfig } from "@tracking-harness/protocol";

export type ProviderKeySource = "direct" | "env";

const ENV_VAR_PLACEHOLDERS: Record<LlmProviderId, string> = {
  openai: "OPENAI_API_KEY",
  "openai-responses": "OPENAI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
  "google-genai": "GEMINI_API_KEY",
  deepseek: "DEEPSEEK_API_KEY",
  mock: ""
};

const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * 校验并生成本地供应商凭据字段，确保选择环境变量模式时不向本机 SQLite 写入明文密钥。
 * @author ding.shichen
 */
export function resolveProviderCredentialsPayload(input: {
  providerType: LlmProviderId;
  keySource: ProviderKeySource;
  apiKey: string;
  apiKeyEnv: string;
  existing?: ProviderConfig;
  clearExistingKey?: boolean;
}): { apiKey?: string; apiKeyEnv?: string } {
  if (input.providerType === "mock") {
    return { apiKey: undefined, apiKeyEnv: undefined };
  }

  if (input.keySource === "env") {
    const trimmedEnv = input.apiKeyEnv.trim();
    if (!trimmedEnv) {
      throw new Error("请输入环境变量名（例如 OPENAI_API_KEY）。");
    }
    if (!ENV_NAME_PATTERN.test(trimmedEnv)) {
      throw new Error("环境变量名仅支持字母、数字和下划线，且不能以数字开头。");
    }
    return {
      apiKey: undefined,
      apiKeyEnv: trimmedEnv
    };
  }

  const trimmedKey = input.apiKey.trim();
  const existingDirectKey =
    !input.clearExistingKey && input.existing && !input.existing.apiKeyEnv
      ? input.existing.apiKey
      : undefined;
  return {
    apiKey: trimmedKey || existingDirectKey || undefined,
    apiKeyEnv: undefined
  };
}

export interface ProviderKeySourceFieldProps {
  providerType: LlmProviderId;
  keySource: ProviderKeySource;
  onKeySourceChange: (source: ProviderKeySource) => void;
  apiKey: string;
  onApiKeyChange: (value: string) => void;
  showApiKey: boolean;
  onToggleShowApiKey: () => void;
  apiKeyEnv: string;
  onApiKeyEnvChange: (value: string) => void;
  isEditing?: boolean;
  hasExistingDirectKey?: boolean;
  clearExistingKey?: boolean;
  onToggleClearExistingKey?: () => void;
  apiKeyAriaLabel: string;
  apiKeyEnvAriaLabel: string;
  keySourceGroupAriaLabel?: string;
}

/**
 * 本地自定义供应商密钥来源切换输入区：支持「直接填写 API Key」与「环境变量名 apiKeyEnv」两种模式，
 * 用于在 Desktop 与通用本地模式中避免本机 SQLite 落盘明文密钥。
 * @author ding.shichen
 */
export const ProviderKeySourceField: React.FC<ProviderKeySourceFieldProps> = ({
  providerType,
  keySource,
  onKeySourceChange,
  apiKey,
  onApiKeyChange,
  showApiKey,
  onToggleShowApiKey,
  apiKeyEnv,
  onApiKeyEnvChange,
  isEditing = false,
  hasExistingDirectKey = false,
  clearExistingKey = false,
  onToggleClearExistingKey,
  apiKeyAriaLabel,
  apiKeyEnvAriaLabel,
  keySourceGroupAriaLabel = "API Key 来源"
}) => {
  const envPlaceholder = ENV_VAR_PLACEHOLDERS[providerType] || "API_KEY";

  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <label className="text-[11px] text-fg-secondary">
            {keySource === "env"
              ? "环境变量（apiKeyEnv）"
              : `API Key${
                  isEditing && hasExistingDirectKey
                    ? clearExistingKey
                      ? "（保存后将清空当前密钥）"
                      : "（留空则保留当前密钥）"
                    : ""
                }`}
          </label>
          {keySource === "direct" && isEditing && hasExistingDirectKey && onToggleClearExistingKey && (
            <button
              type="button"
              onClick={onToggleClearExistingKey}
              className="text-[11px] font-medium text-fg-muted hover:text-fg"
            >
              {clearExistingKey ? "撤销清空" : "清空密钥"}
            </button>
          )}
        </div>
        <div
          role="radiogroup"
          aria-label={keySourceGroupAriaLabel}
          className="inline-flex rounded-lg p-0.5 text-[11px] bg-elevated border border-subtle"
        >
          <button
            type="button"
            role="radio"
            aria-checked={keySource === "direct"}
            onClick={() => onKeySourceChange("direct")}
            className={`flex items-center gap-1 rounded-md px-2 py-0.5 font-medium transition ${keySource === "direct" ? "bg-active" : "bg-transparent"} ${keySource === "direct" ? "text-fg" : "text-fg-muted"}`}
          >
            <KeyRound className="h-3 w-3" />
            <span>直接填写 API Key</span>
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={keySource === "env"}
            onClick={() => onKeySourceChange("env")}
            className={`flex items-center gap-1 rounded-md px-2 py-0.5 font-medium transition ${keySource === "env" ? "bg-active" : "bg-transparent"} ${keySource === "env" ? "text-fg" : "text-fg-muted"}`}
          >
            <Terminal className="h-3 w-3" />
            <span>环境变量（apiKeyEnv）</span>
          </button>
        </div>
      </div>

      {keySource === "env" ? (
        <input
          type="text"
          aria-label={apiKeyEnvAriaLabel}
          placeholder={envPlaceholder}
          value={apiKeyEnv}
          onChange={(e) => onApiKeyEnvChange(e.target.value)}
          className="font-code w-full rounded-lg px-2.5 py-1.5 outline-none bg-elevated"
        />
      ) : (
        <div className="flex items-center gap-1.5">
          <input
            type={showApiKey ? "text" : "password"}
            aria-label={apiKeyAriaLabel}
            placeholder="sk-..."
            value={apiKey}
            onChange={(e) => onApiKeyChange(e.target.value)}
            className="font-code flex-1 rounded-lg px-2.5 py-1.5 outline-none bg-elevated"
          />
          <button
            type="button"
            aria-label={showApiKey ? "隐藏 API Key" : "显示 API Key"}
            onClick={onToggleShowApiKey}
            className="rounded-lg p-1.5 hover:bg-hover bg-elevated"
          >
            {showApiKey ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
          </button>
        </div>
      )}
    </div>
  );
};
