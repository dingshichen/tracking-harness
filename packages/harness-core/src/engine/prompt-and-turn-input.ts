import path from "node:path";
import { HumanMessage } from "@langchain/core/messages";
import {
  extractLeadingSlashSkillToken,
  inferImageMimeTypeFromFilename,
  resolveModelInputModalities,
  type AttachmentRef,
  type ContextAssetItem,
  type HarnessSettings,
  type IFileSystemDriver,
  type IHarnessDriver,
  type ManagedRuntimeContext,
  type ModelConfig,
  type PermissionMode,
  type SessionGroup,
  type SessionGroupReference,
  type SkillSummary
} from "@tracking-harness/protocol";
import { createId } from "../utils/id.js";
import { estimateTextTokens } from "../utils/tokens.js";
import type { SessionGroupPromptContext } from "./engine-types.js";
import { PLAN_MODE_SUBAGENT_GUIDANCE } from "./plan-subagent.js";

/** 没有组织或用户自定义说明时使用的默认工作台行为约定。 */
export const DEFAULT_SYSTEM_PROMPT = `You are a versatile, rigorous AI assistant operating inside the Tracking Harness workbench.
- Keep responses concise, structured, and verified against actual tool outputs.
- Filesystem tools (\`ls\`, \`read_file\`, \`write_file\`, \`edit_file\`, \`delete\`, \`glob\`, \`grep\`) operate on virtual paths rooted at \`/\` (the workspace root, e.g. \`/\` or \`/src/index.ts\`) — never prepend \`/workspace\` or pass host/sandbox physical disk paths (such as \`/data/skills/...\`). Regular workspace paths write directly to disk and can be accessed from \`execute\` using workspace-relative paths (e.g. \`scripts/run.py\`). Virtual mounts \`/skills/\`, \`/scratch/\`, and \`/memories/\` are accessible to filesystem tools ONLY and are NOT visible to shell commands in \`execute\`: write custom scripts/data needed by \`execute\` to a regular workspace path instead of \`/scratch/\`, and run scripts bundled inside enabled skills via \`run_skill_script(skill_id, script_path, args)\` instead of passing \`/skills/...\` to \`execute\`.
- Use \`write_todos\` on multi-step engineering or research workflows so the user can track live progress. Whenever a step completes or transitions to the next step, call \`write_todos\` immediately (you may batch it once in the same turn alongside your next action tool call) to mark finished items \`completed\` and advance the active item to \`in_progress\`; before writing your final response, reconcile every created todo item so no finished work remains stuck in \`in_progress\` or \`pending\`.
- When you need to understand repository structure, locate implementations, or run multi-step searches before editing files (especially when not confident the first query will hit), delegate read-only investigation to the \`explore\` subagent via \`task\` (optionally noting depth \`quick\`, \`medium\` [default], or \`very thorough\`) so raw searches stay isolated from the main conversation; keep file modifications, shell commands, or multi-step implementation in the main agent or \`general-purpose\`, and use \`code-reviewer\` for diff/code review.
- For long-running shell commands (builds, test suites, dev servers, long scripts) or parallel independent investigations, use \`execute\` with \`run_in_background: true\` (or \`wait_ms\` to let fast commands finish synchronously and slow ones continue in the background) or launch \`bg_subagent\`. Do NOT poll \`bg_output\` in a loop—the runtime automatically delivers \`<background-task-notification>\` when a background task finishes; use \`bg_output\` only when you need full/paginated logs or to inspect startup output of a running service, and \`bg_stop\` to stop a task that is no longer needed.
- If a task has genuinely ambiguous requirements or irreversible side effects, call \`request_clarification\` to present structured choices before proceeding.
- When producing rich visual reports, charts, HTML/React prototypes, or diagrams, publish them with \`emit_artifact\`.
- Working/scratch files written via \`write_file\` or \`edit_file\` default to \`delivery_role="intermediate"\` and stay quiet without surfacing deliverable cards. Only mark actual user-facing deliverables with \`write_file(..., delivery_role="final")\` or \`deliver_file\`, and reuse a stable \`deliverable_id\` when updating a deliverable across revisions.
- When \`web_search\` or \`web_fetch\` are available and the user asks about recent facts, external references, or specific URLs, use them proactively and cite the retrieved source URLs in your answer.
- If browser automation encounters a CAPTCHA, MFA, or login wall, invoke \`browser_request_takeover\` so the user can take over via remote desktop.`;

