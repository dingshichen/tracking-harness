import React from "react";
import type {
  AdminBotHealthIssue,
  AdminBotRuntimeSummary,
  AdminBotStatus,
  BotAvatar
} from "@tracking-harness/protocol";

export type BotWorkMood = "working" | "thinking" | "attention" | "error" | "idle" | "offline";

export interface BotMoodMeta {
  mood: BotWorkMood;
  label: string;
  bubbleText: string;
  badgeTone: "accent" | "warn" | "danger" | "success" | "neutral";
}

const VALID_TONES = new Set(["terracotta", "ocean", "sage", "amber", "plum", "slate"]);

function hashString(seed: string): number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h >>> 0);
}

/**
 * 根据 Bot 治理状态、健康标记与运行态摘要，推导拟人化员工当前工作姿态。
 * @author ding.shichen
 */
export function resolveBotWorkMood(input: {
  status: AdminBotStatus;
  healthIssue?: AdminBotHealthIssue | null;
  runtime?: AdminBotRuntimeSummary | null;
}): BotWorkMood {
  if (input.status === "disabled") return "offline";
  const rt = input.runtime;
  if (
    input.healthIssue === "error" ||
    input.healthIssue === "offline" ||
    (rt &&
      (rt.errorTicketCount > 0 ||
        rt.failedEffectCount > 0 ||
        rt.droppedOutboxCount > 0 ||
        rt.sandboxStatus === "error"))
  ) {
    return "error";
  }
  if (rt && rt.attentionTicketCount > 0) {
    return "attention";
  }
  if (rt && (rt.workingTicketCount > 0 || rt.queuedTicketCount > 0)) {
    return "working";
  }
  if (rt && rt.routerRunning) {
    return "thinking";
  }
  if (rt && rt.isWorking) {
    return "working";
  }
  return "idle";
}

/**
 * 生成拟人化状态文案与头顶对话气泡内容。
 * @author ding.shichen
 */
export function resolveBotMoodMeta(input: {
  status: AdminBotStatus;
  healthIssue?: AdminBotHealthIssue | null;
  runtime?: AdminBotRuntimeSummary | null;
}): BotMoodMeta {
  const mood = resolveBotWorkMood(input);
  const rt = input.runtime;
  const taskTitle = rt?.currentTaskTitle?.trim();

  switch (mood) {
    case "offline":
      return {
        mood,
        label: "已下班",
        bubbleText: "已停用 · 离开工位",
        badgeTone: "neutral"
      };
    case "error":
      return {
        mood,
        label: input.healthIssue === "offline" ? "掉线异常" : "遇到异常",
        bubbleText: taskTitle
          ? `任务受阻：${taskTitle}`
          : rt?.lastError
            ? `运行告警：${rt.lastError}`
            : "电脑冒烟了，等待排查",
        badgeTone: "danger"
      };
    case "attention":
      return {
        mood,
        label: "举手待确认",
        bubbleText: taskTitle ? `等你回复：${taskTitle}` : "有事项需要你回答或验收",
        badgeTone: "warn"
      };
    case "working":
      return {
        mood,
        label: "专注工作中",
        bubbleText: taskTitle
          ? `正在处理：${taskTitle}`
          : rt && rt.workingTicketCount > 0
            ? `正在并行处理 ${rt.workingTicketCount} 项任务`
            : "键盘敲击中，正在推进任务",
        badgeTone: "accent"
      };
    case "thinking":
      return {
        mood,
        label: "思考排期中",
        bubbleText: taskTitle ? `正在评估：${taskTitle}` : "正在阅读上下文并规划方案",
        badgeTone: "accent"
      };
    case "idle":
    default:
      return {
        mood: "idle",
        label: "在岗待命",
        bubbleText:
          rt && (rt.completedTicketCount ?? 0) > 0
            ? `喝杯咖啡，已累计完成 ${rt.completedTicketCount} 件事`
            : "在岗待命，随时可以派活",
        badgeTone: "success"
      };
  }
}

