import type {
  AssetScope,
  EnvironmentInfo,
  EnvironmentPreset,
  GitBranchList,
  HarnessSettings,
  MemoryFileSummary,
  ReasoningEffort,
  RoutineDefinition,
  SessionWorktreeInfo,
  SessionWorktreeStatus,
  SkillSummary,
  WorkspaceStorageStats
} from "./models.js";
import type { HarnessEventEnvelope } from "./events.js";
import type { Project } from "./project.js";
import type { WorkspaceTreeNode } from "./rpc.js";
import type { SessionSearchParams, SessionSearchResponse } from "./session-search.js";
import type { SessionGroup, SessionStatus, SessionSummary } from "./state-machine.js";
import type {
  TraceRunSummary,
  TraceSpanPayload,
  TraceSpanSummary,
  TraceStorageStats
} from "./trace.js";
import type { WorkspaceMcpLoadResult } from "./workspace-mcp.js";

/**
 * 文件或目录条目基础信息。
 * @author ding.shichen
 */
export interface FileEntryInfo {
  /** 文件或目录路径 */
  path: string;
  /** 文件或目录名称 */
  name: string;
  /** 是否为目录 */
  isDir: boolean;
  /** 文件大小（字节） */
  size: number;
  /** 最后修改时间（ISO 字符串） */
  modifiedAt?: string;
}

/**
 * 文本正则搜索（grep）单条匹配结果。
 * @author ding.shichen
 */
export interface GrepMatch {
  /** 命中的文件路径 */
  path: string;
  /** 命中的行号（从 1 开始） */
  line: number;
  /** 命中行的文本内容 */
  text: string;
}

/**
 * 正则搜索（grep）扩展选项。
 * @author ding.shichen
 */
export interface GrepSearchOptions {
  /** 最大返回匹配条数上限 */
  maxMatches?: number;
  /** 是否包含被 `.gitignore` 等忽略规则排除的文件 */
  includeIgnored?: boolean;
}

/**
 * 正则搜索（grep）详细返回结果（包含截断标记与正则诊断错误）。
 * @author ding.shichen
 */
export interface GrepSearchResult {
  /** 匹配到的结果列表 */
  matches: GrepMatch[];
  /** 是否达到上限并被截断 */
  truncated: boolean;
  /** 错误或正则语法诊断信息 */
  error?: string;
}

/**
 * 文件路径匹配（glob）扩展选项。
 * @author ding.shichen
 */
export interface GlobSearchOptions {
  /** 最大返回条目上限 */
  limit?: number;
}

/**
 * 文件路径匹配（glob）详细返回结果。
 * @author ding.shichen
 */
export interface GlobSearchResult {
  /** 匹配到的文件条目（按修改时间倒序） */
  entries: FileEntryInfo[];
  /** 是否因超出上限而截断 */
  truncated: boolean;
  /** 截断前的总匹配文件数 */
  totalCount: number;
}

/**
 * 文本文件分页窗口读取选项。
 * @author ding.shichen
 */
export interface ReadTextWindowOptions {
  /** 起始行偏移（从 0 开始） */
  offset?: number;
  /** 最大读取行数 */
  limit?: number;
  /** 是否显式放开大文件默认阈值（仍受硬上限约束） */
  allowLarge?: boolean;
  /** 检测到 NUL 二进制字节时是否拒绝读取（默认 true） */
  rejectBinary?: boolean;
}

/**
 * 文本文件分页窗口读取结果（包含护栏截断与续读提示所需元数据）。
 * @author ding.shichen
 */
export interface ReadTextWindowResult {
  /** 实际读取到的文本内容 */
  content: string;
  /** 起始行号（从 1 开始；空文件时为 1） */
  startLine: number;
  /** 结束行号（从 1 开始；空文件时为 0） */
  endLine: number;
  /** 若仍有后续内容，建议下次续读的 0-based 行偏移 */
  nextOffset?: number;
  /** 文件末尾是否还有未读内容 */
  hasMore: boolean;
  /** 本次返回是否为部分视图（如 offset > 0 或未读至文件末尾） */
  partial: boolean;
  /** 是否因字节或估算 Token 预算提前截断 */
  truncatedByBudget: boolean;
  /** 文件实际总字节数 */
  fileSizeBytes: number;
  /** 若已扫描到文件末尾，记录文件总行数 */
  totalLines?: number;
  /** 最后一行只返回了前缀，不计入可编辑范围 */
  incompleteLastLine?: boolean;
  /** 与文本快照绑定的版本标识，不提供时不得用于受保护的写入 */
  revision?: string;
}

/** 在同文件写入队列内校验当前快照，并在写回成功后更新读状态。 */
export type PrepareTextFileMutation = (
  snapshot: { content: string; revision: string } | null
) => { error: string } | { content: string; onCommit?: (revision: string) => void };

