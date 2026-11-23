import type {
  EnvironmentInfo,
  EnvironmentPreset,
  HarnessSettings,
  MemoryFileSummary,
  RoutineDefinition,
  SkillSummary,
  WorkspaceStorageStats
} from "./models.js";
import type { HarnessEventEnvelope } from "./events.js";
import type { WorkspaceTreeNode } from "./rpc.js";
import type { SessionGroup, SessionStatus, SessionSummary } from "./state-machine.js";

export interface FileEntryInfo {
  path: string;
  name: string;
  isDir: boolean;
  size: number;
  modifiedAt?: string;
}

export interface GrepMatch {
  path: string;
  line: number;
  text: string;
}

export interface WriteFileResult {
  error?: string;
  path?: string;
}

export interface EditFileResult {
  error?: string;
  path?: string;
  occurrences?: number;
}

export interface ShellExecuteOptions {
  cwd?: string;
  timeoutMs?: number;
  env?: Record<string, string>;
  signal?: AbortSignal;
  onOutput?: (stream: "stdout" | "stderr", chunk: string) => void;
}

export interface ShellExecuteResult {
  output: string;
  exitCode: number | null;
  truncated: boolean;
}

export interface PtyHandle {
  id: string;
  write: (data: string) => void;
  resize: (cols: number, rows: number) => void;
  kill: () => void;
  onData: (cb: (data: string) => void) => () => void;
  onExit: (cb: (code: number) => void) => () => void;
}

export interface IFileSystemDriver {
  readonly id: string;
  getRootPath(): string;
  setRootPath(rootPath: string): Promise<void>;
  lsInfo(dirPath: string): Promise<FileEntryInfo[]>;
  read(filePath: string, offset?: number, limit?: number): Promise<string>;
  readRaw(filePath: string): Promise<{ content: string[]; createdAt: string; modifiedAt: string }>;
  write(filePath: string, content: string): Promise<WriteFileResult>;
  edit(
    filePath: string,
    oldString: string,
    newString: string,
    replaceAll?: boolean
  ): Promise<EditFileResult>;
  globInfo(pattern: string, dirPath?: string): Promise<FileEntryInfo[]>;
  grepRaw(
    pattern: string,
    dirPath?: string | null,
    glob?: string | null
  ): Promise<GrepMatch[] | string>;
  exists(filePath: string): Promise<boolean>;
  tree(dirPath?: string, maxDepth?: number): Promise<WorkspaceTreeNode[]>;
}

export interface IShellDriver {
  readonly id: string;
  execute(command: string, options?: ShellExecuteOptions): Promise<ShellExecuteResult>;
  spawnPty?(options?: { cwd?: string; cols?: number; rows?: number }): Promise<PtyHandle>;
}

export interface BrowserBlockerInfo {
  blocked: boolean;
  reason?: "captcha" | "login" | "mfa";
  url: string;
  message?: string;
}

export interface BrowserActionResult {
  url: string;
  title?: string;
  textSummary?: string;
  screenshotBase64?: string;
  blocker?: BrowserBlockerInfo;
}

export interface IBrowserDriver {
  readonly isGuiCapable: boolean;
  getVncEndpoint(): string | undefined;
  navigate(url: string): Promise<BrowserActionResult>;
  click(selector: string): Promise<BrowserActionResult>;
  type(selector: string, text: string): Promise<BrowserActionResult>;
  screenshot(): Promise<{ base64: string; url: string }>;
  snapshot(): Promise<{ url: string; title: string; content: string; blocker: BrowserBlockerInfo }>;
  detectBlocker(): Promise<BrowserBlockerInfo>;
  close(): Promise<void>;
}