/** 写入上下文统计的内置工具清单，只描述能力，不代替真正的工具定义。 */
export const DEFAULT_SYSTEM_TOOL_DEFS_TEXT = [
  "ls",
  "read_file(guardrails,offset,limit,allow_large,pages)",
  "write_file(prefer_edit_file_for_existing)",
  "edit_file(strict_unique_match,replace_all,read_required)",
  "delete",
  "glob(gitignore_aware,mtime_sorted)",
  "grep(ripgrep_regex,gitignore_aware,path,glob,output_mode,head_limit)",
  "execute",
  "run_skill_script",
  "bg_subagent",
  "bg_output",
  "bg_stop",
  "bg_list",
  "write_todos",
  "task",
  "request_clarification",
  "browser_navigate",
  "browser_click",
  "browser_type",
  "browser_scroll",
  "browser_press_key",
  "browser_wait",
  "browser_snapshot",
  "browser_screenshot",
  "browser_request_takeover",
  "emit_artifact",
  "deliver_file"
].join(" ");

/** 持久化里存放各工作区项目级 MCP 覆盖配置的命名空间。 */
export const PROJECT_MCP_OVERRIDES_NS = ["system", "project_mcp_overrides"];

/** 把工作区路径收成稳定键；Windows 上忽略大小写，避免同一目录存成两份配置。 */
export function normalizeWorkspaceOverrideKey(workspaceRoot: string): string {
  const resolved = path.resolve(workspaceRoot).replaceAll("\\", "/");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** 选择当前回合应读写的文件系统；独立 Git Worktree 会切到对应根目录，项目附加目录通过 `additionalRoots` 放开读写边界。 */
export function resolveFsForRoot(
  driver: IHarnessDriver,
  workspaceRoot?: string,
  additionalRoots?: readonly string[]
): IFileSystemDriver {
  const targetRoot = workspaceRoot?.trim() || driver.fs.getRootPath();
  if (targetRoot && additionalRoots && additionalRoots.length > 0 && driver.fs.withAdditionalRoots) {
    return driver.fs.withAdditionalRoots(targetRoot, additionalRoots);
  }
  if (targetRoot && driver.fs.withRootPath) {
    return driver.fs.withRootPath(targetRoot);
  }
  return driver.fs;
}

/** 判断两个路径是不是同一个工作区根目录，Windows 下不区分大小写。 */
export function isSameWorkspaceRoot(left: string, right: string): boolean {
  const normLeft = path.resolve(left);
  const normRight = path.resolve(right);
  return process.platform === "win32"
    ? normLeft.toLowerCase() === normRight.toLowerCase()
    : normLeft === normRight;
}

/** 按托管上下文决定工具清单里要不要加上已开通的网页搜索和抓取。 */
export function getActiveSystemToolDefsText(
  managedContext: ManagedRuntimeContext | null
): string {
  const wt = managedContext?.managed ? managedContext.webTools : undefined;
  if (!wt?.enabled || !wt.gatewayBaseUrl || !managedContext?.llmToken?.trim()) {
    return DEFAULT_SYSTEM_TOOL_DEFS_TEXT;
  }
  const extra: string[] = [];
  if (wt.searchEnabled) extra.push("web_search");
  if (wt.fetchEnabled) extra.push("web_fetch");
  return extra.length > 0
    ? `${DEFAULT_SYSTEM_TOOL_DEFS_TEXT} ${extra.join(" ")}`
    : DEFAULT_SYSTEM_TOOL_DEFS_TEXT;
}

/** 清洗分组引用：去掉空路径和重复项，缺编号时补一个稳定编号。 */
export function normalizeSessionGroupReferences(
  raw?: readonly SessionGroupReference[]
): SessionGroupReference[] {
  if (!raw || raw.length === 0) return [];
  const seen = new Set<string>();
  const out: SessionGroupReference[] = [];
  for (const item of raw) {
    const cleanPath = item.path.replaceAll("\\", "/").trim();
    if (!cleanPath || seen.has(cleanPath)) continue;
    seen.add(cleanPath);
    out.push({
      id: item.id?.trim() || createId("ref"),
      path: cleanPath,
      ...(item.label?.trim() ? { label: item.label.trim() } : {}),
      ...(item.note?.trim() ? { note: item.note.trim() } : {})
    });
  }
  return out;
}

/** 读取分组说明和引用文件，按单文件与总量上限裁剪后放进提示词。 */
export async function resolveSessionGroupContext(
  driver: IHarnessDriver,
  groupId: string | undefined,
  workspaceRoot: string
): Promise<SessionGroupPromptContext> {
  if (!groupId) {
    return { group: null, instructions: "", referencesPromptBlock: "", referenceAssets: [] };
  }
  const group = await driver.persistence.sessionGroups.get(groupId);
  if (!group) {
    return { group: null, instructions: "", referencesPromptBlock: "", referenceAssets: [] };
  }

  const instructions = group.systemInstructions?.trim() ?? "";
  const references = group.references ?? [];
  if (references.length === 0) {
    return { group, instructions, referencesPromptBlock: "", referenceAssets: [] };
  }

  const MAX_PER_FILE_CHARS = 24_576;
  const MAX_TOTAL_CHARS = 65_536;
  let remainingBudget = MAX_TOTAL_CHARS;
  const sessionFs = resolveFsForRoot(driver, workspaceRoot);
  const sections: string[] = [];
  const referenceAssets: ContextAssetItem[] = [];

  for (const ref of references) {
    const rawPath = ref.path.replaceAll("\\", "/").trim();
    const displayName = ref.label?.trim() || rawPath;
    const segments = rawPath.split("/").filter(Boolean);
    const isUnsafe =
      !rawPath ||
      rawPath.includes("\0") ||
      /^[A-Za-z]:/.test(rawPath) ||
      segments.some((seg) => seg === "." || seg === "..");

    if (isUnsafe) {
      const msg = `[Reference skipped due to invalid path: ${rawPath}]`;
      sections.push(`### ${displayName} (${rawPath})\n${msg}`);
      referenceAssets.push({
        id: ref.id,
        name: displayName,
        source: rawPath,
        tokens: estimateTextTokens(msg)
      });
      continue;
    }

    if (remainingBudget <= 0) {
      const msg = `[Reference omitted: total project reference budget reached]`;
      sections.push(`### ${displayName} (${rawPath})\n${msg}`);
      continue;
    }

    try {
      const rawFile = await sessionFs.readRaw(rawPath);
      const fullText = rawFile.content.join("\n");
      const cap = Math.min(MAX_PER_FILE_CHARS, remainingBudget);
      const truncated = fullText.length > cap;
      const snippet = truncated
        ? `${fullText.slice(0, cap)}\n...[truncated ${fullText.length - cap} chars]`
        : fullText;
      remainingBudget -= Math.min(fullText.length, cap);
      const noteLine = ref.note?.trim() ? `Note: ${ref.note.trim()}\n` : "";
      sections.push(`### ${displayName} (${rawPath})\n${noteLine}${snippet}`);
      referenceAssets.push({
        id: ref.id,
        name: displayName,
        source: rawPath,
        tokens: estimateTextTokens(snippet)
      });
    } catch {
      const msg = `[Reference file unreadable or missing in workspace: ${rawPath}]`;
      sections.push(`### ${displayName} (${rawPath})\n${msg}`);
      referenceAssets.push({
        id: ref.id,
        name: displayName,
        source: rawPath,
        tokens: estimateTextTokens(msg)
      });
    }
  }

  return {
    group,
    instructions,
    referencesPromptBlock: sections.join("\n\n"),
    referenceAssets
  };
}

/** 按组织策略、规划模式、项目多目录/临时空间上下文、分组材料和用户说明拼出本轮系统提示。 */
export function buildSystemPrompt(
  managedContext: ManagedRuntimeContext | null,
  settings: HarnessSettings,
  groupCtx?: {
    group: SessionGroup | null;
    instructions: string;
    referencesPromptBlock: string;
  },
  options?: {
    includeReferences?: boolean;
    permissionMode?: PermissionMode;
    projectContextBlock?: string;
  }
): string {
  const orgPrefix = managedContext?.managed
    ? managedContext.policy?.systemInstructionsPrefix?.trim()
    : "";
  const planGuidance =
    options?.permissionMode === "plan" ? `\n\n${PLAN_MODE_SUBAGENT_GUIDANCE}` : "";
  const projectBlock = options?.projectContextBlock?.trim()
    ? `\n\n${options.projectContextBlock.trim()}`
    : "";
  const groupInstructions =
    groupCtx?.group && groupCtx.instructions
      ? `\n\n[Project Instructions: ${groupCtx.group.name}]\n${groupCtx.instructions}`
      : "";
  const groupRefs =
    options?.includeReferences !== false && groupCtx?.group && groupCtx.referencesPromptBlock
      ? `\n\n[Project Reference Materials: ${groupCtx.group.name}]\n${groupCtx.referencesPromptBlock}`
      : "";
  return [
    DEFAULT_SYSTEM_PROMPT,
    planGuidance,
    projectBlock,
    orgPrefix ? `\n\n[Organization Policy Instructions]\n${orgPrefix}` : "",
    groupInstructions,
    settings.systemInstructions ? `\n\n[User Custom Instructions]\n${settings.systemInstructions}` : "",
    groupRefs
  ].join("");
}

/**
 * 同步草稿态预上传附件至独立会话工作区（例如发送前开启 Worktree 并在创建会话前先上传文件）。
 *
 * @author ding.shichen
 */
export async function syncPreSessionUploadsToSessionWorkspace(
  driver: IHarnessDriver,
  workspaceRoot: string | undefined,
  attachments: AttachmentRef[]
): Promise<void> {
  if (!workspaceRoot || attachments.length === 0) return;
  if (isSameWorkspaceRoot(workspaceRoot, driver.fs.getRootPath())) return;
  const sessionFs = resolveFsForRoot(driver, workspaceRoot);
  if (sessionFs === driver.fs) return;

  for (const att of attachments) {
    if (!/^\/\.tracking-harness\/uploads\/[^/]+$/.test(att.path)) continue;
    if (await sessionFs.exists(att.path).catch(() => false)) continue;
    if (!(await driver.fs.exists(att.path).catch(() => false))) continue;

    if (driver.fs.readBinary && sessionFs.writeBinary) {
      const bytes = await driver.fs.readBinary(att.path).catch(() => null);
      if (bytes) {
        await sessionFs.writeBinary(att.path, bytes).catch(() => {});
      }
    } else {
      const raw = await driver.fs.readRaw(att.path).catch(() => null);
      if (raw) {
        await sessionFs.write(att.path, raw.content.join("\n")).catch(() => {});
      }
    }
  }
}

/**
 * 从工作区驱动读取图片附件字节并编码为多模态 `image_url`，兼容原始字节与历史 `[base64:...]` 文件格式。
 *
 * @author ding.shichen
 */
export async function readImageAttachmentForVision(
  fsDriver: IFileSystemDriver,
  att: AttachmentRef
): Promise<{ mimeType: string; b64: string; byteLength: number } | null> {
  if (fsDriver.readBinary) {
    const bytes = await fsDriver.readBinary(att.path).catch(() => null);
    if (!bytes) return null;
    if (
      bytes.byteLength >= 10 &&
      bytes[0] === 0x5b &&
      Buffer.from(bytes.subarray(0, 8)).toString("ascii") === "[base64:"
    ) {
      const legacyText = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("utf8");
      const matched = legacyText.match(/^\[base64:([^\]]+)\]\r?\n([\s\S]+)$/);
      if (matched) {
        const b64 = (matched[2] ?? "").replace(/\s+/g, "");
        if (!b64) return null;
        return {
          mimeType: matched[1]?.trim() || att.mimeType || "image/png",
          b64,
          byteLength: Math.floor((b64.length * 3) / 4)
        };
      }
    }
    if (bytes.byteLength === 0) return null;
    const mimeType =
      att.mimeType?.trim() ||
      inferImageMimeTypeFromFilename(att.name) ||
      inferImageMimeTypeFromFilename(att.path) ||
      "image/png";
    return {
      mimeType,
      b64: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64"),
      byteLength: bytes.byteLength
    };
  }

  const raw = await fsDriver.readRaw(att.path).catch(() => null);
  if (!raw) return null;
  const joined = raw.content.join("\n");
  const matched = joined.match(/^\[base64:([^\]]+)\]\r?\n([\s\S]+)$/);
  if (!matched) return null;
  const b64 = (matched[2] ?? "").replace(/\s+/g, "");
  if (!b64) return null;
  return {
    mimeType: matched[1]?.trim() || att.mimeType || "image/png",
    b64,
    byteLength: Math.floor((b64.length * 3) / 4)
  };
}

