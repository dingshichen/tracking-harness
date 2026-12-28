import {
  normalizePermissionMode,
  PERMISSION_MODES,
  type AttachmentRef,
  type BotAvatar,
  type ModelConfig,
  type PermissionMode,
  type ProviderConfig,
  type WorkspaceTreeNode
} from "@tracking-harness/protocol";

export function flattenTreePaths(nodes: WorkspaceTreeNode[]): string[] {
  const out: string[] = [];
  for (const n of nodes) {
    out.push(n.path);
    if (n.children) out.push(...flattenTreePaths(n.children));
  }
  return out;
}

/**
 * 按文件名精确匹配 > 文件名前缀 > 文件名包含 > 相对路径包含的优先级对 `@` 候选路径排序。
 * @author ding.shichen
 */
export function rankFileMentionPaths(
  paths: readonly string[],
  rawQuery: string,
  limit = 12
): string[] {
  const q = rawQuery.trim().replaceAll("\\", "/").replace(/^\/+/, "").toLowerCase();
  const deduped = Array.from(new Set(paths));
  if (!q) {
    return deduped.slice(0, limit);
  }
  const scored: Array<{ path: string; rank: number; depth: number }> = [];
  for (const p of deduped) {
    const relLower = p.replace(/^\/+/, "").toLowerCase();
    const slashIdx = relLower.lastIndexOf("/");
    const nameLower = slashIdx >= 0 ? relLower.slice(slashIdx + 1) : relLower;
    let rank = -1;
    if (nameLower === q) {
      rank = 0;
    } else if (nameLower.startsWith(q)) {
      rank = 1;
    } else if (nameLower.includes(q)) {
      rank = 2;
    } else if (relLower.includes(q)) {
      rank = 3;
    }
    if (rank >= 0) {
      const depth = relLower ? relLower.split("/").length : 0;
      scored.push({ path: p, rank, depth });
    }
  }
  scored.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    if (a.depth !== b.depth) return a.depth - b.depth;
    if (a.path.length !== b.path.length) return a.path.length - b.path.length;
    return a.path.localeCompare(b.path);
  });
  return scored.slice(0, limit).map((item) => item.path);
}

export interface SlashCommandDef {
  cmd: string;
  label?: string;
  desc: string;
  group?: "general" | "mode";
}

export const SLASH_COMMANDS: SlashCommandDef[] = [
  { cmd: "/new", desc: "开启新对话", group: "general" },
  { cmd: "/compact", desc: "压缩历史对话为摘要", group: "general" },
  { cmd: "/side ", desc: "打开侧边对话", group: "general" },
  { cmd: "/routines", desc: "打开后台例行任务管理", group: "general" },
  { cmd: "/auto", desc: "常规读写自动执行，高危操作确认", group: "mode" },
  { cmd: "/manual", desc: "每次写入与命令执行前均需批准", group: "mode" },
  { cmd: "/accept_edits", desc: "自动接受文件编辑，仅命令需确认", group: "mode" },
  { cmd: "/plan", desc: "只读调研并先输出计划供审批", group: "mode" },
  { cmd: "/bypass_permissions", desc: "跳过权限确认直接执行", group: "mode" }
];

export const MODE_SLASH_RE =
  /^\/mode\s+(auto|manual|accept_edits|plan|bypass_permissions|ask|code)$/i;

/**
 * 解析权限模式斜杠指令，支持精简直连命令（如 /plan、/auto）与旧语法 /mode <mode>。
 * @author ding.shichen
 */
export function parsePermissionModeSlashCommand(rawCmd: string): PermissionMode | null {
  const trimmed = rawCmd.trim();
  const modeMatch = MODE_SLASH_RE.exec(trimmed);
  if (modeMatch?.[1]) {
    return normalizePermissionMode(modeMatch[1]);
  }
  const directMatch = /^\/([^\s/]+)$/.exec(trimmed);
  if (directMatch?.[1]) {
    const candidate = directMatch[1].toLowerCase();
    if ((PERMISSION_MODES as readonly string[]).includes(candidate)) {
      return candidate as PermissionMode;
    }
  }
  return null;
}

export function isLocalSlashCommand(rawCmd: string): boolean {
  const trimmed = rawCmd.trim();
  return (
    trimmed === "/new" ||
    trimmed === "/routines" ||
    parsePermissionModeSlashCommand(trimmed) !== null ||
    trimmed === "/side" ||
    trimmed.startsWith("/side ")
  );
}

// + 菜单主项顺序即键盘导航顺序（与渲染顺序一致）
export const PLUS_ITEMS = ["files", "folder", "slash", "connectors", "plugins"] as const;
export type PlusItem = (typeof PLUS_ITEMS)[number];