/**
 * 文件写入操作结果。
 * @author ding.shichen
 */
export interface WriteFileResult {
  /** 写入失败时的错误信息 */
  error?: string;
  /** 成功写入的目标文件路径 */
  path?: string;
}

/**
 * 文件局部编辑操作结果。
 * @author ding.shichen
 */
export interface EditFileResult {
  /** 编辑失败时的错误信息 */
  error?: string;
  /** 成功编辑的目标文件路径 */
  path?: string;
  /** 实际替换匹配的次数 */
  occurrences?: number;
}

/**
 * Shell 命令执行选项。
 * @author ding.shichen
 */
export interface ShellExecuteOptions {
  /** 命令执行的工作目录 */
  cwd?: string;
  /** 执行超时时间（毫秒） */
  timeoutMs?: number;
  /** 追加或覆盖的环境变量 */
  env?: Record<string, string>;
  /** 可选结构化可执行文件与参数数组；驱动支持时直接以 `shell: false` 启动，避免空格路径与命令行注入风险 */
  argv?: {
    file: string;
    args: readonly string[];
  };
  /** 用于取消命令执行的中止信号 */
  signal?: AbortSignal;
  /** 实时输出流回调 */
  onOutput?: (stream: "stdout" | "stderr", chunk: string) => void;
}

/**
 * Shell 命令执行结果。
 * @author ding.shichen
 */
export interface ShellExecuteResult {
  /** 合并后的命令输出文本 */
  output: string;
  /** 进程退出码（被信号终止或超时时可能为 null） */
  exitCode: number | null;
  /** 输出是否因超出上限而被截断 */
  truncated: boolean;
}

/**
 * 交互式伪终端（PTY）会话句柄。
 * @author ding.shichen
 */
export interface PtyHandle {
  /** PTY 会话唯一标识 */
  id: string;
  /** 向伪终端写入输入数据 */
  write: (data: string) => void;
  /** 调整伪终端窗口行列尺寸 */
  resize: (cols: number, rows: number) => void;
  /** 强制终止伪终端进程 */
  kill: () => void;
  /** 订阅伪终端输出数据，返回取消订阅函数 */
  onData: (cb: (data: string) => void) => () => void;
  /** 订阅伪终端退出事件，返回取消订阅函数 */
  onExit: (cb: (code: number) => void) => () => void;
}

/**
 * 工作区路径搜索参数，供输入框 `@` 文件补全等场景实时检索深层路径。
 * @author ding.shichen
 */
export interface WorkspacePathSearchOptions {
  /** 返回路径数量上限 */
  limit?: number;
  /** 最大递归目录深度 */
  maxDepth?: number;
  /** 单次扫描的最大条目上限（防大目录卡顿） */
  maxEntries?: number;
}

/**
 * 工作区路径搜索结果。
 * @author ding.shichen
 */
export interface WorkspacePathSearchResult {
  /** 命中的工作区相对路径列表（统一以 `/` 开头） */
  paths: string[];
  /** 是否因命中扫描上限或结果数量上限而发生截断 */
  truncated: boolean;
}

/**
 * 文件系统驱动接口，抽象本地或沙箱中的文件读写、搜索与目录树能力。
 * @author ding.shichen
 */
