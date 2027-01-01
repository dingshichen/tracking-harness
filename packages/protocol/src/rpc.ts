import { z } from "zod";
import {
  BackgroundTaskOutputPageSchema,
  BackgroundTaskRecordSchema
} from "./background-tasks.js";
import { CloudSessionSpaceStatusSchema } from "./control-center.js";
import {
  McpPromptResultSchema,
  McpResourceContentBlockSchema,
  McpServerCapabilitiesSnapshotSchema,
  McpTestResultSchema
} from "./mcp.js";
import {
  ModelCatalogListQuerySchema,
  ModelCatalogMatchResultSchema,
  ModelCatalogResponseSchema,
  ModelCatalogSyncStatusSchema
} from "./model-catalog.js";
import {
  SessionBotProfileSchema,
  AssetScopeSchema,
  AttachmentRefSchema,
  BotAvatarInputSchema,
  BotDetailSchema,
  BotSummarySchema,
  DiscoveredModelSchema,
  EnvironmentInfoSchema,
  EnvironmentPresetSchema,
  GitBranchListSchema,
  HarnessSettingsPatchSchema,
  HarnessSettingsSchema,
  LlmProviderIdSchema,
  McpServerConfigSchema,
  MemoryFileSummarySchema,
  PermissionModeSchema,
  ReasoningEffortSchema,
  RoutineDefinitionSchema,
  SessionKindSchema,
  SessionWorktreeStatusSchema,
  SkillSummarySchema,
  TerminalIdSchema,
  TerminalSessionSummarySchema,
  WorkspaceStorageStatsSchema
} from "./models.js";
import { ProjectSchema } from "./project.js";

/**
 * HTTP `/rpc` 请求体上限（80 MB）：足以容纳 50 MB 技能目录经 Base64 / JSON 序列化后的载荷。
 * @author ding.shichen
 */
export const MAX_RPC_BODY_LIMIT_BYTES = 80 * 1024 * 1024;
import { SessionLibraryFileRecordSchema } from "./library.js";
import {
  BotTicketAttentionSchema,
  BotTicketCardSchema,
  BotTicketDetailSchema
} from "./superagent.js";
import {
  ArtifactRecordSchema,
  ContextSnapshotSchema,
  FileDiffRecordSchema,
  HarnessEventEnvelopeSchema,
  LocalUsageHeatmapSchema,
  LocalUsageSummarySchema,
  MessageReplyPreviewSchema,
  SessionUsageSummarySchema,
  TodoItemSchema,
  TurnCheckpointSchema
} from "./events.js";
import {
  SessionExportFormatSchema,
  SessionExportResultSchema
} from "./session-export.js";
import {
  SessionSearchParamsSchema,
  SessionSearchResponseSchema
} from "./session-search.js";
import {
  SessionControlStateSchema,
  SessionGroupReferenceSchema,
  SessionGroupSchema,
  SessionSummarySchema
} from "./state-machine.js";
import {
  TraceRunSummarySchema,
  TraceSpanPayloadSchema,
  TraceSpanSummarySchema,
  TraceStorageStatsSchema
} from "./trace.js";

/**
 * JSON-RPC 2.0 请求报文数据结构 Schema。
 * @author ding.shichen
 */
export const JsonRpcRequestSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number()]),
  method: z.string(),
  params: z.unknown().optional()
});
/**
 * JSON-RPC 2.0 请求报文类型。
 * @author ding.shichen
 */
export type JsonRpcRequest = z.infer<typeof JsonRpcRequestSchema>;

/**
 * JSON-RPC 2.0 错误对象数据结构 Schema。
 * @author ding.shichen
 */
export const JsonRpcErrorSchema = z.object({
  code: z.number().int(),
  message: z.string(),
  data: z.unknown().optional()
});
/**
 * JSON-RPC 2.0 错误对象类型。
 * @author ding.shichen
 */
export type JsonRpcError = z.infer<typeof JsonRpcErrorSchema>;

/**
 * JSON-RPC 2.0 响应报文数据结构 Schema。
 * @author ding.shichen
 */
export const JsonRpcResponseSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number(), z.null()]),
  result: z.unknown().optional(),
  error: JsonRpcErrorSchema.optional()
});
/**
 * JSON-RPC 2.0 响应报文类型。
 * @author ding.shichen
 */
export type JsonRpcResponse = z.infer<typeof JsonRpcResponseSchema>;

/**
 * 代码差异（Diff）行内评审批注数据结构 Schema。
 * @author ding.shichen
 */
export const InlineDiffCommentSchema = z.object({
  filePath: z.string(),
  line: z.number().int().positive(),
  side: z.enum(["before", "after"]).default("after"),
  comment: z.string()
});
/**
 * 代码差异行内评审批注类型。
 * @author ding.shichen
 */
export type InlineDiffComment = z.infer<typeof InlineDiffCommentSchema>;

/**
 * 工作区文件目录树节点类型（支持递归子节点）。
 * @author ding.shichen
 */