/**
 * 构造用户消息附带的 `[Attached Context]` 说明段，保留每个附件的精确工作区路径，
 * 并显式区分已内联图片、磁盘缺失图片与待读取图片，避免模型误扫仓库无关图片混淆为用户附件。
 *
 * @author ding.shichen
 */
export function formatAttachmentContextBlock(
  attachments: readonly AttachmentRef[],
  options?: {
    inlineImagePaths?: ReadonlySet<string>;
    missingImagePaths?: ReadonlySet<string>;
  }
): string {
  if (attachments.length === 0) return "";
  const lines = attachments.map((a) => {
    if (a.kind === "image") {
      if (options?.inlineImagePaths?.has(a.path)) {
        return `- image: ${a.name} (${a.path}) [attached inline in this message; use this exact path if you need to reference or upload the user's image]`;
      }
      if (options?.missingImagePaths?.has(a.path)) {
        return `- image: ${a.name} (${a.path}) [image file unavailable on disk; do not substitute unrelated workspace images]`;
      }
      return `- image: ${a.name} (${a.path}) [use read_file on this exact path to inspect the user's image; do not substitute unrelated workspace images]`;
    }
    return `- ${a.kind}: ${a.name} (${a.path})`;
  });
  return `[Attached Context]\n${lines.join("\n")}`;
}