export interface IFileSystemDriver {
  /** 驱动实例标识 */
  readonly id: string;
  /** 获取当前工作区根路径 */
  getRootPath(): string;
  /** 切换当前工作区根路径 */
  setRootPath(rootPath: string): Promise<void>;
  /** 返回绑定到指定根路径的独立文件系统驱动实例（不修改当前共享驱动根路径） */
  withRootPath?(rootPath: string): IFileSystemDriver;
  /** 返回绑定到指定主根路径及额外授权根目录集合的独立文件系统驱动实例 */
  withAdditionalRoots?(
    rootPath: string,
    additionalRoots: readonly string[]
  ): IFileSystemDriver;
  /** 获取当前驱动额外授权访问的工作目录根路径列表 */
  getAdditionalRoots?(): readonly string[];
  /** 列出指定目录下的文件与子目录条目 */
  lsInfo(dirPath: string): Promise<FileEntryInfo[]>;
  /** 获取单个文件或目录的基础元数据（大小、是否为目录、修改时间） */
  stat?(filePath: string): Promise<FileEntryInfo>;
  /** 读取文件内容，支持按行偏移与行数限制 */
  read(filePath: string, offset?: number, limit?: number): Promise<string>;
  /** 按护栏窗口流式读取文本文件，返回部分视图与续读元数据 */
  readWindow?(filePath: string, options?: ReadTextWindowOptions): Promise<ReadTextWindowResult>;
  /** 读取文件原始行数组及创建/修改时间戳 */
  readRaw(filePath: string): Promise<{ content: string[]; createdAt: string; modifiedAt: string }>;
  /** 读取文件原始字节内容（用于图片、PDF、压缩包等二进制文件） */
  readBinary?(filePath: string): Promise<Uint8Array>;
  /** 写入完整文件内容（覆盖或新建） */
  write(filePath: string, content: string): Promise<WriteFileResult>;
  /** 在同文件队列内读取、校验并写回同一快照；不提供时由后端适配器兼容。 */
  mutateText?(filePath: string, prepare: PrepareTextFileMutation): Promise<WriteFileResult>;
  /** 写入文件原始字节内容（覆盖或新建，自动创建父目录） */
  writeBinary?(filePath: string, content: Uint8Array): Promise<WriteFileResult>;
  /** 对文件内容执行字符串替换编辑 */
  edit(
    filePath: string,
    oldString: string,
    newString: string,
    replaceAll?: boolean
  ): Promise<EditFileResult>;
  /** 按 glob 模式匹配文件或目录条目 */
  globInfo(pattern: string, dirPath?: string): Promise<FileEntryInfo[]>;
  /** 按 glob 模式匹配文件或目录条目，并返回截断标记与总数 */
  globDetailed?(
    pattern: string,
    dirPath?: string,
    options?: GlobSearchOptions
  ): Promise<GlobSearchResult>;
  /** 按正则表达式搜索文件内容 */
  grepRaw(
    pattern: string,
    dirPath?: string | null,
    glob?: string | null
  ): Promise<GrepMatch[] | string>;
  /** 按正则表达式搜索文件内容，并返回截断标记与结构化诊断 */
  grepDetailed?(
    pattern: string,
    dirPath?: string | null,
    glob?: string | null,
    options?: GrepSearchOptions
  ): Promise<GrepSearchResult>;
  /** 判断指定路径是否存在 */
  exists(filePath: string): Promise<boolean>;
  /** 删除工作区内的指定文件（用于检查点回合回退还原新建文件） */
  delete?(filePath: string): Promise<WriteFileResult>;
  /** 获取工作区目录树结构 */
  tree(dirPath?: string, maxDepth?: number): Promise<WorkspaceTreeNode[]>;
  /** 按关键字实时搜索工作区文件与目录路径（供 `@` 补全突破浅层目录树限制） */
  searchPaths?(
    query: string,
    options?: WorkspacePathSearchOptions
  ): Promise<WorkspacePathSearchResult>;
}

/**
 * Shell 执行驱动接口，提供非交互命令执行与可选的 PTY 终端能力。
 * @author ding.shichen
 */
export interface IShellDriver {
  /** 驱动实例标识 */
  readonly id: string;
  /** 执行单次 Shell 命令 */
  execute(command: string, options?: ShellExecuteOptions): Promise<ShellExecuteResult>;
  /** 启动交互式伪终端会话（可选能力） */
  spawnPty?(options?: { cwd?: string; cols?: number; rows?: number }): Promise<PtyHandle>;
}

/**
 * 浏览器自动化阻塞检测信息（如验证码、登录页、二次验证）。
 * @author ding.shichen
 */
export interface BrowserBlockerInfo {
  /** 是否检测到人工接管阻塞 */
  blocked: boolean;
  /** 阻塞原因分类 */
  reason?: "captcha" | "login" | "mfa";
  /** 当前页面 URL */
  url: string;
  /** 附加提示说明 */
  message?: string;
}

/**
 * 浏览器单步操作返回结果。
 * @author ding.shichen
 */
export interface BrowserActionResult {
  /** 操作后当前页面 URL */
  url: string;
  /** 当前页面标题 */
  title?: string;
  /** 页面文本内容摘要 */
  textSummary?: string;
  /** 页面截图 Base64 编码 */
  screenshotBase64?: string;
  /** 阻塞检测结果（若触发接管条件） */
  blocker?: BrowserBlockerInfo;
}

/**
 * 浏览器驱动接管通道描述信息。
 * @author ding.shichen
 */
export interface BrowserTakeoverChannelInfo {
  channel: "vnc" | "cdp_screencast";
  leaseId?: string;
  vncUrl?: string;
}

/**
 * 浏览器驱动接口，封装导航、点击、输入、滚动、按键、多模态截图与人工接管能力。
 * @author ding.shichen
 */