export type WorkspaceTreeNode = {
  name: string;
  path: string;
  kind: "file" | "directory";
  size?: number;
  children?: WorkspaceTreeNode[];
};

/**
 * 工作区文件目录树节点递归校验 Schema。
 * @author ding.shichen
 */
export const WorkspaceTreeNodeSchema: z.ZodType<WorkspaceTreeNode> = z.lazy(() =>
  z.object({
    name: z.string(),
    path: z.string(),
    kind: z.enum(["file", "directory"]),
    size: z.number().int().nonnegative().optional(),
    children: z.array(WorkspaceTreeNodeSchema).optional()
  })
);

/**
 * 工作区文件在线预览类型枚举 Schema（图片 / 文本 / 电子表格 / 暂不支持预览）。
 * @author ding.shichen
 */
export const WorkspaceFilePreviewKindSchema = z.enum([
  "image",
  "text",
  "spreadsheet",
  "unsupported"
]);
/**
 * 工作区文件在线预览类型。
 * @author ding.shichen
 */
export type WorkspaceFilePreviewKind = z.infer<typeof WorkspaceFilePreviewKindSchema>;

/**
 * 电子表格工作表合并单元格区间（0-based 行列索引，均包含起止单元格）。
 * @author ding.shichen
 */
export const SpreadsheetMergeRangeSchema = z.object({
  startRow: z.number().int().nonnegative(),
  startCol: z.number().int().nonnegative(),
  endRow: z.number().int().nonnegative(),
  endCol: z.number().int().nonnegative()
});
/**
 * 电子表格合并单元格区间类型。
 * @author ding.shichen
 */
export type SpreadsheetMergeRange = z.infer<typeof SpreadsheetMergeRangeSchema>;

/**
 * 电子表格单个工作表只读预览数据结构 Schema。
 * @author ding.shichen
 */
export const SpreadsheetSheetPreviewSchema = z.object({
  name: z.string(),
  rows: z.array(z.array(z.string())),
  totalRows: z.number().int().nonnegative(),
  totalCols: z.number().int().nonnegative(),
  truncatedRows: z.boolean().optional(),
  truncatedCols: z.boolean().optional(),
  merges: z.array(SpreadsheetMergeRangeSchema).optional()
});
/**
 * 电子表格单个工作表只读预览类型。
 * @author ding.shichen
 */
export type SpreadsheetSheetPreview = z.infer<typeof SpreadsheetSheetPreviewSchema>;

/**
 * 电子表格工作簿只读预览数据结构 Schema（支持多工作表与截断信息）。
 * @author ding.shichen
 */
export const SpreadsheetPreviewDataSchema = z.object({
  sheets: z.array(SpreadsheetSheetPreviewSchema),
  totalSheets: z.number().int().nonnegative(),
  truncatedSheets: z.boolean().optional()
});
/**
 * 电子表格工作簿只读预览类型。
 * @author ding.shichen
 */
export type SpreadsheetPreviewData = z.infer<typeof SpreadsheetPreviewDataSchema>;

/**
 * 工作区只读文件预览结果数据结构 Schema。
 * @author ding.shichen
 */
export const WorkspaceFilePreviewResultSchema = z.object({
  path: z.string(),
  name: z.string(),
  kind: WorkspaceFilePreviewKindSchema,
  mimeType: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  contentBase64: z.string().optional(),
  textContent: z.string().optional(),
  spreadsheet: SpreadsheetPreviewDataSchema.optional(),
  truncated: z.boolean().optional(),
  reason: z.string().optional()
});
/**
 * 工作区只读文件预览结果类型。
 * @author ding.shichen
 */
export type WorkspaceFilePreviewResult = z.infer<typeof WorkspaceFilePreviewResultSchema>;

/**
 * 会话完整详情响应数据结构 Schema（包含摘要、事件流、待办、Diff、产物等）。
 * @author ding.shichen
 */
export const SessionDetailSchema = z.object({
  session: SessionSummarySchema,
  events: z.array(HarnessEventEnvelopeSchema),
  todos: z.array(TodoItemSchema),
  diffs: z.array(FileDiffRecordSchema),
  artifacts: z.array(ArtifactRecordSchema),
  checkpoints: z.array(TurnCheckpointSchema).optional(),
  context: ContextSnapshotSchema.optional(),
  environment: EnvironmentInfoSchema.optional(),
  usage: SessionUsageSummarySchema.optional(),
  tickets: z.array(BotTicketCardSchema).optional(),
  pendingAttentions: z.array(BotTicketAttentionSchema).optional(),
  botProfile: SessionBotProfileSchema.optional(),
  libraryFiles: z.array(SessionLibraryFileRecordSchema).optional(),
  hasMoreEvents: z.boolean().optional(),
  spaceStatus: CloudSessionSpaceStatusSchema.optional(),
  snapshotUnavailable: z.boolean().optional()
});
/**
 * 会话完整详情响应类型。
 * @author ding.shichen
 */
export type SessionDetail = z.infer<typeof SessionDetailSchema>;

