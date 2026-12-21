import React from "react";
import { Film, Image, Mic, Sparkles, Type, Video, Volume2 } from "lucide-react";
import {
  MODEL_MODALITY_LABELS,
  formatContextWindowTokens,
  resolveModelInputModalities,
  resolveModelOutputModalities,
  type ModelModality,
  type ReasoningEffort
} from "@tracking-harness/protocol";
import { formatReasoningEffortLabel } from "../utils/labels.js";

const INPUT_MODALITY_ICONS: Record<ModelModality, React.ComponentType<{ className?: string }>> = {
  text: Type,
  image: Image,
  audio: Mic,
  video: Video
};

const OUTPUT_MODALITY_ICONS: Record<ModelModality, React.ComponentType<{ className?: string }>> = {
  text: Type,
  image: Image,
  audio: Volume2,
  video: Film
};

function formatModalityListText(modalities: readonly ModelModality[]): string {
  return modalities.map((m) => MODEL_MODALITY_LABELS[m]).join("、");
}

export interface ModelSpecSummaryProps {
  inputModalities?: readonly unknown[] | null;
  outputModalities?: readonly unknown[] | null;
  supportsVision?: boolean | null;
  supportsImageGeneration?: boolean | null;
  supportsVideoGeneration?: boolean | null;
  supportsReasoning?: boolean | null;
  supportedReasoningEfforts?: readonly ReasoningEffort[] | null;
  defaultReasoningEffort?: ReasoningEffort | null;
  contextWindowTokens?: number | null;
  maxOutputTokens?: number | null;
  pricingText?: string | null;
  extraText?: string | null;
  /** 所在容器表面：白卡（bg-elevated）用 "card"（胶囊取 bg-sidebar + 细边框），灰底行（bg-sidebar）用 "inset"（胶囊取 bg-elevated + 细边框）。 */
  surface?: "card" | "inset";
}

/**
 * 紧凑呈现模型输入/输出模态图标、推理能力与上下文窗口摘要，悬停显示完整中文能力说明。
 * @author ding.shichen
 */
export const ModelSpecSummary: React.FC<ModelSpecSummaryProps> = ({
  inputModalities,
  outputModalities,
  supportsVision,
  supportsImageGeneration,
  supportsVideoGeneration,
  supportsReasoning,
  supportedReasoningEfforts,
  defaultReasoningEffort,
  contextWindowTokens,
  maxOutputTokens,
  pricingText,
  extraText,
  surface = "card"
}) => {
  const modalityPillSurfaceClass =
    surface === "inset"
      ? "border border-subtle bg-elevated"
      : "border border-subtle bg-sidebar";
  const inputs = resolveModelInputModalities({ inputModalities, supportsVision });
  const outputs = resolveModelOutputModalities({
    outputModalities,
    supportsImageGeneration,
    supportsVideoGeneration
  });

  const inputTitle = `输入模态：${formatModalityListText(inputs)}`;
  const outputTitle = `输出模态：${formatModalityListText(outputs)}`;

  const efforts = supportedReasoningEfforts ?? [];
  const effortLabel = defaultReasoningEffort
    ? formatReasoningEffortLabel(defaultReasoningEffort)
    : null;
  const reasoningTitle = supportsReasoning
    ? [
        "支持深度推理",
        efforts.length > 0
          ? `支持档位：${efforts.map((e) => formatReasoningEffortLabel(e)).join(" / ")}`
          : null,
        effortLabel ? `默认思考强度：${effortLabel}` : null
      ]
        .filter(Boolean)
        .join(" · ")
    : undefined;

  const contextTitle =
    contextWindowTokens || maxOutputTokens
      ? [
          contextWindowTokens
            ? `上下文窗口：${contextWindowTokens.toLocaleString("zh-CN")} Token`
            : null,
          maxOutputTokens ? `最大输出：${maxOutputTokens.toLocaleString("zh-CN")} Token` : null
        ]
          .filter(Boolean)
          .join(" · ")
      : undefined;

  return (
    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] text-fg-secondary">
      <span
        title={inputTitle}
        aria-label={inputTitle}
        className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-fg-secondary ${modalityPillSurfaceClass}`}
      >
        <span className="text-[10px] text-fg-muted">输入</span>
        {inputs.map((mod) => {
          const Icon = INPUT_MODALITY_ICONS[mod];
          return (
            <span
              key={`in-${mod}`}
              title={`输入支持${MODEL_MODALITY_LABELS[mod]}`}
              className="inline-flex items-center"
            >
              <Icon className="h-3 w-3" aria-hidden="true" />
            </span>
          );
        })}
      </span>

      <span
        title={outputTitle}
        aria-label={outputTitle}
        className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-fg-secondary ${modalityPillSurfaceClass}`}
      >
        <span className="text-[10px] text-fg-muted">输出</span>
        {outputs.map((mod) => {
          const Icon = OUTPUT_MODALITY_ICONS[mod];
          return (
            <span
              key={`out-${mod}`}
              title={`输出支持${MODEL_MODALITY_LABELS[mod]}`}
              className="inline-flex items-center"
            >
              <Icon className="h-3 w-3" aria-hidden="true" />
            </span>
          );
        })}
      </span>

      {supportsReasoning && (
        <span
          title={reasoningTitle}
          aria-label={reasoningTitle}
          className="inline-flex items-center gap-1 rounded-md bg-accent-soft px-1.5 py-0.5 text-accent"
        >
          <Sparkles className="h-3 w-3 shrink-0" aria-hidden="true" />
          <span>{effortLabel ? `推理 · ${effortLabel}` : "推理"}</span>
        </span>
      )}

      {(contextWindowTokens || maxOutputTokens) && (
        <span title={contextTitle} className="font-code text-fg-secondary">
          {contextWindowTokens ? `${formatContextWindowTokens(contextWindowTokens)} 上下文` : "—"}
          {maxOutputTokens ? ` / ${formatContextWindowTokens(maxOutputTokens)} 输出` : ""}
        </span>
      )}

      {pricingText && <span className="font-code text-fg-muted">{pricingText}</span>}
      {extraText && <span className="text-fg-muted">{extraText}</span>}
    </div>
  );
};