export interface IBrowserDriver {
  /** 是否具备图形界面（如 VNC / CDP Screencast）接管能力 */
  readonly isGuiCapable: boolean;
  /** 获取可用于人工接管的 VNC 端点地址 */
  getVncEndpoint(): string | undefined;
  /** 获取当前活跃的浏览器接管通道与租约信息（供 Browser Pool 路由使用） */
  getTakeoverInfo?(): BrowserTakeoverChannelInfo | undefined;
  /** 查询当前驱动是否正处于人工接管打开状态（用于 LangGraph 中断恢复协调与防重复开启） */
  isTakeoverActive?(): boolean;
  /** 按需为远程浏览器驱动绑定租约作用域（例如 Bot 工单上下文） */
  withLeaseScope?(scope: {
    scopeKind: "bot" | "session_space" | "user_workspace";
    scopeId: string;
    ticketId?: string;
    sessionId?: string;
    callbackToken?: string;
  }): IBrowserDriver;
  /** 导航至指定 URL */
  navigate(url: string): Promise<BrowserActionResult>;
  /** 点击指定选择器匹配的元素 */
  click(selector: string): Promise<BrowserActionResult>;
  /** 向指定选择器匹配的输入框输入文本 */
  type(selector: string, text: string): Promise<BrowserActionResult>;
  /** 滚动当前页面（正数向下，负数向上） */
  scroll?(deltaY: number, deltaX?: number): Promise<BrowserActionResult>;
  /** 向当前焦点元素发送键盘按键（如 Enter、Escape、Tab、ArrowDown） */
  pressKey?(key: string): Promise<BrowserActionResult>;
  /** 等待指定毫秒（最长受驱动限制）并返回当前页面摘要 */
  waitFor?(ms: number): Promise<BrowserActionResult>;
  /** 截取当前页面截图（供视觉模型直接阅读或接管预览） */
  screenshot(options?: { fullPage?: boolean; format?: "png" | "jpeg"; quality?: number }): Promise<{
    base64: string;
    url: string;
    title?: string;
    mimeType?: "image/png" | "image/jpeg";
  }>;
  /** 获取当前页面快照（URL、标题、文本内容及阻塞状态） */
  snapshot(): Promise<{ url: string; title: string; content: string; blocker: BrowserBlockerInfo }>;
  /** 检测当前页面是否存在验证码、登录或 MFA 阻塞 */
  detectBlocker(): Promise<BrowserBlockerInfo>;
  /** 开启原地人工接管（按需拉起槽位 VNC 并延长租约 TTL） */
  beginTakeover?(reason: "captcha" | "login" | "mfa" | "manual", url?: string): Promise<{
    leaseId?: string;
    vncUrl?: string;
    channel?: "vnc" | "cdp_screencast";
    screenshotBase64?: string;
    expiresAt?: string;
  }>;
  /** 结束人工接管（关闭 VNC 并持久化最新登录态） */
  endTakeover?(resolution: "resumed" | "aborted"): Promise<void>;
  /** 关闭浏览器驱动并释放资源 */
  close(): Promise<void>;
}

/**
 * 键值存储单条记录结构。
 * @author ding.shichen
 */
export interface StoreEntryRecord {
  /** 命名空间路径段数组 */
  namespace: string[];
  /** 记录键名 */
  key: string;
  /** 存储的 JSON 对象值 */
  value: Record<string, unknown>;
  /** 创建时间（ISO 字符串） */
  createdAt: string;
  /** 更新时间（ISO 字符串） */
  updatedAt: string;
}

/**
 * 命名空间键值存储接口，供 LangGraph Store 适配与持久化使用。
 * @author ding.shichen
 */
export interface IKeyValueStore {
  /** 读取指定命名空间与键名的记录 */
  get(namespace: string[], key: string): Promise<StoreEntryRecord | null>;
  /** 写入或更新指定命名空间与键名的记录 */
  put(namespace: string[], key: string, value: Record<string, unknown>): Promise<void>;
  /** 删除指定命名空间与键名的记录 */
  delete(namespace: string[], key: string): Promise<void>;
  /** 按命名空间前缀分页列举记录 */
  list(namespacePrefix: string[], limit?: number, offset?: number): Promise<StoreEntryRecord[]>;
}

/**
 * 会话更新补丁类型，支持部分字段更新以及将 `groupId` 显式置为 `null` 以移出分组。
 * @author ding.shichen
 */
export type SessionUpdatePatch = Partial<
  Pick<
    SessionSummary,
    | "title"
    | "status"
    | "permissionMode"
    | "workspaceRoot"
    | "isScratchWorkspace"
    | "modelId"
    | "lastSeq"
    | "isUnread"
    | "isPinned"
    | "isArchived"
    | "isMuted"
    | "updatedAt"
    | "lastUserMessageAt"
  >
> & {
  groupId?: string | null;
  projectId?: string | null;
  reasoningEffort?: ReasoningEffort | null;
  worktree?: SessionWorktreeInfo | null;
};

/**
 * 会话元数据持久化仓储接口。
 * @author ding.shichen
 */