/**
 * Harness JSON-RPC 方法契约注册表，定义各方法的入参（params）与出参（result）校验 Schema。
 * @author ding.shichen
 */
export const RpcMethodSchemas = {
  "session.create": {
    params: z.object({
      id: z.string().trim().min(1).max(128).optional(),
      title: z.string().optional(),
      kind: SessionKindSchema.optional(),
      botId: z.string().trim().min(1).optional(),
      peerUserId: z.string().trim().min(1).optional(),
      participantUserIds: z.array(z.string().trim().min(1)).optional(),
      participantBotIds: z.array(z.string().trim().min(1)).optional(),
      workspaceRoot: z.string().optional(),
      projectId: z.string().nullable().optional(),
      permissionMode: PermissionModeSchema.optional(),
      modelId: z.string().optional(),
      reasoningEffort: ReasoningEffortSchema.optional(),
      groupId: z.string().optional(),
      useWorktree: z.boolean().optional(),
      worktreeBranch: z.string().trim().min(1).max(120).optional(),
      isEphemeral: z.boolean().optional()
    }),
    result: SessionSummarySchema
  },
  "session.update": {
    params: z.object({
      sessionId: z.string(),
      title: z.string().min(1).optional(),
      isUnread: z.boolean().optional(),
      isPinned: z.boolean().optional(),
      isArchived: z.boolean().optional(),
      isMuted: z.boolean().optional(),
      groupId: z.string().nullable().optional(),
      projectId: z.string().nullable().optional()
    }),
    result: SessionSummarySchema
  },
  "session.setProject": {
    params: z.object({
      sessionId: z.string().min(1),
      projectId: z.string().nullable()
    }),
    result: z.object({
      session: SessionSummarySchema,
      environment: EnvironmentInfoSchema
    })
  },
  "project.list": {
    params: z.object({}).optional(),
    result: z.array(ProjectSchema)
  },
  "project.create": {
    params: z.object({
      name: z.string().trim().min(1).max(120),
      directoryPaths: z.array(z.string().trim().min(1)).optional()
    }),
    result: ProjectSchema
  },
  "project.update": {
    params: z.object({
      projectId: z.string().min(1),
      name: z.string().trim().min(1).max(120).optional()
    }),
    result: ProjectSchema
  },
  "project.delete": {
    params: z.object({
      projectId: z.string().min(1)
    }),
    result: z.object({
      deleted: z.boolean(),
      detachedSessionCount: z.number().int().nonnegative()
    })
  },
  "project.addDirectory": {
    params: z.object({
      projectId: z.string().min(1),
      path: z.string().trim().min(1),
      isPrimary: z.boolean().optional()
    }),
    result: ProjectSchema
  },
  "project.removeDirectory": {
    params: z.object({
      projectId: z.string().min(1),
      directoryId: z.string().min(1).optional(),
      path: z.string().trim().min(1).optional()
    }),
    result: ProjectSchema
  },
  "project.setPrimaryDirectory": {
    params: z.object({
      projectId: z.string().min(1),
      directoryId: z.string().min(1).optional(),
      path: z.string().trim().min(1).optional()
    }),
    result: ProjectSchema
  },
  "project.importLegacyRoots": {
    params: z.object({
      paths: z.array(z.string().trim().min(1))
    }),
    result: z.object({
      created: z.array(ProjectSchema),
      projects: z.array(ProjectSchema)
    })
  },
  "session.delete": {
    params: z.object({
      sessionId: z.string(),
      removeWorktree: z.boolean().optional(),
      forceRemoveWorktree: z.boolean().optional(),
      deleteWorktreeBranch: z.boolean().optional()
    }),
    result: z.object({
      deleted: z.boolean(),
      wasEphemeral: z.boolean().optional(),
      worktreeRemoved: z.boolean().optional(),
      worktreeError: z.string().optional()
    })
  },
  "session.worktreeStatus": {
    params: z.object({
      sessionId: z.string().min(1)
    }),
    result: SessionWorktreeStatusSchema
  },
  "session.cleanupWorktree": {
    params: z.object({
      sessionId: z.string().min(1),
      force: z.boolean().default(false),
      deleteBranch: z.boolean().default(false)
    }),
    result: z.object({
      removed: z.boolean(),
      branchDeleted: z.boolean().default(false),
      session: SessionSummarySchema
    })
  },
  "sessionGroup.list": {
    params: z.object({}).optional(),
    result: z.array(SessionGroupSchema)
  },
  "sessionGroup.create": {
    params: z.object({
      name: z.string().min(1),
      description: z.string().optional(),
      systemInstructions: z.string().optional(),
      references: z.array(SessionGroupReferenceSchema).optional()
    }),
    result: SessionGroupSchema
  },
  "sessionGroup.rename": {
    params: z.object({
      groupId: z.string(),
      name: z.string().min(1)
    }),
    result: SessionGroupSchema
  },
  "sessionGroup.update": {
    params: z.object({
      groupId: z.string(),
      name: z.string().min(1).optional(),
      description: z.string().optional(),
      systemInstructions: z.string().optional(),
      references: z.array(SessionGroupReferenceSchema).optional()
    }),
    result: SessionGroupSchema
  },
  "sessionGroup.delete": {
    params: z.object({
      groupId: z.string()
    }),
    result: z.object({ deleted: z.boolean() })
  },
  "session.list": {
    params: z.object({}).optional(),
    result: z.array(SessionSummarySchema)
  },
  "session.search": {
    params: SessionSearchParamsSchema,
    result: SessionSearchResponseSchema
  },
  "session.get": {
    params: z.object({
      sessionId: z.string(),
      afterSeq: z.number().int().nonnegative().optional(),
      limit: z.number().int().positive().max(1000).optional(),
      includeSeq: z.number().int().positive().optional(),
      wake: z.boolean().optional()
    }),
    result: SessionDetailSchema
  },
  "session.getSummary": {
    params: z.object({
      sessionId: z.string()
    }),
    result: SessionSummarySchema
  },
  "session.send": {
    params: z.object({
      sessionId: z.string(),
      content: z.string(),
      attachments: z.array(AttachmentRefSchema).default([]),
      replyToMessageId: z.string().trim().min(1).optional(),
      replyMode: z.enum(["thread", "quote"]).optional(),
      replyPreview: MessageReplyPreviewSchema.optional(),
      modelId: z.string().optional(),
      permissionMode: PermissionModeSchema.optional(),
      reasoningEffort: ReasoningEffortSchema.nullable().optional(),
      skillId: z.string().trim().min(1).optional(),
      clientId: z.string().min(1).optional(),
      deviceLabel: z.string().max(120).optional()
    }),
    result: z.object({
      runId: z.string(),
      accepted: z.boolean(),
      messageId: z.string().optional(),
      threadRootId: z.string().optional()
    })
  },
  "session.steer": {
    params: z.object({
      sessionId: z.string(),
      content: z.string(),
      clientId: z.string().min(1).optional(),
      deviceLabel: z.string().max(120).optional()
    }),
    result: z.object({
      steerId: z.string(),
      queued: z.boolean()
    })
  },
  "session.abort": {
    params: z.object({
      sessionId: z.string(),
      botId: z.string().min(1).optional(),
      ticketId: z.string().min(1).optional(),
      invocationId: z.string().min(1).optional(),
      clientId: z.string().min(1).optional(),
      deviceLabel: z.string().max(120).optional()
    }),
    result: z.object({
      aborted: z.boolean(),
      abortedBotIds: z.array(z.string()).optional(),
      reason: z.string().optional()
    })
  },
  "session.resumeApproval": {
    params: z.object({
      sessionId: z.string(),
      interruptId: z.string(),
      decision: z.enum(["approve", "edit", "reject"]),
      editedArgs: z.record(z.string(), z.unknown()).optional(),
      note: z.string().optional(),
      rememberForSession: z.boolean().optional(),
      switchPermissionMode: PermissionModeSchema.optional(),
      clientId: z.string().min(1).optional(),
      deviceLabel: z.string().max(120).optional()
    }),
    result: z.object({ resumed: z.boolean() })
  },
  "session.resumeClarification": {
    params: z.object({
      sessionId: z.string(),
      interruptId: z.string(),
      answers: z.record(z.string(), z.union([z.string(), z.array(z.string())])),
      clientId: z.string().min(1).optional(),
      deviceLabel: z.string().max(120).optional()
    }),
    result: z.object({ resumed: z.boolean() })
  },
  "session.resumeTakeover": {
    params: z.object({
      sessionId: z.string(),
      interruptId: z.string(),
      resolution: z.enum(["resumed", "aborted"]),
      note: z.string().optional(),
      clientId: z.string().min(1).optional(),
      deviceLabel: z.string().max(120).optional()
    }),
    result: z.object({ resumed: z.boolean() })
  },
  "session.takeoverControl": {
    params: z.object({
      sessionId: z.string().min(1),
      clientId: z.string().min(1),
      deviceLabel: z.string().max(120).optional()
    }),
    result: z.object({
      sessionId: z.string(),
      takenOver: z.boolean(),
      control: SessionControlStateSchema,
      previousController: SessionControlStateSchema.nullable().optional(),
      session: SessionSummarySchema
    })
  },
  "session.releaseControl": {
    params: z.object({
      sessionId: z.string().min(1),
      clientId: z.string().min(1)
    }),
    result: z.object({ released: z.boolean() })
  },
  "session.sideChat": {
    params: z.object({
      sessionId: z.string(),
      sideChatId: z.string(),
      prompt: z.string(),
      history: z
        .array(
          z.object({
            role: z.enum(["user", "assistant"]),
            content: z.string()
          })
        )
        .optional()
    }),
    result: z.object({
      sideChatId: z.string(),
      answer: z.string()
    })
  },
  "session.submitDiffComments": {
    params: z.object({
      sessionId: z.string(),
      comments: z.array(InlineDiffCommentSchema).min(1)
    }),
    result: z.object({
      runId: z.string(),
      accepted: z.boolean()
    })
  },
  "session.updateMode": {
    params: z.object({
      sessionId: z.string(),
      permissionMode: PermissionModeSchema.optional(),
      modelId: z.string().optional(),
      reasoningEffort: ReasoningEffortSchema.nullable().optional()
    }),
    result: SessionSummarySchema
  },
  "session.compact": {
    params: z.object({
      sessionId: z.string(),
      focus: z.string().optional(),
      pinnedMessageIds: z.array(z.string().min(1)).optional(),
      excludedToolCallIds: z.array(z.string().min(1)).optional(),
      pinnedAssets: z.array(z.string().min(1)).optional()
    }),
    result: z.object({
      compacted: z.boolean(),
      beforeTokens: z.number().int().nonnegative(),
      afterTokens: z.number().int().nonnegative(),
      summarizedMessages: z.number().int().nonnegative(),
      preservedMessages: z.number().int().nonnegative(),
      beforeCheckpointId: z.string().optional(),
      summaryPreview: z.string().optional(),
      snapshot: ContextSnapshotSchema
    })
  },
  "session.editAndResend": {
    params: z.object({
      sessionId: z.string(),
      messageId: z.string().min(1),
      content: z.string(),
      attachments: z.array(AttachmentRefSchema).optional(),
      restoreFiles: z.boolean().default(false),
      skillId: z.string().trim().min(1).nullable().optional()
    }),
    result: z.object({
      runId: z.string(),
      accepted: z.boolean(),
      restoredFiles: z.array(z.string()).default([]),
      failedFiles: z.array(z.object({ filePath: z.string(), error: z.string() })).default([]),
      detail: SessionDetailSchema
    })
  },
  "session.regenerate": {
    params: z.object({
      sessionId: z.string(),
      messageId: z.string().min(1),
      userMessageId: z.string().optional(),
      restoreFiles: z.boolean().default(false)
    }),
    result: z.object({
      runId: z.string(),
      accepted: z.boolean(),
      restoredFiles: z.array(z.string()).default([]),
      failedFiles: z.array(z.object({ filePath: z.string(), error: z.string() })).default([]),
      detail: SessionDetailSchema
    })
  },
  "session.fork": {
    params: z.object({
      sessionId: z.string(),
      messageId: z.string().optional(),
      userMessageId: z.string().optional(),
      checkpointId: z.string().optional(),
      title: z.string().min(1).optional()
    }),
    result: z.object({
      session: SessionSummarySchema,
      detail: SessionDetailSchema
    })
  },
  "session.rewind": {
    params: z
      .object({
        sessionId: z.string(),
        checkpointId: z.string().optional(),
        beforeMessageId: z.string().optional(),
        restoreFiles: z.boolean().default(false)
      })
      .refine((val) => Boolean(val.checkpointId || val.beforeMessageId), {
        message: "Either checkpointId or beforeMessageId must be provided"
      }),
    result: z.object({
      rewound: z.boolean(),
      toSeq: z.number().int().nonnegative(),
      checkpointId: z.string().optional(),
      restoredFiles: z.array(z.string()),
      failedFiles: z.array(z.object({ filePath: z.string(), error: z.string() })).default([]),
      detail: SessionDetailSchema
    })
  },
  "session.export": {
    params: z.object({
      sessionId: z.string().min(1),
      format: SessionExportFormatSchema
    }),
    result: SessionExportResultSchema
  },
  "session.runAutoArchive": {
    params: z.object({}).optional(),
    result: z.object({
      archivedCount: z.number().int().nonnegative(),
      archivedSessionIds: z.array(z.string())
    })
  },
  "workspace.mount": {
    params: z.object({
      sessionId: z.string().optional(),
      rootPath: z.string()
    }),
    result: EnvironmentInfoSchema
  },
  "workspace.contextPreview": {
    params: z
      .object({
        modelId: z.string().optional(),
        workspaceRoot: z.string().optional(),
        groupId: z.string().optional()
      })
      .optional(),
    result: ContextSnapshotSchema
  },
  "workspace.tree": {
    params: z.object({
      sessionId: z.string().optional(),
      rootPath: z.string().optional(),
      maxDepth: z.number().int().positive().max(8).default(3),
      wake: z.boolean().optional()
    }),
    result: z.array(WorkspaceTreeNodeSchema)
  },
  "workspace.searchFiles": {
    params: z.object({
      sessionId: z.string().optional(),
      query: z.string().max(300).default(""),
      limit: z.number().int().positive().max(100).default(20),
      wake: z.boolean().optional()
    }),
    result: z.object({
      paths: z.array(z.string()),
      truncated: z.boolean()
    })
  },
  "workspace.readFile": {
    params: z.object({
      sessionId: z.string().optional(),
      path: z.string(),
      offset: z.number().int().nonnegative().optional(),
      limit: z.number().int().positive().optional(),
      encoding: z.enum(["utf8", "base64"]).optional()
    }),
    result: z.object({
      path: z.string(),
      content: z.string(),
      encoding: z.enum(["utf8", "base64"]).optional(),
      contentBase64: z.string().optional(),
      mimeType: z.string().optional(),
      sizeBytes: z.number().int().nonnegative().optional()
    })
  },
  "workspace.previewFile": {
    params: z.object({
      sessionId: z.string().optional(),
      path: z.string().trim().min(1),
      maxLines: z.number().int().positive().max(2000).optional(),
      maxBytes: z.number().int().positive().max(10 * 1024 * 1024).optional()
    }),
    result: WorkspaceFilePreviewResultSchema
  },
  "workspace.writeFile": {
    params: z.object({
      sessionId: z.string().optional(),
      path: z.string().trim().min(1),
      content: z.string()
    }),
    result: z.object({
      path: z.string()
    })
  },
  "workspace.env": {
    params: z.object({
      sessionId: z.string().optional()
    }).optional(),
    result: EnvironmentInfoSchema
  },
  "workspace.gitBranches": {
    params: z
      .object({
        sessionId: z.string().optional()
      })
      .optional(),
    result: GitBranchListSchema
  },
  "workspace.checkoutBranch": {
    params: z.object({
      sessionId: z.string().optional(),
      branch: z.string().trim().min(1)
    }),
    result: EnvironmentInfoSchema
  },
  "workspace.storageStats": {
    params: z.object({}).optional(),
    result: WorkspaceStorageStatsSchema
  },
  "mcp.list": {
    params: z.object({}).optional(),
    result: z.array(McpServerConfigSchema)
  },
  "mcp.toggle": {
    params: z.object({
      id: z.string(),
      enabled: z.boolean()
    }),
    result: McpServerConfigSchema
  },
  "mcp.test": {
    params: z
      .object({
        id: z.string().min(1).optional(),
        server: McpServerConfigSchema.optional()
      })
      .refine((val) => Boolean(val.id || val.server), {
        message: "Either id or server must be provided"
      }),
    result: McpTestResultSchema
  },
  "mcp.listCapabilities": {
    params: z
      .object({
        serverId: z.string().min(1).optional(),
        refresh: z.boolean().optional()
      })
      .optional(),
    result: z.array(McpServerCapabilitiesSnapshotSchema)
  },
  "mcp.readResource": {
    params: z.object({
      serverId: z.string().min(1),
      uri: z.string().min(1)
    }),
    result: z.object({
      serverId: z.string(),
      serverName: z.string(),
      uri: z.string(),
      contents: z.array(McpResourceContentBlockSchema)
    })
  },
  "mcp.getPrompt": {
    params: z.object({
      serverId: z.string().min(1),
      name: z.string().min(1),
      arguments: z.record(z.string(), z.string()).optional()
    }),
    result: McpPromptResultSchema
  },
  "skills.list": {
    params: z.object({}).optional(),
    result: z.array(SkillSummarySchema)
  },
  "skills.read": {
    params: z
      .object({
        id: z.string().min(1).optional(),
        path: z.string().min(1).optional()
      })
      .refine((val) => Boolean(val.id || val.path), {
        message: "Either id or path must be provided"
      }),
    result: z.object({
      id: z.string(),
      path: z.string(),
      content: z.string(),
      allowedTools: z.array(z.string().trim().min(1)).optional()
    })
  },
  "skills.toggle": {
    params: z.object({
      id: z.string().min(1),
      enabled: z.boolean()
    }),
    result: SkillSummarySchema
  },
  "skills.write": {
    params: z.object({
      id: z.string().trim().min(1),
      scope: AssetScopeSchema.default("project"),
      content: z.string(),
      mode: z.enum(["create", "edit"]).optional()
    }),
    result: SkillSummarySchema
  },
  "skills.import": {
    params: z.object({
      id: z.string().trim().min(1),
      scope: AssetScopeSchema.default("project"),
      files: z
        .array(
          z.object({
            relativePath: z.string().trim().min(1),
            content: z.string(),
            encoding: z.enum(["utf8", "base64"]).optional()
          })
        )
        .min(1),
      overwrite: z.boolean().optional()
    }),
    result: SkillSummarySchema
  },
  "skills.delete": {
    params: z.object({
      id: z.string().trim().min(1),
      scope: AssetScopeSchema.optional()
    }),
    result: z.object({
      deleted: z.boolean()
    })
  },
  "memories.list": {
    params: z.object({}).optional(),
    result: z.array(MemoryFileSummarySchema)
  },
  "memories.read": {
    params: z.object({
      path: z.string().min(1)
    }),
    result: z.object({
      path: z.string(),
      title: z.string(),
      scope: z.enum(["project", "global"]).default("project"),
      enabled: z.boolean().default(true),
      content: z.string(),
      tokensEstimate: z.number().int().nonnegative(),
      updatedAt: z.string().optional()
    })
  },
  "memories.write": {
    params: z.object({
      path: z.string().min(1),
      content: z.string()
    }),
    result: MemoryFileSummarySchema
  },
  "memories.toggle": {
    params: z.object({
      path: z.string().min(1),
      enabled: z.boolean()
    }),
    result: MemoryFileSummarySchema
  },
  "memories.delete": {
    params: z.object({
      path: z.string().min(1)
    }),
    result: z.object({
      deleted: z.boolean()
    })
  },
  "routine.list": {
    params: z.object({}).optional(),
    result: z.array(RoutineDefinitionSchema)
  },
  "routine.upsert": {
    params: RoutineDefinitionSchema,
    result: RoutineDefinitionSchema
  },
  "routine.delete": {
    params: z.object({ id: z.string() }),
    result: z.object({ deleted: z.boolean() })
  },
  "routine.trigger": {
    params: z.object({
      id: z.string(),
      trigger: z.enum(["cron", "webhook", "manual"]).default("manual")
    }),
    result: z.object({
      sessionId: z.string(),
      runId: z.string()
    })
  },
  "settings.get": {
    params: z.object({}).optional(),
    result: HarnessSettingsSchema
  },
  "settings.update": {
    params: HarnessSettingsPatchSchema,
    result: HarnessSettingsSchema
  },
  "provider.fetchModels": {
    params: z.object({
      providerId: z.string().optional(),
      type: LlmProviderIdSchema.optional(),
      baseUrl: z.string().optional(),
      apiKey: z.string().optional(),
      apiKeyEnv: z.string().optional()
    }),
    result: z.object({
      models: z.array(DiscoveredModelSchema)
    })
  },
  "modelCatalog.list": {
    params: ModelCatalogListQuerySchema.optional(),
    result: ModelCatalogResponseSchema
  },
  "modelCatalog.sync": {
    params: z.object({
      force: z.boolean().optional()
    }).optional(),
    result: z.object({
      syncStatus: ModelCatalogSyncStatusSchema,
      total: z.number().int().nonnegative()
    })
  },
  "modelCatalog.match": {
    params: z.object({
      modelKey: z.string().trim().min(1),
      providerType: LlmProviderIdSchema.optional(),
      limit: z.number().int().positive().max(20).optional()
    }),
    result: z.object({
      matches: z.array(ModelCatalogMatchResultSchema)
    })
  },
  "preset.list": {
    params: z.object({}).optional(),
    result: z.array(EnvironmentPresetSchema)
  },
  "preset.save": {
    params: EnvironmentPresetSchema,
    result: EnvironmentPresetSchema
  },
  "preset.delete": {
    params: z.object({ id: z.string().min(1) }),
    result: z.object({ deleted: z.boolean() })
  },
  "terminal.list": {
    params: z.object({
      sessionId: z.string().min(1)
    }),
    result: z.array(TerminalSessionSummarySchema)
  },
  "terminal.create": {
    params: z.object({
      sessionId: z.string().min(1),
      terminalId: TerminalIdSchema.optional(),
      title: z.string().trim().min(1).max(80).optional(),
      cwd: z.string().optional(),
      cols: z.number().int().positive().optional(),
      rows: z.number().int().positive().optional()
    }),
    result: TerminalSessionSummarySchema
  },
  "terminal.rename": {
    params: z.object({
      sessionId: z.string().min(1),
      terminalId: TerminalIdSchema,
      title: z.string().trim().min(1).max(80)
    }),
    result: TerminalSessionSummarySchema
  },
  "terminal.close": {
    params: z.object({
      sessionId: z.string().min(1),
      terminalId: TerminalIdSchema
    }),
    result: z.object({ closed: z.boolean() })
  },
  "usage.localSummary": {
    params: z
      .object({
        range: z.enum(["today", "7d", "30d"]).default("30d"),
        timezone: z.string().optional()
      })
      .optional(),
    result: LocalUsageSummarySchema
  },
  "usage.localHeatmap": {
    params: z
      .object({
        timezone: z.string().optional()
      })
      .optional(),
    result: LocalUsageHeatmapSchema
  },
  "trace.listRuns": {
    params: z.object({
      sessionId: z.string().min(1)
    }),
    result: z.object({
      runs: z.array(TraceRunSummarySchema)
    })
  },
  "trace.getRun": {
    params: z.object({
      sessionId: z.string().min(1),
      runId: z.string().min(1)
    }),
    result: z.object({
      run: TraceRunSummarySchema,
      spans: z.array(TraceSpanSummarySchema)
    })
  },
  "trace.getSpanPayload": {
    params: z.object({
      sessionId: z.string().min(1),
      spanId: z.string().min(1)
    }),
    result: z.object({
      payload: TraceSpanPayloadSchema.nullable()
    })
  },
  "trace.stats": {
    params: z.object({}).optional(),
    result: TraceStorageStatsSchema
  },
  "trace.clearPayloads": {
    params: z.object({}).optional(),
    result: z.object({
      clearedSpans: z.number().int().nonnegative(),
      freedBytes: z.number().int().nonnegative()
    })
  },
  "bot.list": {
    params: z.object({}).optional(),
    result: z.array(BotSummarySchema)
  },
  "bot.get": {
    params: z.object({
      botId: z.string().trim().min(1)
    }),
    result: BotDetailSchema
  },
  "bot.create": {
    params: z.object({
      name: z.string().trim().min(1).max(80),
      instructions: z.string().default(""),
      avatar: BotAvatarInputSchema.optional(),
      allowOwnerConnections: z.boolean().optional()
    }),
    result: z.object({
      bot: BotDetailSchema,
      session: SessionSummarySchema
    })
  },
  "bot.update": {
    params: z
      .object({
        botId: z.string().trim().min(1),
        name: z.string().trim().min(1).max(80).optional(),
        instructions: z.string().optional(),
        memoryContent: z.string().optional(),
        avatar: BotAvatarInputSchema.optional(),
        allowOwnerConnections: z.boolean().optional()
      })
      .strict(),
    result: BotDetailSchema
  },
  "bot.delete": {
    params: z.object({
      botId: z.string().trim().min(1)
    }),
    result: z.object({
      deleted: z.boolean()
    })
  },
  "session.updateParticipants": {
    params: z.object({
      sessionId: z.string().trim().min(1),
      addUserIds: z.array(z.string().trim().min(1)).optional(),
      addBotIds: z.array(z.string().trim().min(1)).optional(),
      removeParticipant: z
        .object({
          type: z.enum(["user", "bot"]),
          id: z.string().trim().min(1)
        })
        .optional()
    }),
    result: SessionSummarySchema
  },
  "bot.ticket.list": {
    params: z.object({
      botId: z.string().trim().min(1).optional(),
      sessionId: z.string().trim().min(1).optional(),
      includeEnded: z.boolean().default(true).optional()
    }),
    result: z.array(BotTicketCardSchema)
  },
  "bot.ticket.get": {
    params: z.object({
      botId: z.string().trim().min(1),
      ticketId: z.string().trim().min(1)
    }),
    result: BotTicketDetailSchema
  },
  "bot.ticket.stop": {
    params: z.object({
      botId: z.string().trim().min(1),
      ticketId: z.string().trim().min(1),
      reason: z.string().trim().max(300).optional()
    }),
    result: BotTicketCardSchema
  },
  "bot.ticket.retry": {
    params: z.object({
      botId: z.string().trim().min(1),
      ticketId: z.string().trim().min(1)
    }),
    result: BotTicketCardSchema
  },
  "bot.thread.unsubscribe": {
    params: z.object({
      botId: z.string().trim().min(1),
      thread: z.string().trim().min(1)
    }),
    result: z.object({
      unsubscribed: z.boolean()
    })
  },
  "session.thread.get": {
    params: z.object({
      sessionId: z.string().trim().min(1),
      rootMessageId: z.string().trim().min(1)
    }),
    result: z.object({
      rootEvent: HarnessEventEnvelopeSchema.nullable(),
      events: z.array(HarnessEventEnvelopeSchema),
      tickets: z.array(BotTicketCardSchema)
    })
  },
  "backgroundTask.list": {
    params: z.object({
      sessionId: z.string().trim().min(1)
    }),
    result: z.array(BackgroundTaskRecordSchema)
  },
  "backgroundTask.readOutput": {
    params: z.object({
      sessionId: z.string().trim().min(1),
      taskId: z.string().trim().min(1),
      offsetChars: z.number().int().nonnegative().optional(),
      limitChars: z.number().int().positive().max(262_144).optional(),
      tailChars: z.number().int().positive().max(262_144).optional()
    }),
    result: BackgroundTaskOutputPageSchema
  },
  "backgroundTask.stop": {
    params: z.object({
      sessionId: z.string().trim().min(1),
      taskId: z.string().trim().min(1),
      clientId: z.string().min(1).optional(),
      deviceLabel: z.string().max(120).optional()
    }),
    result: z.object({
      stopped: z.boolean(),
      task: BackgroundTaskRecordSchema.optional()
    })
  },
  "backgroundTask.stopAll": {
    params: z.object({
      sessionId: z.string().trim().min(1),
      clientId: z.string().min(1).optional(),
      deviceLabel: z.string().max(120).optional()
    }),
    result: z.object({
      stoppedCount: z.number().int().nonnegative()
    })
  }
} as const;

/**
 * 所有已注册的 JSON-RPC 方法名联合类型。
 * @author ding.shichen
 */
export type RpcMethodName = keyof typeof RpcMethodSchemas;
/**
 * 根据 JSON-RPC 方法名推导的入参类型。
 * @author ding.shichen
 */
export type RpcParams<M extends RpcMethodName> = z.infer<(typeof RpcMethodSchemas)[M]["params"]>;
/**
 * 根据 JSON-RPC 方法名推导的返回值类型。
 * @author ding.shichen
 */
export type RpcResult<M extends RpcMethodName> = z.infer<(typeof RpcMethodSchemas)[M]["result"]>;