/** 把本轮文字、附件说明和可读图片组装成一条模型消息；不支持读图或图片附件不可读时直接拒绝，禁止静默丢图。 */
export async function prepareHumanMessageForTurn(
  driver: IHarnessDriver,
  modelConfig: ModelConfig,
  messageId: string,
  content: string,
  attachments: AttachmentRef[],
  workspaceRoot?: string
): Promise<HumanMessage> {
  const imageAttachments = attachments.filter((a) => a.kind === "image");
  const supportsVision = resolveModelInputModalities(modelConfig).includes("image");

  if (imageAttachments.length > 0 && !supportsVision) {
    throw new Error(
      `模型“${modelConfig.label}”不支持读图能力，请切换支持读图的模型或在设置中开启读图。`
    );
  }

  const imageParts: Array<{ type: "image_url"; image_url: { url: string; detail: "auto" } }> = [];
  const inlineImagePaths = new Set<string>();
  if (imageAttachments.length > 0 && supportsVision) {
    const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
    const sessionFs = resolveFsForRoot(driver, workspaceRoot);
    for (const att of imageAttachments) {
      let loaded = await readImageAttachmentForVision(sessionFs, att);
      if (!loaded && sessionFs !== driver.fs) {
        loaded = await readImageAttachmentForVision(driver.fs, att);
      }
      if (!loaded) {
        throw new Error(
          `无法读取图片附件“${att.name}”（路径：${att.path}），文件可能不存在或已失效，请重新上传后再试。`
        );
      }
      if (loaded.byteLength > MAX_IMAGE_BYTES) {
        throw new Error(`图片附件“${att.name}”超过 10MB 视觉模型限制。`);
      }
      inlineImagePaths.add(att.path);
      imageParts.push({
        type: "image_url",
        image_url: {
          url: `data:${loaded.mimeType};base64,${loaded.b64}`,
          detail: "auto"
        }
      });
    }
  }

  const attachmentBlock = formatAttachmentContextBlock(attachments, { inlineImagePaths });
  const fullPromptText = attachmentBlock ? `${content}\n\n${attachmentBlock}` : content;
  return imageParts.length > 0
    ? new HumanMessage({
        id: messageId,
        content: [{ type: "text", text: fullPromptText }, ...imageParts]
      })
    : new HumanMessage({ id: messageId, content: fullPromptText });
}