export interface ISessionRepository {
  /** 创建新会话记录 */
  create(session: SessionSummary): Promise<SessionSummary>;
  /** 根据会话 ID 查询会话摘要 */
  get(sessionId: string): Promise<SessionSummary | null>;
  /** 列出全部会话摘要 */
  list(): Promise<SessionSummary[]>;
  /** 按补丁字段更新会话元数据 */
  update(sessionId: string, patch: SessionUpdatePatch): Promise<SessionSummary>;
  /** 根据会话 ID 删除会话 */
  delete(sessionId: string): Promise<boolean>;
  /** 批量清理全部企业合规临时会话及其关联事件/搜索索引记录 */
  purgeEphemeral?(): Promise<number>;
  /** 更新会话运行状态 */
  setStatus(sessionId: string, status: SessionStatus): Promise<SessionSummary>;
}

/**
 * 会话自定义分组更新补丁类型。
 * @author ding.shichen
 */
export type SessionGroupUpdatePatch = Partial<
  Pick<
    SessionGroup,
    "name" | "description" | "systemInstructions" | "references" | "sortOrder" | "updatedAt"
  >
>;

/**
 * 会话自定义分组持久化仓储接口。
 * @author ding.shichen
 */
export interface ISessionGroupRepository {
  /** 列出全部会话分组 */
  list(): Promise<SessionGroup[]>;
  /** 根据分组 ID 查询分组详情 */
  get(groupId: string): Promise<SessionGroup | null>;
  /** 创建新会话分组 */
  create(group: SessionGroup): Promise<SessionGroup>;
  /** 重命名指定会话分组 */
  rename(groupId: string, name: string): Promise<SessionGroup>;
  /** 更新分组名称、简介、专属指令及参考资料 */
  update(groupId: string, patch: SessionGroupUpdatePatch): Promise<SessionGroup>;
  /** 删除指定会话分组 */
  delete(groupId: string): Promise<boolean>;
}

/**
 * 会话事件日志存储接口，支持追加、按序号回放与实时订阅。
 * @author ding.shichen
 */
export interface IEventLogStore {
  /** 向指定会话追加一条事件并返回封装后的事件信封 */
  append(
    sessionId: string,
    runId: string,
    event: HarnessEventEnvelope["event"]
  ): Promise<HarnessEventEnvelope>;
  /** 读取指定序号之后的会话历史事件 */
  readAfter(sessionId: string, afterSeq?: number): Promise<HarnessEventEnvelope[]>;
  /** 按事件类型读取指定会话最近一条匹配事件，避免为轻量状态探测扫描全量历史 */
  readLatestByType?(
    sessionId: string,
    eventType: HarnessEventEnvelope["event"]["type"]
  ): Promise<HarnessEventEnvelope | null>;
  /** 批量按事件类型读取多个会话各自最近一条匹配事件，避免冷启动列表时逐会话扫描 */
  readLatestByTypeBatch?(
    sessionIds: readonly string[],
    eventType: HarnessEventEnvelope["event"]["type"]
  ): Promise<Map<string, HarnessEventEnvelope>>;
  /** 按事件类型与可选序号区间分页读取事件（利用事件类型索引，避免全量扫描无关事件） */
  readByTypes?(
    sessionId: string,
    eventTypes: readonly HarnessEventEnvelope["event"]["type"][],
    options?: {
      afterSeq?: number;
      maxSeqInclusive?: number;
      limit?: number;
      order?: "asc" | "desc";
    }
  ): Promise<HarnessEventEnvelope[]>;
  /** 截断指定序号之后的历史事件并同步维护检索索引，保持序号单调递增 */
  truncateAfter?(
    sessionId: string,
    maxSeqInclusive: number
  ): Promise<{ deletedCount: number; nextSeqBase: number }>;
  /** 订阅指定会话的实时事件推送，返回取消订阅函数 */
  subscribe(
    sessionId: string,
    listener: (envelope: HarnessEventEnvelope) => void
  ): () => void;
}

/**
 * 定时/Webhook 自动化任务（Routine）持久化仓储接口。
 * @author ding.shichen
 */
export interface IRoutineRepository {
  /** 列出全部自动化任务定义 */
  list(): Promise<RoutineDefinition[]>;
  /** 根据任务 ID 查询自动化任务 */
  get(id: string): Promise<RoutineDefinition | null>;
  /** 新增或更新自动化任务定义 */
  upsert(routine: RoutineDefinition): Promise<RoutineDefinition>;
  /** 删除指定自动化任务 */
  delete(id: string): Promise<boolean>;
}

/**
 * 系统设置与环境预设持久化仓储接口。
 * @author ding.shichen
 */
export interface ISettingsRepository {
  /** 读取已持久化的全局设置 */
  get(): Promise<HarnessSettings | null>;
  /** 保存全局设置 */
  save(settings: HarnessSettings): Promise<HarnessSettings>;
  /** 列出全部环境预设模板 */
  listPresets(): Promise<EnvironmentPreset[]>;
  /** 保存环境预设模板 */
  savePreset(preset: EnvironmentPreset): Promise<EnvironmentPreset>;
  /** 删除指定环境预设模板 */
  deletePreset(id: string): Promise<boolean>;
}