interface CharacterTraits {
  shirtColorVar: string;
  accentBgVar: string;
  skinVar: string;
  hairVar: string;
  hairStyle: 0 | 1 | 2 | 3;
  accessory: "none" | "glasses" | "headphones";
  deskItem: "plant" | "lamp" | "books";
  uploadedAvatarUrl: string | null;
}

function resolveCharacterTraits(botId: string, avatar?: BotAvatar | null): CharacterTraits {
  const hash = hashString(botId || "bot");
  const tonePalette = ["terracotta", "ocean", "sage", "amber", "plum", "slate"] as const;
  const colorKey =
    avatar?.kind === "preset" && VALID_TONES.has(avatar.color)
      ? avatar.color
      : tonePalette[hash % tonePalette.length]!;

  const skinIdx = (hash >>> 3) % 3;
  const hairIdx = (hash >>> 5) % 4;
  const hairStyle = ((hash >>> 7) % 4) as 0 | 1 | 2 | 3;
  const accRoll = (hash >>> 9) % 3;
  const accessory: CharacterTraits["accessory"] =
    accRoll === 0 ? "glasses" : accRoll === 1 ? "headphones" : "none";
  const deskRoll = (hash >>> 11) % 3;
  const deskItem: CharacterTraits["deskItem"] =
    deskRoll === 0 ? "plant" : deskRoll === 1 ? "lamp" : "books";

  const uploadedAvatarUrl =
    avatar?.kind === "upload" && typeof avatar.url === "string" && avatar.url.trim()
      ? avatar.url.trim()
      : null;

  return {
    shirtColorVar: `var(--bot-avatar-${colorKey}-swatch)`,
    accentBgVar: `var(--bot-avatar-${colorKey}-bg)`,
    skinVar: `var(--desk-skin-${skinIdx})`,
    hairVar: `var(--desk-hair-${hairIdx})`,
    hairStyle,
    accessory,
    deskItem,
    uploadedAvatarUrl
  };
}

/**
 * 温暖扁平矢量风格的拟人化 Bot 员工工位插画组件（支持深浅色主题语义变量与 6 种实时工作姿态动效）。
 * @author ding.shichen
 */
