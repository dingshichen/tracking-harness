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
const SECTION_ROW_WIDTHS = [
  ["68%", "54%"],
  ["62%", "74%"],
  ["78%", "56%", "66%"]
] as const;
const STAGGER_DELAYS = ["0ms", "120ms", "240ms"] as const;

/**
 * 侧边栏会话列表过渡骨架屏，还原分组头结构以降低加载完成后 CLS 跳变，且不渲染任何数据标识。
 * @author ding.shichen
 */
export const SessionListSkeleton: React.FC<{
  className?: string;
  sections?: readonly string[];
}> = ({ className = "", sections }) => (
  <div
    role="status"
    aria-busy="true"
    aria-label="加载中"
    data-testid="sidebar-sessions-skeleton"
    className={`skeleton-fade-in ${className}`.trim()}
  >
    <span className="sr-only">加载中</span>
    {sections && sections.length > 0 ? (
      sections.map((sectionTitle, sectionIdx) => {
        const rowWidths = SECTION_ROW_WIDTHS[sectionIdx % SECTION_ROW_WIDTHS.length]!;
        return (
          <div
            key={sectionTitle}
            className={`mb-3 ${sectionIdx > 0 ? "border-t border-subtle pt-2.5" : ""}`.trim()}
          >
            <div
              data-testid="sidebar-skeleton-section-header"
              className="mb-1 flex min-h-6.5 items-center gap-1.5 px-2 py-1 text-[11px] font-medium tracking-wide text-fg-muted"
            >
              <span>{sectionTitle}</span>
            </div>
            <div className="space-y-0.5">
              {rowWidths.map((width, rowIdx) => (
                <div
                  key={`${sectionTitle}-${rowIdx}`}
                  className="flex items-center gap-2 rounded-lg px-2.5 py-2"
                >
                  {sectionIdx < 2 && (
                    <Skeleton
                      className="h-5 w-5 shrink-0 rounded-full"
                      style={{
                        animationDelay: STAGGER_DELAYS[(sectionIdx + rowIdx) % STAGGER_DELAYS.length]
                      }}
                    />
                  )}
                  <Skeleton
                    className="h-3 rounded-md"
                    style={{
                      width,
                      animationDelay: STAGGER_DELAYS[(sectionIdx + rowIdx) % STAGGER_DELAYS.length]
                    }}
                  />
                </div>
              ))}
            </div>
          </div>
        );
      })
    ) : (
      <div className="space-y-0.5">
        <div
          data-testid="sidebar-skeleton-section-header"
          className="mb-1 flex min-h-6.5 items-center px-2 py-1"
        >
          <Skeleton className="h-2.5 w-10 rounded" />
        </div>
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
    )}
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

export type ChatThreadSkeletonVariant = "thread" | "cold";

/**
 * 主栏对话详情过渡骨架屏：
 * - `thread`：切换已有会话加载期，模拟用户气泡与助手正文段落占位；
 * - `cold`：冷启动无选中会话期，呈现克制的居中性舞台占位，避免绘制 3 轮巨型伪历史气泡。
 * @author ding.shichen
 */
export const ChatThreadSkeleton: React.FC<{
  className?: string;
  variant?: ChatThreadSkeletonVariant;
}> = ({ className = "", variant = "thread" }) => {
  if (variant === "cold") {
    return (
      <div
        role="status"
        aria-busy="true"
        aria-label="加载中"
        data-testid="chat-thread-skeleton"
        data-skeleton-variant="cold"
        className={`mx-auto flex min-h-full w-full max-w-[640px] flex-col items-center justify-center py-8 skeleton-fade-in ${className}`.trim()}
      >
        <span className="sr-only">加载中</span>
        <Skeleton className="mb-3.5 h-10 w-10 rounded-2xl" />
        <Skeleton
          className="mb-2.5 h-6 w-52 rounded-lg"
          style={{ animationDelay: STAGGER_DELAYS[1] }}
        />
        <Skeleton
          className="h-3.5 w-36 rounded-md"
          style={{ animationDelay: STAGGER_DELAYS[2] }}
        />
      </div>
    );
  }

  return (
    <div
      role="status"
      aria-busy="true"
      aria-label="加载中"
      data-testid="chat-thread-skeleton"
      data-skeleton-variant="thread"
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
};