/**
 * 执行追踪仓储接口，负责轮次摘要、步骤跨度与按需懒加载详细载荷的持久化及容量治理。
 * @author ding.shichen
 */
export interface ITraceRepository {
  /** 新增或更新单轮执行汇总摘要 */
  upsertRun(run: TraceRunSummary): Promise<void>;
  /** 新增或更新单个执行跨度，并在开启深度追踪时保存详细载荷与触发 FIFO 容量裁剪 */
  upsertSpan(
    span: TraceSpanSummary,
    payload?: TraceSpanPayload | null,
    options?: { maxStorageBytes?: number }
  ): Promise<void>;
  /** 列出指定会话下的全部执行轮次摘要（按开始时间倒序或正序） */
  listRunsBySession(sessionId: string): Promise<TraceRunSummary[]>;
  /** 查询单轮执行汇总及其全部步骤跨度摘要 */
  getRunDetail(
    sessionId: string,
    runId: string
  ): Promise<{ run: TraceRunSummary; spans: TraceSpanSummary[] } | null>;
  /** 按需懒加载单个跨度的完整提示词或工具输入输出载荷 */
  getSpanPayload(sessionId: string, spanId: string): Promise<TraceSpanPayload | null>;
  /** 统计本地/沙箱追踪存储占用 */
  getStorageStats(options?: { maxStorageBytes?: number; traceLogPath?: string }): Promise<TraceStorageStats>;
  /** 按上限裁剪最旧详细载荷，或一键清空全部大体积载荷（保留轻量指标骨架） */
  prunePayloads(options: {
    maxBytes?: number;
    clearAll?: boolean;
  }): Promise<{ clearedSpans: number; freedBytes: number }>;
}

/**
 * 本地项目更新补丁类型。
 * @author ding.shichen
 */
export interface ProjectUpdatePatch {
  name?: string;
  lastUsedAt?: string;
  updatedAt?: string;
}

/**
 * 本地项目（Project）持久化仓储接口，支持项目及关联多目录 CRUD 与存量迁移导入。
 * @author ding.shichen
 */
export interface IProjectRepository {
  /** 列出全部项目（含关联工作目录） */
  list(): Promise<Project[]>;
  /** 根据项目 ID 查询单个项目 */
  get(projectId: string): Promise<Project | null>;
  /** 创建项目并初始化关联工作目录 */
  create(input: {
    id?: string;
    name: string;
    directoryPaths?: readonly string[];
  }): Promise<Project>;
  /** 更新项目名称或最近使用时间 */
  update(projectId: string, patch: ProjectUpdatePatch): Promise<Project>;
  /** 删除项目并将该项目下历史会话归属转为无项目（`projectId = null`） */
  delete(projectId: string): Promise<{ deleted: boolean; detachedSessionCount: number }>;
  /** 向项目新增一个关联工作目录 */
  addDirectory(
    projectId: string,
    dirPath: string,
    options?: { isPrimary?: boolean }
  ): Promise<Project>;
  /** 从项目移除一个关联工作目录（按目录 ID 或路径匹配；删主目录时自动顺延） */
  removeDirectory(projectId: string, directoryIdOrPath: string): Promise<Project>;
  /** 将指定关联工作目录设为项目主目录 */
  setPrimaryDirectory(projectId: string, directoryIdOrPath: string): Promise<Project>;
  /** 将旧版历史目录路径列表去重导入为初始项目 */
  importLegacyPaths?(paths: readonly string[]): Promise<{ created: Project[]; total: number }>;
}

/**
 * 持久化驱动聚合接口，统一暴露检查点、键值存储与各类业务仓储。
 * @author ding.shichen
 */
export interface IPersistenceDriver {
  /** 由 driver-local 与 driver-sandbox（均为 SqliteSaver）提供的 LangGraph BaseCheckpointSaver 实例 */
  readonly checkpointer: unknown;
  /** 可选的 LangGraph BaseStore 实例；若未提供，harness-core 会适配 `kvStore` */
  readonly langgraphStore?: unknown;
  /** 命名空间键值存储实例 */
  readonly kvStore: IKeyValueStore;
  /** 会话元数据仓储 */
  readonly sessions: ISessionRepository;
  /** 会话分组仓储 */
  readonly sessionGroups: ISessionGroupRepository;
  /** 可选的本地项目仓储（由本地守护进程提供） */
  readonly projects?: IProjectRepository;
  /** 会话事件日志存储 */
  readonly events: IEventLogStore;
  /** 自动化任务仓储 */
  readonly routines: IRoutineRepository;
  /** 全局设置与预设仓储 */
  readonly settings: ISettingsRepository;
  /** 可选的执行追踪与性能分析仓储 */
  readonly traces?: ITraceRepository;
  /** 可选原生全文检索入口（SQLite FTS5 实现）；未提供时引擎回退至事件流检索 */
  searchSessions?(params: SessionSearchParams): Promise<SessionSearchResponse>;
  /** 可选裁剪指定会话的废弃中间节点检查点，仅保留回合检查点与最新检查点以防数据库膨胀 */
  pruneSessionCheckpoints?(
    sessionId: string,
    options?: { keepCheckpointIds?: readonly string[]; keepLatestCount?: number }
  ): Promise<{ deletedCheckpoints: number; deletedWrites: number }>;
  /** 关闭持久化连接并释放资源 */
  close(): Promise<void>;
}

