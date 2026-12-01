import React, { useEffect, useState } from "react";

/**
 * 骨架屏延迟显示阈值（毫秒）：低于该阈值快速返回时避免闪现。
 * @author ding.shichen
 */
export const SKELETON_SHOW_DELAY_MS = 150;

/**
 * 仅当加载态持续超过阈值后才显示骨架屏，避免本机快响闪烁。
 * @author ding.shichen
 */
export function useDelayedVisible(
  active: boolean,
  delayMs = SKELETON_SHOW_DELAY_MS
): boolean {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (!active) {
      setVisible(false);
      return;
    }
    if (delayMs <= 0) {
      setVisible(true);
      return;
    }
    const timer = window.setTimeout(() => {
      setVisible(true);
    }, delayMs);
    return () => {
      window.clearTimeout(timer);
    };
  }, [active, delayMs]);

  return active && visible;
}

export type SkeletonTone = "default" | "composer";

export interface SkeletonProps extends React.HTMLAttributes<HTMLDivElement> {
  tone?: SkeletonTone;
}

/**
 * 通用低对比度呼吸骨架占位块原语。
 * @author ding.shichen
 */
export const Skeleton: React.FC<SkeletonProps> = ({
  tone = "default",
  className = "",
  ...rest
}) => (
  <div
    aria-hidden="true"
    className={`${tone === "composer" ? "skeleton-block-composer" : "skeleton-block"} ${className}`.trim()}
    {...rest}
  />
);

const LIST_ROW_WIDTHS = ["76%", "58%", "82%", "64%", "52%", "74%", "60%"] as const;
const STAGGER_DELAYS = ["0ms", "120ms", "240ms"] as const;

/**
 * 侧边栏会话列表过渡骨架屏，结构对齐会话行且不渲染任何数据标识。
 * @author ding.shichen
 */
export const SessionListSkeleton: React.FC<{ className?: string }> = ({ className = "" }) => (
  <div
    role="status"
    aria-busy="true"
    aria-label="加载中"
    data-testid="sidebar-sessions-skeleton"
    className={`skeleton-fade-in space-y-0.5 ${className}`.trim()}
  >
    <span className="sr-only">加载中</span>
    {LIST_ROW_WIDTHS.map((width, idx) => (
      <div
        key={idx}
        className="flex items-center rounded-lg px-2.5 py-2"
      >
        <Skeleton
          className="h-3 rounded-md"
          style={{
            width,
            animationDelay: STAGGER_DELAYS[idx % STAGGER_DELAYS.length]
          }}
        />
      </div>
    ))}
  </div>
);

const CHAT_SKELETON_TURNS = [
  {
    userWidth: "42%",
    assistantLines: ["86%", "72%", "54%"]
  },
  {
    userWidth: "34%",
    assistantLines: ["80%", "62%"]
  },
  {
    userWidth: "48%",
    assistantLines: ["90%", "76%", "46%"]
  }
] as const;

/**
 * 主栏对话详情过渡骨架屏，模拟用户气泡与助手正文段落占位。
 * @author ding.shichen
 */
export const ChatThreadSkeleton: React.FC<{ className?: string }> = ({ className = "" }) => (
  <div
    role="status"
    aria-busy="true"
    aria-label="加载中"
    data-testid="chat-thread-skeleton"
    className={`mx-auto w-full max-w-[740px] space-y-6 skeleton-fade-in ${className}`.trim()}
  >
    <span className="sr-only">加载中</span>
    {CHAT_SKELETON_TURNS.map((turn, turnIdx) => (
      <div key={turnIdx} className="space-y-3">
        <div className="flex justify-end py-1">
          <Skeleton
            tone="composer"
            className="h-10 rounded-2xl border border-subtle"
            style={{
              width: turn.userWidth,
              animationDelay: STAGGER_DELAYS[turnIdx % STAGGER_DELAYS.length]
            }}
          />
        </div>
        <div className="space-y-2.5 py-2">
          {turn.assistantLines.map((lineWidth, lineIdx) => (
            <Skeleton
              key={lineIdx}
              className="h-3.5 rounded-md"
              style={{
                width: lineWidth,
                animationDelay: STAGGER_DELAYS[(turnIdx + lineIdx) % STAGGER_DELAYS.length]
              }}
            />
          ))}
        </div>
      </div>
    ))}
  </div>
);