/**
 * 解析本轮是否显式选用了某个已启用技能：优先使用显式 `skillId` 参数，否则检查消息开头 `/<skillId>`。
 * 未显式选中时返回 `null`；若显式传入不存在或已停用的 `skillId` 则抛出错误。
 *
 * @author ding.shichen
 */
export async function resolveExplicitSkillForTurn(
  driver: IHarnessDriver,
  workspaceRoot: string,
  settings: HarnessSettings,
  content: string,
  explicitSkillId?: string
): Promise<SkillSummary | null> {
  const trimmedId = explicitSkillId?.trim();
  const allSkills = await driver.env.listSkills(workspaceRoot);
  const disabledSet = new Set(settings.disabledSkillIds ?? []);

  if (trimmedId) {
    const found = allSkills.find((sk) => sk.id === trimmedId);
    if (!found) {
      throw new Error(`未找到技能「${trimmedId}」。`);
    }
    if (found.enabled === false || disabledSet.has(found.id)) {
      throw new Error(`技能「${trimmedId}」当前未启用，请先在设置中启用后再使用。`);
    }
    return found;
  }

  const slashToken = extractLeadingSlashSkillToken(content);
  if (!slashToken) {
    return null;
  }
  const matched = allSkills.find(
    (sk) => sk.id === slashToken && sk.enabled !== false && !disabledSet.has(sk.id)
  );
  return matched ?? null;
}