export interface CreateGitWorktreeOptions {
  /** 当前工作区根目录（或链接 worktree 目录） */
  workspaceRoot: string;
  /** 关联会话 ID */
  sessionId: string;
  /** 会话标题（用于生成可读分支后缀） */
  title?: string;
  /** 默认分支前缀（如 th/） */
  branchPrefix?: string;
  /** 显式指定的分支名（可选） */
  branchName?: string;
}

export interface RemoveGitWorktreeOptions {
  worktree: SessionWorktreeInfo;
  force?: boolean;
  deleteBranch?: boolean;
}

export interface RemoveGitWorktreeResult {
  removed: boolean;
  branchDeleted: boolean;
}

/**
 * 导入技能目录时的单个相对文件条目。
 * @author ding.shichen
 */
export interface SkillImportFileEntry {
  relativePath: string;
  content: string;
  /** 文件内容编码：默认 `"utf8"`；二进制资源可使用 `"base64"` 无损传输。 */
  encoding?: "utf8" | "base64";
}

/**
 * 在指定作用域创建、编辑或导入技能的输入参数。
 * @author ding.shichen
 */
export interface WriteSkillFileInput {
  id: string;
  scope?: AssetScope;
  content?: string;
  mode?: "create" | "edit";
  files?: SkillImportFileEntry[];
  overwrite?: boolean;
}

/**
 * 驱动侧按优先级解析后的技能物理根目录元数据。
 * @author ding.shichen
 */
export interface ResolvedSkillRoot {
  /** 技能目录标识 */
  skillId: string;
  /** 生效技能所属作用域 */
  scope: AssetScope;
  /** 技能目录绝对路径 */
  skillRootAbs: string;
  /** 经 realpath 规范化后的真实技能目录绝对路径 */
  realSkillRootAbs: string;
}

/**
 * 驱动侧按优先级解析后的技能内部真实文件路径元数据（防路径穿越与符号链接逃逸）。
 * @author ding.shichen
 */
export interface ResolvedSkillFile extends ResolvedSkillRoot {
  /** 目标文件的真实绝对路径 */
  fileAbs: string;
  /** 相对于技能根目录的 POSIX 路径（如 `scripts/run.py`） */
  relativePath: string;
  /** 对应的只读虚拟技能路径（如 `/skills/demo/scripts/run.py`） */
  virtualPath: string;
}

/**
 * 会话级 Plan 方案文件存储句柄（隔离在用户工作区外，默认落在 `~/.tracking-harness/plans/<sessionId>/` 或沙箱 `/data/plans/<sessionId>/`）。
 * @author ding.shichen
 */
export interface SessionPlanStorageHandle {
  /** 绑定到当前会话 Plan 目录的隔离文件系统驱动（支持惰性建目录与防符号链接逃逸） */
  readonly fs: IFileSystemDriver;
  /** 将虚拟计划路径（如 `/plans/auth.md`）格式化为脱敏后的实际存储展示路径 */
  formatDisplayPath(virtualPlanPath: string): string;
}

/**
 * 运行环境元数据驱动接口，提供工作区信息、技能与记忆文件发现及存储统计。
 * @author ding.shichen
 */