export type SlashPaletteItem =
  | {
      kind: "command";
      key: string;
      cmd: string;
      label?: string;
      group?: "general" | "mode";
      desc: string;
      policyLocked?: boolean;
    }
  | {
      kind: "skill";
      key: string;
      skillId: string;
      displayName?: string;
      cmd: string;
      desc: string;
      allowedTools?: string[];
    };

export interface AtCandidateItem {
  key: string;
  insertName: string;
  label: string;
  description?: string;
  group?: "attachment" | "member" | "file";
  attachment?: AttachmentRef;
  isDirectory?: boolean;
  avatarKind?: "user" | "bot" | "all";
  seed?: string;
  avatar?: BotAvatar;
}

export interface PlusSubMenuItem {
  id: string;
  kind: "toggle" | "action";
  label: string;
  statusText: string;
  enabled: boolean;
  onSelect: () => void;
}

export interface MenuRectLike {
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
  height: number;
}

/**
 * 计算 `+` 主菜单相对锚点的视口安全坐标，优先置于输入框左上方并在空间不足时自适应夹紧。
 * @author ding.shichen
 */
export function computePlusMenuPosition(
  anchorRect: Pick<MenuRectLike, "left" | "top" | "bottom">,
  menuSize: { width: number; height: number },
  viewport: { width: number; height: number },
  margin = 8,
  gap = 8
): { left: number; top: number } {
  const width = menuSize.width > 0 ? menuSize.width : 256;
  const height = menuSize.height > 0 ? menuSize.height : 200;
  const maxLeft = Math.max(margin, viewport.width - width - margin);
  const left = Math.min(Math.max(margin, anchorRect.left), maxLeft);

  const aboveTop = anchorRect.top - gap - height;
  let top = aboveTop;
  if (aboveTop < margin) {
    const belowTop = anchorRect.bottom + gap;
    if (belowTop + height <= viewport.height - margin) {
      top = belowTop;
    } else {
      top = Math.max(margin, Math.min(aboveTop, viewport.height - height - margin));
    }
  }
  return { left, top };
}

/**
 * 计算 `+` 级联子菜单的视口安全坐标：默认在主菜单右侧展开，右侧空间不足时向左翻转，
 * 纵向底边夹紧至不越过主菜单底边（Composer 安全线）与视口底边距，超出可用高度时返回 maxHeight 内部滚动。
 * @author ding.shichen
 */
export function computePlusSubMenuPosition(
  mainRect: MenuRectLike,
  triggerRect: Pick<MenuRectLike, "top" | "bottom"> | null,
  subSize: { width: number; height: number },
  viewport: { width: number; height: number },
  margin = 8,
  gap = 8
): { left: number; top: number; maxHeight: number } {
  const width = subSize.width > 0 ? subSize.width : 224;
  const height = subSize.height > 0 ? subSize.height : 84;

  const rightCandidate = mainRect.right + gap;
  const leftCandidate = mainRect.left - width - gap;
  let left = rightCandidate;
  if (rightCandidate + width + margin > viewport.width) {
    if (leftCandidate >= margin) {
      left = leftCandidate;
    } else {
      left = Math.max(margin, Math.min(rightCandidate, viewport.width - width - margin));
    }
  }
  left = Math.max(margin, Math.min(left, Math.max(margin, viewport.width - width - margin)));

  const safeBottomLimit = Math.max(margin, Math.min(viewport.height - margin, mainRect.bottom));
  const maxHeight = Math.max(64, Math.floor(safeBottomLimit - margin));
  const effectiveHeight = Math.min(height, maxHeight);
  const alignedTop = triggerRect ? triggerRect.top - 6 : mainRect.top;
  const maxTop = Math.max(margin, safeBottomLimit - effectiveHeight);
  // 若子菜单在触发项下方会被夹紧，贴齐主菜单底边并避免超出主菜单顶边造成视觉错位
  const top = Math.max(margin, Math.min(alignedTop, maxTop));
  return { left, top, maxHeight };
}

/**
 * 将已启用模型按供应商与接入方式（组织网关 / 本地直连）归组。
 * @author ding.shichen
 */
export function buildModelGroups(
  enabledModels: readonly ModelConfig[],
  providers: readonly ProviderConfig[] | undefined
): Array<{ label: string; models: ModelConfig[] }> {
  const providerMap = new Map((providers ?? []).map((p) => [p.id, p]));
  const groups = new Map<string, { label: string; models: ModelConfig[] }>();
  for (const m of enabledModels) {
    const groupKey = m.providerId ?? "__default__";
    const prov = m.providerId ? providerMap.get(m.providerId) : undefined;
    const baseName = prov?.name ?? m.providerName ?? m.provider;
    const routeTag = m.managed ? "组织网关" : prov ? "本地直连" : "";
    const groupLabel = routeTag ? `${baseName} · ${routeTag}` : baseName;
    const bucket = groups.get(groupKey) ?? { label: groupLabel, models: [] };
    bucket.models.push(m);
    groups.set(groupKey, bucket);
  }
  return Array.from(groups.values());
}