/**
 * 解析编辑重发回合生效的显式技能：
 * - `requestedSkillId === null`：明确取消技能选择，返回 `null`；
 * - `requestedSkillId` 为非空字符串：明确切换为指定技能（不存在或已停用时抛错）；
 * - `requestedSkillId === undefined`：优先匹配新正文开头的 `/<skillId>`；若未改选且原消息通过独立
 *   `skillId` 参数选择了技能（即原文开头不含对应 `/<skillId>` 斜杠命令），且该技能当前仍存在并启用，
 *   则保留原技能；若原技能来自被用户删去的斜杠命令，或原技能已停用/删除，则返回 `null`。
 *
 * @author ding.shichen
 */
export async function resolveExplicitSkillForEditedTurn(input: {
  driver: IHarnessDriver;
  workspaceRoot: string;
  isScratchWorkspace?: boolean;
  settings: HarnessSettings;
  newContent: string;
  requestedSkillId?: string | null;
  originalContent: string;
  originalSkillId?: string;
}): Promise<SkillSummary | null> {
  if (input.requestedSkillId === null) {
    return null;
  }

  const rawSkills = await input.driver.env.listSkills(input.workspaceRoot);
  const availableSkills = input.isScratchWorkspace
    ? rawSkills.filter((sk) => sk.scope !== "project")
    : rawSkills;
  const disabledSet = new Set(input.settings.disabledSkillIds ?? []);

  const trimmedRequested = input.requestedSkillId?.trim();
  if (trimmedRequested) {
    const found = availableSkills.find((sk) => sk.id === trimmedRequested);
    if (!found) {
      throw new Error(`未找到技能「${trimmedRequested}」。`);
    }
    if (found.enabled === false || disabledSet.has(found.id)) {
      throw new Error(`技能「${trimmedRequested}」当前未启用，请先在设置中启用后再使用。`);
    }
    return found;
  }

  const newSlashToken = extractLeadingSlashSkillToken(input.newContent);
  if (newSlashToken) {
    const slashMatched = availableSkills.find(
      (sk) => sk.id === newSlashToken && sk.enabled !== false && !disabledSet.has(sk.id)
    );
    if (slashMatched) {
      return slashMatched;
    }
  }

  const originalSkillId = input.originalSkillId?.trim();
  if (!originalSkillId) {
    return null;
  }
  const originalSlashToken = extractLeadingSlashSkillToken(input.originalContent);
  if (originalSlashToken === originalSkillId) {
    // 原技能来源于正文开头的 `/<skillId>` 斜杠命令，用户编辑时已删去或改写，不强制保留
    return null;
  }

  const preserved = availableSkills.find(
    (sk) => sk.id === originalSkillId && sk.enabled !== false && !disabledSet.has(sk.id)
  );
  return preserved ?? null;
}