export const BotEmployeeDesk: React.FC<{
  botId: string;
  botName: string;
  avatar?: BotAvatar | null;
  status: AdminBotStatus;
  healthIssue?: AdminBotHealthIssue | null;
  runtime?: AdminBotRuntimeSummary | null;
  variant?: "card" | "hero";
  showBubble?: boolean;
}> = ({
  botId,
  botName,
  avatar,
  status,
  healthIssue = null,
  runtime = null,
  variant = "card",
  showBubble = true
}) => {
  const moodMeta = resolveBotMoodMeta({ status, healthIssue, runtime });
  const { mood } = moodMeta;
  const traits = resolveCharacterTraits(botId, avatar);

  const isOffline = mood === "offline";
  const isWorking = mood === "working";
  const isThinking = mood === "thinking";
  const isAttention = mood === "attention";
  const isError = mood === "error";
  const isIdle = mood === "idle";

  const bubbleClass =
    mood === "error"
      ? "border-danger/35 bg-elevated text-danger"
      : mood === "attention"
        ? "border-warn/40 bg-elevated text-status-warn-fg"
        : mood === "working" || mood === "thinking"
          ? "border-accent/35 bg-elevated text-fg"
          : mood === "offline"
            ? "border-subtle bg-sidebar/90 text-fg-muted"
            : "border-subtle bg-elevated/95 text-fg-secondary";

  const statusDotClass =
    mood === "error"
      ? "bg-danger"
      : mood === "attention"
        ? "bg-warn"
        : mood === "working" || mood === "thinking"
          ? "bg-accent"
          : mood === "offline"
            ? "bg-fg-muted/50"
            : "bg-success";

  return (
    <div
      data-testid={`bot-employee-desk-${botId}`}
      data-mood={mood}
      className={`relative overflow-hidden select-none ${
        variant === "hero"
          ? "w-full rounded-2xl border border-subtle bg-sidebar"
          : "w-full rounded-t-2xl border-b border-subtle bg-sidebar"
      }`}
    >
      {/* 头顶实时状态/任务气泡 */}
      {showBubble && (
        <div className="pointer-events-none absolute inset-x-3 top-2.5 z-10 flex items-start justify-between gap-2">
          <div
            data-testid={`bot-desk-bubble-${botId}`}
            title={moodMeta.bubbleText}
            className={`inline-flex max-w-[85%] items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium shadow-xs backdrop-blur-xs ${bubbleClass}`}
          >
            <span
              aria-hidden="true"
              className={`h-1.5 w-1.5 shrink-0 rounded-full ${statusDotClass} ${
                isWorking || isThinking ? "animate-pulse" : ""
              }`}
            />
            <span className="truncate">{moodMeta.bubbleText}</span>
          </div>
        </div>
      )}

      {/* 若 Bot 有自定义上传头像，作为墙面精致员工工牌相框呈现 */}
      {traits.uploadedAvatarUrl && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute left-3 bottom-3 z-10 h-7 w-7 overflow-hidden rounded-full border border-strong bg-elevated shadow-xs"
        >
          <img
            src={traits.uploadedAvatarUrl}
            alt=""
            className="h-full w-full object-cover"
          />
        </div>
      )}

      <svg
        viewBox="0 0 280 156"
        role="img"
        aria-label={`${botName} 当前处于${moodMeta.label}状态`}
        className={`block w-full ${variant === "hero" ? "h-44 sm:h-48" : "h-36"} ${
          isOffline ? "opacity-75" : ""
        }`}
      >
        {/* 办公室背景墙 */}
        <rect x="0" y="0" width="280" height="156" fill="var(--desk-wall-bg)" />
        <rect x="0" y="114" width="280" height="42" fill="var(--desk-wall-accent)" />

        {/* 左侧落地窗 */}
        <g aria-hidden="true">
          <rect
            x="16"
            y="22"
            width="58"
            height="64"
            rx="6"
            fill={isOffline ? "var(--desk-wall-accent)" : "var(--desk-window-bg)"}
            stroke="var(--desk-window-frame)"
            strokeWidth="2"
          />
          {!isOffline && (
            <>
              <path
                d="M22 46 Q34 38 46 44 Q58 38 68 46 L68 54 L22 54 Z"
                fill="var(--desk-window-sky)"
                opacity="0.7"
              />
              <circle cx="58" cy="34" r="5" fill="var(--desk-note-bg)" opacity="0.65" />
            </>
          )}
          <line x1="45" y1="22" x2="45" y2="86" stroke="var(--desk-window-frame)" strokeWidth="1.5" />
          <line x1="16" y1="56" x2="74" y2="56" stroke="var(--desk-window-frame)" strokeWidth="1.5" />
        </g>

        {/* 右侧墙面便签与装饰画 */}
        <g aria-hidden="true">
          <rect
            x="216"
            y="34"
            width="44"
            height="32"
            rx="4"
            fill="var(--desk-wall-accent)"
            stroke="var(--desk-window-frame)"
            strokeWidth="1.2"
          />
          <rect x="222" y="40" width="14" height="12" rx="1.5" fill="var(--desk-note-bg)" opacity="0.9" />
          <rect x="240" y="42" width="14" height="10" rx="1.5" fill={traits.accentBgVar} />
          <line x1="224" y1="57" x2="252" y2="57" stroke="var(--desk-window-frame)" strokeWidth="1.5" strokeLinecap="round" />
        </g>

        {/* 办公座椅 */}
        <g aria-hidden="true" transform={isOffline ? "translate(10, 4)" : undefined}>
          <rect
            x="108"
            y="62"
            width="64"
            height="50"
            rx="16"
            fill="var(--desk-chair-bg)"
            stroke="var(--desk-chair-stroke)"
            strokeWidth="2"
          />
          <rect x="136" y="112" width="8" height="22" rx="3" fill="var(--desk-chair-stroke)" />
        </g>

        {/* 卡通员工角色（下班离岗时不渲染人物） */}
        {!isOffline && (
          <g className={isWorking || isIdle || isThinking ? "bot-desk-breathe" : undefined}>
            {/* 身体与上衣 */}
            <path
              d="M111 114 C112 92 124 85 140 85 C156 85 168 92 169 114 Z"
              fill={traits.shirtColorVar}
            />
            {/* 衣领高光 */}
            <path
              d="M132 86 L140 93 L148 86"
              fill="none"
              stroke="var(--desk-mug-bg)"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              opacity="0.7"
            />
            {/* 脖子 */}
            <rect x="135" y="76" width="10" height="12" rx="4" fill={traits.skinVar} />

            {/* 发型后层（中长发或丸子头） */}
            {traits.hairStyle === 1 && (
              <rect x="119" y="48" width="42" height="34" rx="15" fill={traits.hairVar} />
            )}
            {traits.hairStyle === 2 && (
              <circle cx="140" cy="36" r="10" fill={traits.hairVar} />
            )}

            {/* 头部 */}
            <circle cx="140" cy="60" r="18" fill={traits.skinVar} />
            {/* 双耳 */}
            <circle cx="121.5" cy="61" r="3.5" fill={traits.skinVar} />
            <circle cx="158.5" cy="61" r="3.5" fill={traits.skinVar} />

            {/* 发型前层 */}
            {traits.hairStyle === 0 && (
              <path
                d="M122 57 C122 43 131 39 141 39 C152 39 158 45 158 56 C153 50 146 48 139 49 C131 50 126 53 122 57 Z"
                fill={traits.hairVar}
              />
            )}
            {traits.hairStyle === 1 && (
              <path
                d="M121 58 C122 43 130 39 140 39 C150 39 158 44 159 58 C153 50 146 48 140 49 C132 49 126 52 121 58 Z"
                fill={traits.hairVar}
              />
            )}
            {traits.hairStyle === 2 && (
              <path
                d="M122 56 C123 44 131 40 140 40 C149 40 157 44 158 56 C151 49 145 48 140 48 C134 48 128 50 122 56 Z"
                fill={traits.hairVar}
              />
            )}
            {traits.hairStyle === 3 && (
              <path
                d="M121 57 C120 45 128 38 140 38 C152 38 160 45 159 57 C155 52 151 51 147 52 C143 49 137 49 133 52 C128 50 124 52 121 57 Z"
                fill={traits.hairVar}
              />
            )}

            {/* 配饰：头戴式耳机 */}
            {traits.accessory === "headphones" && (
              <g aria-hidden="true">
                <path
                  d="M120 60 C120 42 130 36 140 36 C150 36 160 42 160 60"
                  fill="none"
                  stroke="var(--desk-monitor-frame)"
                  strokeWidth="3"
                  strokeLinecap="round"
                />
                <rect x="117" y="54" width="6" height="13" rx="3" fill={traits.shirtColorVar} />
                <rect x="157" y="54" width="6" height="13" rx="3" fill={traits.shirtColorVar} />
              </g>
            )}

            {/* 腮红 */}
            <ellipse cx="129" cy="65" rx="3.2" ry="1.8" fill="var(--desk-cheek)" />
            <ellipse cx="151" cy="65" rx="3.2" ry="1.8" fill="var(--desk-cheek)" />

            {/* 表情（随状态变化） */}
            {isIdle ? (
              <g aria-hidden="true">
                <path d="M130 60 Q133 57 136 60" fill="none" stroke="var(--desk-eye)" strokeWidth="1.8" strokeLinecap="round" />
                <path d="M144 60 Q147 57 150 60" fill="none" stroke="var(--desk-eye)" strokeWidth="1.8" strokeLinecap="round" />
                <path d="M136 67 Q140 70.5 144 67" fill="none" stroke="var(--desk-eye)" strokeWidth="1.6" strokeLinecap="round" />
              </g>
            ) : isError ? (
              <g aria-hidden="true">
                <path d="M130 57 L135 61 M135 57 L130 61" stroke="var(--desk-eye)" strokeWidth="1.7" strokeLinecap="round" />
                <path d="M145 57 L150 61 M150 57 L145 61" stroke="var(--desk-eye)" strokeWidth="1.7" strokeLinecap="round" />
                <path d="M135 68 Q137.5 66 140 68 Q142.5 70 145 68" fill="none" stroke="var(--desk-eye)" strokeWidth="1.6" strokeLinecap="round" />
                {/* 额头冷汗 */}
                <path d="M153 49 C155 52 155 54.5 153 54.5 C151 54.5 151 52 153 49 Z" fill="var(--desk-screen-line-2)" />
              </g>
            ) : isThinking ? (
              <g aria-hidden="true">
                <circle cx="133" cy="59" r="1.8" fill="var(--desk-eye)" />
                <circle cx="147" cy="59" r="1.8" fill="var(--desk-eye)" />
                <line x1="137" y1="68" x2="143" y2="67.2" stroke="var(--desk-eye)" strokeWidth="1.6" strokeLinecap="round" />
                {/* 右上角思考小气泡 */}
                <circle cx="166" cy="48" r="2.2" fill="var(--desk-mug-bg)" stroke="var(--desk-chair-stroke)" strokeWidth="1" className="bot-desk-float-up" />
                <circle cx="174" cy="41" r="3.5" fill="var(--desk-mug-bg)" stroke="var(--desk-chair-stroke)" strokeWidth="1" className="bot-desk-float-up-delay" />
              </g>
            ) : (
              <g aria-hidden="true">
                <circle cx="133" cy="60" r="1.9" fill="var(--desk-eye)" />
                <circle cx="147" cy="60" r="1.9" fill="var(--desk-eye)" />
                <path d="M136.5 67 Q140 69.8 143.5 67" fill="none" stroke="var(--desk-eye)" strokeWidth="1.6" strokeLinecap="round" />
              </g>
            )}

            {/* 配饰：圆框眼镜 */}
            {traits.accessory === "glasses" && (
              <g aria-hidden="true">
                <circle cx="133" cy="60" r="5" fill="none" stroke="var(--desk-monitor-frame)" strokeWidth="1.4" />
                <circle cx="147" cy="60" r="5" fill="none" stroke="var(--desk-monitor-frame)" strokeWidth="1.4" />
                <line x1="138" y1="60" x2="142" y2="60" stroke="var(--desk-monitor-frame)" strokeWidth="1.4" />
              </g>
            )}

            {/* 手臂与姿态 */}
            {isAttention && (
              <g className="bot-desk-hand-wave" aria-hidden="true">
                <path
                  d="M161 92 C173 84 179 70 181 56"
                  fill="none"
                  stroke={traits.shirtColorVar}
                  strokeWidth="8"
                  strokeLinecap="round"
                />
                <circle cx="181" cy="53" r="5" fill={traits.skinVar} />
              </g>
            )}

            {isThinking && (
              <g aria-hidden="true">
                <path
                  d="M160 95 C163 83 155 76 147 72"
                  fill="none"
                  stroke={traits.shirtColorVar}
                  strokeWidth="7.5"
                  strokeLinecap="round"
                />
                <circle cx="146" cy="71" r="4.3" fill={traits.skinVar} />
              </g>
            )}

            {isIdle && (
              <g aria-hidden="true">
                {/* 端着热咖啡杯 */}
                <rect x="167" y="88" width="13" height="14" rx="3" fill="var(--desk-mug-bg)" stroke="var(--desk-chair-stroke)" strokeWidth="1.2" />
                <path d="M180 91 C184 91 184 98 180 98" fill="none" stroke="var(--desk-chair-stroke)" strokeWidth="1.4" />
                <path d="M171 84 Q173 80 171 76" fill="none" stroke="var(--desk-steam)" strokeWidth="1.4" strokeLinecap="round" className="bot-desk-float-up" />
                <path d="M176 84 Q178 79 176 75" fill="none" stroke="var(--desk-steam)" strokeWidth="1.4" strokeLinecap="round" className="bot-desk-float-up-delay" />
                <circle cx="166" cy="96" r="4.5" fill={traits.skinVar} />
              </g>
            )}
          </g>
        )}

        {/* 办公桌表面与桌身 */}
        <g aria-hidden="true">
          <rect x="20" y="108" width="240" height="10" rx="4" fill="var(--desk-wood-top)" />
          <rect x="26" y="118" width="228" height="32" fill="var(--desk-wood-front)" />
          <rect x="34" y="124" width="10" height="32" fill="var(--desk-wood-leg)" />
          <rect x="236" y="124" width="10" height="32" fill="var(--desk-wood-leg)" />
        </g>

        {/* 电脑显示器（放在桌面前中偏左，体现“在电脑前工作”） */}
        <g aria-hidden="true">
          {/* 显示器支架 */}
          <rect x="115" y="103" width="16" height="6" rx="2" fill="var(--desk-monitor-stand)" />
          <rect x="106" y="107" width="34" height="3" rx="1.5" fill="var(--desk-monitor-frame)" />

          {/* 显示器外框 */}
          <rect x="82" y="68" width="82" height="37" rx="5" fill="var(--desk-monitor-frame)" />
          {/* 屏幕 */}
          <rect
            x="86"
            y="72"
            width="74"
            height="29"
            rx="2.5"
            fill={isOffline ? "var(--desk-screen-off)" : "var(--desk-screen-on)"}
          />

          {/* 屏幕动态内容 */}
          {isWorking && (
            <g className="bot-desk-screen-pulse">
              <rect x="92" y="77" width="28" height="3.2" rx="1.5" fill="var(--desk-screen-line-1)" />
              <rect x="124" y="77" width="18" height="3.2" rx="1.5" fill="var(--desk-screen-line-2)" />
              <rect x="92" y="84" width="44" height="3.2" rx="1.5" fill="var(--desk-screen-line-3)" />
              <rect x="92" y="91" width="22" height="3.2" rx="1.5" fill="var(--desk-screen-line-2)" />
              <rect x="118" y="91" width="32" height="3.2" rx="1.5" fill="var(--desk-screen-line-1)" />
            </g>
          )}
          {isThinking && (
            <g className="bot-desk-screen-pulse">
              <rect x="94" y="80" width="34" height="3" rx="1.5" fill="var(--desk-screen-line-2)" />
              <circle cx="114" cy="91" r="2.2" fill="var(--desk-screen-line-1)" />
              <circle cx="123" cy="91" r="2.2" fill="var(--desk-screen-line-2)" />
              <circle cx="132" cy="91" r="2.2" fill="var(--desk-screen-line-3)" />
            </g>
          )}
          {isAttention && (
            <g className="bot-desk-screen-pulse">
              <rect x="103" y="76" width="40" height="20" rx="4" fill="var(--desk-screen-warn)" opacity="0.22" />
              <rect x="121.5" y="79" width="3" height="8.5" rx="1.5" fill="var(--desk-screen-warn)" />
              <circle cx="123" cy="92" r="1.8" fill="var(--desk-screen-warn)" />
            </g>
          )}
          {isError && (
            <g>
              <rect x="96" y="76" width="54" height="20" rx="3" fill="var(--desk-screen-error)" opacity="0.2" />
              <path d="M118 81 L128 91 M128 81 L118 91" stroke="var(--desk-screen-error)" strokeWidth="2.4" strokeLinecap="round" />
              {/* 报错冒烟 */}
              <circle cx="96" cy="61" r="5" fill="var(--desk-smoke)" className="bot-desk-float-up" />
              <circle cx="105" cy="54" r="6.5" fill="var(--desk-smoke)" className="bot-desk-float-up-delay" />
            </g>
          )}
          {isIdle && (
            <g opacity="0.8">
              <circle cx="123" cy="86" r="6.5" fill="none" stroke="var(--desk-screen-line-3)" strokeWidth="1.6" />
              <path d="M120 87 Q123 89.5 126 87" fill="none" stroke="var(--desk-screen-line-3)" strokeWidth="1.4" strokeLinecap="round" />
            </g>
          )}
        </g>

        {/* 键盘与打字双手 */}
        <g aria-hidden="true">
          <rect x="126" y="109" width="46" height="5" rx="2" fill="var(--desk-keyboard-bg)" />
          {!isOffline && isWorking && (
            <>
              <circle cx="138" cy="109" r="4.2" fill={traits.skinVar} className="bot-desk-typing-left" />
              <circle cx="158" cy="109" r="4.2" fill={traits.skinVar} className="bot-desk-typing-right" />
            </>
          )}
        </g>

        {/* 桌面右侧个性化小物 */}
        {traits.deskItem === "plant" && (
          <g aria-hidden="true">
            <path d="M214 96 L228 96 L225 109 L217 109 Z" fill="var(--desk-plant-pot)" />
            <ellipse cx="221" cy="91" rx="4.5" ry="8" fill="var(--desk-plant-leaf)" />
            <ellipse cx="215" cy="94" rx="4" ry="6" transform="rotate(-24 215 94)" fill="var(--desk-plant-leaf)" />
            <ellipse cx="227" cy="94" rx="4" ry="6" transform="rotate(24 227 94)" fill="var(--desk-plant-leaf)" />
          </g>
        )}
        {traits.deskItem === "lamp" && (
          <g aria-hidden="true">
            <rect x="214" y="106" width="18" height="3.5" rx="1.5" fill="var(--desk-monitor-frame)" />
            <path d="M223 106 L229 88 L216 80" fill="none" stroke="var(--desk-lamp-bg)" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
            <path d="M210 78 L222 76 L219 85 L208 85 Z" fill="var(--desk-lamp-bg)" />
            {!isOffline && (
              <polygon points="208,85 219,85 212,107 195,107" fill="var(--desk-note-bg)" opacity="0.2" />
            )}
          </g>
        )}
        {traits.deskItem === "books" && (
          <g aria-hidden="true">
            <rect x="206" y="102" width="28" height="6.5" rx="1.5" fill="var(--desk-plant-pot)" />
            <rect x="209" y="96" width="24" height="6" rx="1.5" fill={traits.shirtColorVar} opacity="0.88" />
            <rect x="212" y="91" width="18" height="5" rx="1.5" fill="var(--desk-note-bg)" />
          </g>
        )}

        {/* 桌面左侧常驻咖啡杯（非 idle 且非 offline 时放在桌上） */}
        {!isIdle && !isOffline && (
          <g aria-hidden="true">
            <rect x="46" y="96" width="12" height="12" rx="2.5" fill="var(--desk-mug-bg)" stroke="var(--desk-chair-stroke)" strokeWidth="1.2" />
            <path d="M58 99 C61.5 99 61.5 105 58 105" fill="none" stroke="var(--desk-chair-stroke)" strokeWidth="1.3" />
          </g>
        )}
      </svg>
    </div>
  );
};
