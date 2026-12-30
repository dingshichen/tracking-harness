import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import type { CompiledStateGraph } from "@langchain/langgraph";
import type {
  ContextAssetItem,
  HarnessSettings,
  IHarnessDriver,
  ManagedRuntimeContext,
  McpSecurityPolicy,
  ModelConfig,
  SessionGroup
} from "@tracking-harness/protocol";
import type { ModelFactoryOptions } from "../models/provider-factory.js";
import type { SuperagentCallbackClient } from "../superagent/callback-client.js";
import type { HarnessTraceLogger } from "../trace/trace-logger.js";
import type { RefreshedGatewayToken } from "../utils/gateway-token.js";

/** 创建引擎时由宿主注入的驱动、策略和可选钩子。 */
export interface HarnessEngineOptions {
  driver: IHarnessDriver;
  modelFactoryOptions?: ModelFactoryOptions;
  defaultSettings?: Partial<HarnessSettings>;
  /** 是否允许在宿主模式下配置与直连本地自定义供应商（云端沙箱始终强制禁用）。 */
  allowLocalCustomProviders?: boolean;
  /** 可选自定义 Super-agent 回调客户端（测试时可注入内存实现）。 */
  superagentCallbackClient?: SuperagentCallbackClient;
  /** 可选显式注入的 MCP 安全策略（用于测试或沙箱强制护栏）。 */
  mcpSecurityPolicy?: McpSecurityPolicy;
  /** 可选显式注入的联网工具 fetch 实现（主要用于测试隔离）。 */
  webToolsFetchImpl?: typeof fetch;
  /** 可选显式注入的追踪双通道日志器。 */
  traceLogger?: HarnessTraceLogger;
  /** 可选业务工具调用限额配置（默认不限制总调用次数，避免长任务被误伤；仅在显式传入或设置对应环境变量时启用）。 */
  toolCallLimit?: {
    threadLimit?: number;
    runLimit?: number;
    exemptRunLimit?: number;
  };
  /** 可选 Auto 模式第二层权限分类器模型（默认复用当前会话低延迟模型；测试可注入自定义 mock）。 */
  autoClassifierModel?: BaseChatModel | null;
  /** 可选 Auto 模式分类器超时毫秒数（默认 12000ms）。 */
  autoClassifierTimeoutMs?: number;
  /** 可选受控上下文短期执行令牌主动续期回调（云端沙箱模式由 harness-server 注入，防止长回合 15 分钟令牌过期）。 */
  refreshManagedRuntimeToken?: (
    currentCtx: ManagedRuntimeContext,
    signal?: AbortSignal | null
  ) => Promise<RefreshedGatewayToken | null>;
}

/** 一次尚未恢复的中断：审批、澄清或浏览器接管，以及续跑时要接回的消息。 */
export interface PendingInterruptInfo {
  interruptId: string;
  interruptIds?: string[];
  kind: "approval" | "clarification" | "takeover";
  approvalKind?: "tool" | "plan";
  approvalSource?: "custom" | "hitl";
  toolName?: string;
  hitlToolCount?: number;
  hitlToolNames?: string[];
  traceRunId?: string;
  activeSkillId?: string;
  assistantMessageId?: string;
  emittedAiMessageIds?: string[];
}

/** 本轮真正要调用的模型，以及请求是否必须经过中控网关。 */
export interface ResolvedModelExecutionTarget {
  config: ModelConfig;
  viaControlPlaneGateway: boolean;
}

/** 引擎此刻有没有在跑：进行中的回合、正在启动的任务、在途侧边对话、Bot 调用、活跃后台任务和待处理中断。 */
export interface EngineActivitySnapshot {
  activeRuns: number;
  startingRuns: number;
  activeSideChats: number;
  activeBotInvocations: number;
  activeBackgroundTasks: number;
  pendingInterrupts: number;
  busy: boolean;
  busyReasons: string[];
}

/** 从事件日志拼回的未完成回合，让审批或接管后续写进同一条助手消息。 */
export interface RestoredInterruptedTurnState {
  assistantMessageId: string;
  accumulatedText: string;
  accumulatedReasoning: string;
  currentSegmentIndex: number;
  currentSegmentKind: "none" | "activity" | "text";
  startedTools: Map<
    string,
    {
      toolName: string;
      args: Record<string, unknown>;
      startedAtMs: number;
      parentToolCallId?: string;
    }
  >;
  activeTaskToolCallIds: string[];
}

/** 会话分组带进系统提示的项目说明、引用材料，以及它们占用的上下文条目。 */
export interface SessionGroupPromptContext {
  group: SessionGroup | null;
  instructions: string;
  referencesPromptBlock: string;
  referenceAssets: ContextAssetItem[];
}

/** 工具调用次数上限。不设置时不限制，避免把正常的长任务提前打断。 */
export interface ToolCallLimitConfig {
  threadLimit?: number;
  runLimit?: number;
  exemptRunLimit?: number;
}

/** 已经编译好、可以直接按会话线程运行的 LangGraph。 */
export type CompiledEngineGraph = CompiledStateGraph<unknown, unknown>;