export interface StoreEntryRecord {
  namespace: string[];
  key: string;
  value: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface IKeyValueStore {
  get(namespace: string[], key: string): Promise<StoreEntryRecord | null>;
  put(namespace: string[], key: string, value: Record<string, unknown>): Promise<void>;
  delete(namespace: string[], key: string): Promise<void>;
  list(namespacePrefix: string[], limit?: number, offset?: number): Promise<StoreEntryRecord[]>;
}

export type SessionUpdatePatch = Partial<
  Pick<
    SessionSummary,
    | "title"
    | "status"
    | "workbenchMode"
    | "permissionMode"
    | "workspaceRoot"
    | "modelId"
    | "lastSeq"
    | "isUnread"
    | "isPinned"
    | "isArchived"
    | "updatedAt"
  >
> & {
  groupId?: string | null;
};

export interface ISessionRepository {
  create(session: SessionSummary): Promise<SessionSummary>;
  get(sessionId: string): Promise<SessionSummary | null>;
  list(): Promise<SessionSummary[]>;
  update(sessionId: string, patch: SessionUpdatePatch): Promise<SessionSummary>;
  delete(sessionId: string): Promise<boolean>;
  setStatus(sessionId: string, status: SessionStatus): Promise<SessionSummary>;
}

/**
 * 会话自定义分组持久化仓储接口。
 * @author ding.shichen
 */
export interface ISessionGroupRepository {
  list(): Promise<SessionGroup[]>;
  get(groupId: string): Promise<SessionGroup | null>;
  create(group: SessionGroup): Promise<SessionGroup>;
  rename(groupId: string, name: string): Promise<SessionGroup>;
  delete(groupId: string): Promise<boolean>;
}

export interface IEventLogStore {
  append(
    sessionId: string,
    runId: string,
    event: HarnessEventEnvelope["event"]
  ): Promise<HarnessEventEnvelope>;
  readAfter(sessionId: string, afterSeq?: number): Promise<HarnessEventEnvelope[]>;
  subscribe(
    sessionId: string,
    listener: (envelope: HarnessEventEnvelope) => void
  ): () => void;
}

export interface IRoutineRepository {
  list(): Promise<RoutineDefinition[]>;
  get(id: string): Promise<RoutineDefinition | null>;
  upsert(routine: RoutineDefinition): Promise<RoutineDefinition>;
  delete(id: string): Promise<boolean>;
}

export interface ISettingsRepository {
  get(): Promise<HarnessSettings | null>;
  save(settings: HarnessSettings): Promise<HarnessSettings>;
  listPresets(): Promise<EnvironmentPreset[]>;
  savePreset(preset: EnvironmentPreset): Promise<EnvironmentPreset>;
}

export interface IPersistenceDriver {
  /** 由 driver-local 与 driver-sandbox（均为 SqliteSaver）提供的 LangGraph BaseCheckpointSaver 实例 */
  readonly checkpointer: unknown;
  /** 可选的 LangGraph BaseStore 实例；若未提供，harness-core 会适配 `kvStore` */
  readonly langgraphStore?: unknown;
  readonly kvStore: IKeyValueStore;
  readonly sessions: ISessionRepository;
  readonly sessionGroups: ISessionGroupRepository;
  readonly events: IEventLogStore;
  readonly routines: IRoutineRepository;
  readonly settings: ISettingsRepository;
  close(): Promise<void>;
}

export interface IEnvMetadataDriver {
  getEnvironmentInfo(activeRoot: string): Promise<EnvironmentInfo>;
  listSkills(workspaceRoot: string): Promise<SkillSummary[]>;
  listMemoryFiles(workspaceRoot: string): Promise<MemoryFileSummary[]>;
  getStorageStats?(workspaceRoot: string): Promise<WorkspaceStorageStats>;
}

export interface IHarnessDriver {
  readonly mode: "local" | "sandbox";
  readonly fs: IFileSystemDriver;
  readonly shell: IShellDriver;
  readonly browser?: IBrowserDriver;
  readonly persistence: IPersistenceDriver;
  readonly env: IEnvMetadataDriver;
  close(): Promise<void>;
}