export interface IEnvMetadataDriver {
  /** 获取指定工作区根路径的运行环境元数据 */
  getEnvironmentInfo(activeRoot: string): Promise<EnvironmentInfo>;
  /** 列出指定工作区目录所在 Git 仓库的本地分支 */
  listGitBranches?(workspaceRoot: string): Promise<GitBranchList>;
  /** 在指定工作区目录切换 Git 本地分支，返回切换后的最新环境元数据 */
  checkoutGitBranch?(workspaceRoot: string, branch: string): Promise<EnvironmentInfo>;
  /** 为会话创建独立 Git Worktree */
  createGitWorktree?(options: CreateGitWorktreeOptions): Promise<SessionWorktreeInfo>;
  /** 检查会话绑定的 Git Worktree 实时状态与未提交/未合并情况 */
  inspectGitWorktree?(worktree: SessionWorktreeInfo): Promise<SessionWorktreeStatus>;
  /** 安全移除会话绑定的 Git Worktree */
  removeGitWorktree?(options: RemoveGitWorktreeOptions): Promise<RemoveGitWorktreeResult>;
  /** 扫描并列出工作区内的可用技能（Skill） */
  listSkills(workspaceRoot: string): Promise<SkillSummary[]>;
  /** 列出指定虚拟技能路径下的直接子目录与文件条目 */
  listSkillEntries?(workspaceRoot: string, relativePath: string): Promise<FileEntryInfo[] | null>;
  /** 读取指定虚拟技能路径下的文件内容 */
  readSkillFile?(workspaceRoot: string, relativePath: string): Promise<string | null>;
  /** 按优先级列出当前工作区各生效技能对应的真实物理根目录（用于识别混用路径，不直接暴露给模型） */
  listResolvedSkillRoots?(workspaceRoot: string): Promise<ResolvedSkillRoot[]>;
  /** 按技能标识与相对路径安全解析生效技能内的真实文件路径（用于受控执行技能脚本） */
  resolveSkillFilePath?(
    workspaceRoot: string,
    skillId: string,
    relativePath: string
  ): Promise<ResolvedSkillFile | null>;
  /** 在指定作用域安全创建、更新或导入技能目录及 SKILL.md 文件 */
  writeSkillFile?(workspaceRoot: string, input: WriteSkillFileInput): Promise<SkillSummary>;
  /** 在可写作用域目录内安全删除指定技能目录（拒绝路径穿越与符号链接逃逸） */
  deleteSkill?(workspaceRoot: string, id: string, scope?: AssetScope): Promise<boolean>;
  /** 扫描并列出工作区内的记忆文件 */
  listMemoryFiles(workspaceRoot: string): Promise<MemoryFileSummary[]>;
  /** 安全读取指定虚拟记忆文件（如 `/memories/AGENTS.md`）的内容 */
  readMemoryFile?(workspaceRoot: string, memoryPath: string): Promise<string | null>;
  /** 安全写入指定虚拟记忆文件并刷新其摘要元数据 */
  writeMemoryFile?(
    workspaceRoot: string,
    memoryPath: string,
    content: string
  ): Promise<MemoryFileSummary>;
  /** 安全删除白名单内的虚拟记忆文件（拒绝路径穿越与符号链接逃逸） */
  deleteMemoryFile?(workspaceRoot: string, memoryPath: string): Promise<boolean>;
  /** 获取工作区磁盘存储占用统计（可选能力） */
  getStorageStats?(workspaceRoot: string): Promise<WorkspaceStorageStats>;
  /** 读取并校验工作区根目录下的 `.tracking-harness/mcp.json` 项目级 MCP 配置（可选能力） */
  loadWorkspaceMcpConfig?(workspaceRoot: string): Promise<WorkspaceMcpLoadResult>;
  /** 获取驱动私有的持久化数据目录（如 ~/.tracking-harness 或 /data），纯内存模式返回 undefined */
  getDataDir?(): string | undefined;
  /** 获取指定会话的 Plan 方案存储句柄；纯内存模式返回 undefined（由引擎使用会话隔离内存存储） */
  getSessionPlanStorage?(
    sessionId: string,
    workspaceRoot?: string
  ): SessionPlanStorageHandle | undefined;
  /** 安全删除指定会话在磁盘上的 Plan 目录（用于会话删除时同步清理） */
  deleteSessionPlans?(sessionId: string): Promise<boolean>;
  /** 为无项目/无目录会话准备并返回隔离临时工作空间路径（如 ~/.tracking-harness/scratch/<sessionId>） */
  getSessionScratchDir?(sessionId: string): Promise<string> | string;
  /** 安全删除指定会话的隔离临时工作空间目录 */
  deleteSessionScratchDir?(sessionId: string): Promise<boolean>;
}

/**
 * Harness 宿主驱动顶层接口，聚合文件系统、Shell、浏览器、持久化与环境元数据驱动。
 * @author ding.shichen
 */
export interface IHarnessDriver {
  /** 驱动运行模式（本地模式 / 沙箱模式） */
  readonly mode: "local" | "sandbox";
  /** 文件系统驱动 */
  readonly fs: IFileSystemDriver;
  /** Shell 执行驱动 */
  readonly shell: IShellDriver;
  /** 浏览器驱动（部分运行模式可能未启用） */
  readonly browser?: IBrowserDriver;
  /** 持久化驱动 */
  readonly persistence: IPersistenceDriver;
  /** 运行环境元数据驱动 */
  readonly env: IEnvMetadataDriver;
  /** 关闭全部底层驱动并释放资源 */
  close(): Promise<void>;
}
