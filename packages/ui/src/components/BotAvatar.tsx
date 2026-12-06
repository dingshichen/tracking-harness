import React, { useEffect, useRef, useState } from "react";
import {
  Bot,
  Compass,
  Feather,
  ImagePlus,
  Loader2,
  Orbit,
  Sparkles,
  Terminal,
  Users,
  type LucideIcon
} from "lucide-react";
import {
  DEFAULT_BOT_AVATAR,
  type BotAvatar,
  type BotAvatarColor,
  type BotAvatarInput,
  type BotAvatarPresetId,
  type SessionParticipant
} from "@tracking-harness/protocol";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { getCachedBotAvatarUrl, loadBotAvatarUrl } from "../utils/bot-avatar-cache.js";

/**
 * 云端 Bot 头像预置形象、主题色调、纯净圆形展示组件与紧凑按需选择器。
 * @author ding.shichen
 */

export const BOT_AVATAR_MAX_FILE_BYTES = 2 * 1024 * 1024;

export interface BotAvatarPresetMeta {
  id: BotAvatarPresetId;
  label: string;
  Icon: LucideIcon;
}

export const BOT_AVATAR_PRESET_META: ReadonlyArray<BotAvatarPresetMeta> = [
  { id: "spark", label: "星芒", Icon: Sparkles },
  { id: "bot", label: "助手", Icon: Bot },
  { id: "compass", label: "指南", Icon: Compass },
  { id: "feather", label: "笔羽", Icon: Feather },
  { id: "terminal", label: "终端", Icon: Terminal },
  { id: "planet", label: "星环", Icon: Orbit }
];

const PRESET_META_MAP = new Map<BotAvatarPresetId, BotAvatarPresetMeta>(
  BOT_AVATAR_PRESET_META.map((item) => [item.id, item])
);

export interface BotAvatarColorMeta {
  id: BotAvatarColor;
  label: string;
  toneClass: string;
  swatchClass: string;
}

export const BOT_AVATAR_COLOR_META: ReadonlyArray<BotAvatarColorMeta> = [
  {
    id: "terracotta",
    label: "陶红",
    toneClass: "bot-avatar-tone-terracotta",
    swatchClass: "bot-avatar-swatch-terracotta"
  },
  {
    id: "ocean",
    label: "海蓝",
    toneClass: "bot-avatar-tone-ocean",
    swatchClass: "bot-avatar-swatch-ocean"
  },
  {
    id: "sage",
    label: "松绿",
    toneClass: "bot-avatar-tone-sage",
    swatchClass: "bot-avatar-swatch-sage"
  },
  {
    id: "amber",
    label: "琥珀",
    toneClass: "bot-avatar-tone-amber",
    swatchClass: "bot-avatar-swatch-amber"
  },
  {
    id: "plum",
    label: "暮紫",
    toneClass: "bot-avatar-tone-plum",
    swatchClass: "bot-avatar-swatch-plum"
  },
  {
    id: "slate",
    label: "岩灰",
    toneClass: "bot-avatar-tone-slate",
    swatchClass: "bot-avatar-swatch-slate"
  }
];

const COLOR_META_MAP = new Map<BotAvatarColor, BotAvatarColorMeta>(
  BOT_AVATAR_COLOR_META.map((item) => [item.id, item])
);

const ALLOWED_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif"
]);
const ALLOWED_IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif)$/i;

export function normalizeBotAvatarError(err: unknown, fallback: string): string {
  let msg = err instanceof Error ? err.message : String(err ?? "");
  msg = msg.replace(/^RPC HTTP \d+:\s*/i, "").trim();
  if (!msg) return fallback;
  if (msg.startsWith("{")) {
    try {
      const parsed = JSON.parse(msg) as { error?: string; message?: string };
      msg = (parsed.error || parsed.message || "").trim();
    } catch {
      // 保留原始短消息
    }
  }
  const firstLine = msg.split(/\r?\n/)[0]?.trim() ?? "";
  if (!firstLine) return fallback;
  return firstLine.length > 60 ? `${firstLine.slice(0, 60)}…` : firstLine;
}

export type BotAvatarSize = "2xs" | "xs" | "sm" | "md" | "lg" | "xl";

const SIZE_CLASSES: Record<
  BotAvatarSize,
  { box: string; icon: string; initialText: string }
> = {
  "2xs": { box: "h-2.5 w-2.5", icon: "h-1.5 w-1.5", initialText: "text-[7px]" },
  xs: { box: "h-4 w-4", icon: "h-2.5 w-2.5", initialText: "text-[9px]" },
  sm: { box: "h-5 w-5", icon: "h-3 w-3", initialText: "text-[11px]" },
  md: { box: "h-7 w-7", icon: "h-4 w-4", initialText: "text-xs" },
  lg: { box: "h-11 w-11", icon: "h-5 w-5", initialText: "text-sm" },
  xl: { box: "h-16 w-16", icon: "h-7 w-7", initialText: "text-lg" }
};

export interface BotAvatarViewProps {
  avatar?: BotAvatar | null;
  name: string;
  size?: BotAvatarSize;
  className?: string;
  testId?: string;
  fallbackInitial?: boolean;
  seed?: string;
}

export const BotAvatarView: React.FC<BotAvatarViewProps> = ({
  avatar,
  name,
  size = "sm",
  className = "",
  testId,
  fallbackInitial = false,
  seed
}) => {
  const controlCenterClient = useHarnessStore((s) => s.controlCenterClient);
  const controlCenterUrl = useHarnessStore((s) => s.controlCenterUrl);
  const authStatus = useHarnessStore((s) => s.authStatus);
  const resolved: BotAvatar = avatar ?? DEFAULT_BOT_AVATAR;
  const uploadUrl = resolved.kind === "upload" ? resolved.url : "";
  const baseUrl = controlCenterClient.getBaseUrl() || controlCenterUrl;

  const [loaded, setLoaded] = useState<{ url: string; baseUrl: string; src: string } | null>(null);
  const resolvedSrc = getCachedBotAvatarUrl(baseUrl, uploadUrl) ??
    (loaded?.url === uploadUrl && loaded.baseUrl === baseUrl ? loaded.src : null);
  const [imgFailed, setImgFailed] = useState(false);

  useEffect(() => {
    setImgFailed(false);
    if (!uploadUrl || getCachedBotAvatarUrl(baseUrl, uploadUrl)) return;
    let cancelled = false;
    void loadBotAvatarUrl(controlCenterClient, uploadUrl).then((src) => {
      if (!cancelled && src) {
        setLoaded({ url: uploadUrl, baseUrl, src });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [controlCenterClient, baseUrl, authStatus, uploadUrl]);

  const sizeStyle = SIZE_CLASSES[size];

  if (resolved.kind === "upload" && resolvedSrc && !imgFailed) {
    return (
      <span
        data-testid={testId}
        data-bot-avatar-kind="upload"
        data-bot-avatar-id={resolved.avatarId}
        className={`relative inline-flex shrink-0 overflow-hidden rounded-full border border-subtle bg-sidebar ${sizeStyle.box} ${className}`}
      >
        <img
          src={resolvedSrc}
          alt={name || "头像"}
          onError={() => setImgFailed(true)}
          className="h-full w-full object-cover"
        />
      </span>
    );
  }

  if (resolved.kind === "upload" && fallbackInitial) {
    const toneClass = resolveUserInitialToneClass((seed || name || "?").trim());
    return (
      <span
        aria-hidden="true"
        data-testid={testId}
        data-bot-avatar-kind="upload"
        data-bot-avatar-id={resolved.avatarId}
        className={`inline-flex shrink-0 items-center justify-center rounded-full font-medium leading-none ${toneClass} ${sizeStyle.box} ${sizeStyle.initialText} ${className}`.trim()}
      >
        {name.trim()[0] ?? "?"}
      </span>
    );
  }

  const presetId =
    resolved.kind === "preset" ? resolved.presetId : DEFAULT_BOT_AVATAR.presetId;
  const colorId = resolved.kind === "preset" ? resolved.color : DEFAULT_BOT_AVATAR.color;
  const presetMeta = PRESET_META_MAP.get(presetId) ?? BOT_AVATAR_PRESET_META[0]!;
  const colorMeta = COLOR_META_MAP.get(colorId) ?? BOT_AVATAR_COLOR_META[0]!;
  const Icon = presetMeta.Icon;

  return (
    <span
      aria-hidden="true"
      data-testid={testId}
      data-bot-avatar-kind={resolved.kind}
      data-bot-avatar-preset={presetMeta.id}
      data-bot-avatar-color={colorMeta.id}
      data-bot-avatar-id={resolved.kind === "upload" ? resolved.avatarId : undefined}
      className={`inline-flex shrink-0 items-center justify-center rounded-full ${sizeStyle.box} ${colorMeta.toneClass} ${className}`}
    >
      <Icon className={sizeStyle.icon} aria-hidden="true" />
    </span>
  );
};

export interface BotAvatarPickerProps {
  value: BotAvatar | null;
  onChange: (next: BotAvatar) => void;
  onUploadFile?: (file: File) => Promise<BotAvatar>;
  testIdPrefix?: string;
  onUploadingChange?: (uploading: boolean) => void;
  onError?: (message: string | null) => void;
  disabled?: boolean;
  surfaceClassName?: string;
}

export const BotAvatarPicker: React.FC<BotAvatarPickerProps> = ({
  value,
  onChange,
  onUploadFile,
  testIdPrefix = "bot-avatar",
  onUploadingChange,
  onError,
  disabled = false,
  surfaceClassName = "bg-sidebar"
}) => {
  const uploadBotAvatar = useHarnessStore((s) => s.uploadBotAvatar);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const onUploadingChangeRef = useRef(onUploadingChange);
  onUploadingChangeRef.current = onUploadingChange;
  const [uploading, setUploading] = useState(false);

  useEffect(() => {
    return () => {
      onUploadingChangeRef.current?.(false);
    };
  }, []);

  const activePreset: BotAvatarPresetId =
    value?.kind === "preset" ? value.presetId : DEFAULT_BOT_AVATAR.presetId;
  const activeColor: BotAvatarColor =
    value?.kind === "preset" ? value.color : DEFAULT_BOT_AVATAR.color;
  const activeColorMeta = COLOR_META_MAP.get(activeColor) ?? BOT_AVATAR_COLOR_META[0]!;

  const isBusy = disabled || uploading;

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file || isBusy) return;

    onError?.(null);
    const mime = (file.type || "").trim().toLowerCase();
    const mimeAllowed = mime
      ? ALLOWED_IMAGE_MIMES.has(mime)
      : ALLOWED_IMAGE_EXT_RE.test(file.name || "");
    if (!mimeAllowed) {
      onError?.("仅支持 PNG、JPG、WebP 或 GIF 图片");
      return;
    }
    if (file.size === 0) {
      onError?.("请选择有效的图片文件");
      return;
    }
    if (file.size > BOT_AVATAR_MAX_FILE_BYTES) {
      onError?.("图片不能超过 2MB");
      return;
    }

    setUploading(true);
    onUploadingChange?.(true);
    try {
      const uploadFn = onUploadFile ?? uploadBotAvatar;
      const uploaded = await uploadFn(file);
      onChange(uploaded);
    } catch (err) {
      onError?.(normalizeBotAvatarError(err, "上传失败，请稍后重试"));
    } finally {
      setUploading(false);
      onUploadingChange?.(false);
    }
  };

  return (
    <div
      data-testid={`${testIdPrefix}-picker`}
      className={`space-y-2 rounded-xl border border-subtle p-2.5 ${surfaceClassName}`}
    >
      <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="预置形象">
        {BOT_AVATAR_PRESET_META.map((preset) => {
          const Icon = preset.Icon;
          const active = value?.kind === "preset" && value.presetId === preset.id;
          return (
            <button
              key={preset.id}
              type="button"
              disabled={isBusy}
              data-testid={`${testIdPrefix}-preset-${preset.id}`}
              aria-label={`形象：${preset.label}`}
              aria-pressed={active}
              title={preset.label}
              onClick={() => {
                onError?.(null);
                onChange({
                  kind: "preset",
                  presetId: preset.id,
                  color: activeColor
                });
              }}
              className={`inline-flex h-8 w-8 items-center justify-center rounded-lg border transition disabled:opacity-60 ${
                active
                  ? `border-strong ring-2 ring-accent ${activeColorMeta.toneClass}`
                  : "border-subtle bg-elevated text-fg-secondary hover:bg-hover hover:text-fg"
              }`}
            >
              <Icon className="h-4 w-4" aria-hidden="true" />
            </button>
          );
        })}
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        <div className="flex items-center gap-1.5" role="group" aria-label="头像颜色">
          {BOT_AVATAR_COLOR_META.map((color) => {
            const active = value?.kind === "preset" && value.color === color.id;
            return (
              <button
                key={color.id}
                type="button"
                disabled={isBusy}
                data-testid={`${testIdPrefix}-color-${color.id}`}
                aria-label={`颜色：${color.label}`}
                aria-pressed={active}
                title={color.label}
                onClick={() => {
                  onError?.(null);
                  onChange({
                    kind: "preset",
                    presetId: activePreset,
                    color: color.id
                  });
                }}
                className={`inline-flex h-6 w-6 items-center justify-center rounded-full border transition disabled:opacity-60 ${
                  active
                    ? "border-strong ring-2 ring-accent"
                    : "border-subtle hover:border-strong"
                }`}
              >
                <span
                  aria-hidden="true"
                  className={`h-4 w-4 rounded-full ${color.swatchClass}`}
                />
              </button>
            );
          })}
        </div>

        <input
          ref={fileInputRef}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif"
          data-testid={`${testIdPrefix}-file-input`}
          onChange={(e) => void handleFileChange(e)}
          className="hidden"
        />
        <button
          type="button"
          disabled={isBusy}
          data-testid={`${testIdPrefix}-upload-btn`}
          onClick={() => fileInputRef.current?.click()}
          className="ml-auto inline-flex items-center gap-1 rounded-lg border border-subtle bg-elevated px-2.5 py-1 text-xs font-medium text-fg-secondary transition hover:bg-hover hover:text-fg disabled:opacity-60"
        >
          {uploading ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
          ) : (
            <ImagePlus className="h-3.5 w-3.5" aria-hidden="true" />
          )}
          <span>{uploading ? "上传中..." : "上传图片"}</span>
        </button>
      </div>
    </div>
  );
};

export function toBotAvatarInput(avatar: BotAvatar): BotAvatarInput {
  if (avatar.kind === "upload") {
    return { kind: "upload", avatarId: avatar.avatarId };
  }
  return { kind: "preset", presetId: avatar.presetId, color: avatar.color };
}

const USER_INITIAL_AVATAR_TONES = [
  "bot-avatar-tone-ocean",
  "bot-avatar-tone-sage",
  "bot-avatar-tone-plum",
  "bot-avatar-tone-amber",
  "bot-avatar-tone-slate"
] as const;

function resolveUserInitialToneClass(seed: string): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return USER_INITIAL_AVATAR_TONES[hash % USER_INITIAL_AVATAR_TONES.length]!;
}

/**
 * Bot 姓名旁的克制低对比标签（用于侧栏人与 Bot 混排列表与对话顶栏）。
 * @author ding.shichen
 */
export const BotIdentityTag: React.FC<{
  className?: string;
  testId?: string;
}> = ({ className = "", testId }) => (
  <span
    data-testid={testId}
    className={`inline-flex shrink-0 items-center rounded px-1 py-0.5 text-[10px] font-medium leading-none bg-status-neutral-bg text-fg-muted ${className}`.trim()}
  >
    Bot
  </span>
);

export interface ParticipantAvatarViewProps {
  type: "user" | "bot";
  avatar?: BotAvatar | null;
  name: string;
  seed?: string;
  size?: BotAvatarSize;
  className?: string;
  testId?: string;
}

/**
 * 统一成员圆形头像组件：Bot 与携带头像的成员均使用 BotAvatarView，无头像人类成员退回柔和区分色调的首字圆标。
 * @author ding.shichen
 */
export const ParticipantAvatarView: React.FC<ParticipantAvatarViewProps> = ({
  type,
  avatar,
  name,
  seed,
  size = "sm",
  className = "",
  testId
}) => {
  if (type === "bot" || avatar) {
    return (
      <BotAvatarView
        avatar={avatar}
        name={name}
        size={size}
        className={className}
        testId={testId}
        fallbackInitial={type === "user"}
        seed={seed || name}
      />
    );
  }
  const sizeStyle = SIZE_CLASSES[size];
  const toneClass = resolveUserInitialToneClass((seed || name || "?").trim());
  return (
    <span
      aria-hidden="true"
      data-testid={testId}
      data-participant-avatar-kind="initial"
      className={`inline-flex shrink-0 items-center justify-center rounded-full font-medium leading-none ${toneClass} ${sizeStyle.box} ${sizeStyle.initialText} ${className}`.trim()}
    >
      {name.trim()[0] ?? "?"}
    </span>
  );
};

export interface GroupAvatarViewProps {
  participants: readonly SessionParticipant[];
  botsById: ReadonlyMap<string, { name: string; avatar?: BotAvatar }>;
  usersById?: ReadonlyMap<string, { displayName: string; avatar?: BotAvatar }>;
  size?: "sm" | "md" | "lg" | "xl";
  className?: string;
  testId?: string;
}

const GROUP_AVATAR_LAYOUT: Record<
  "sm" | "md" | "lg" | "xl",
  {
    box: string;
    emptyIcon: string;
    pairContainer: string;
    pairMemberSize: BotAvatarSize;
    gridContainer: string;
    gridMemberSize: BotAvatarSize;
  }
> = {
  sm: {
    box: "h-5 w-5",
    emptyIcon: "h-3 w-3",
    pairContainer: "flex items-center justify-center gap-[1px]",
    pairMemberSize: "2xs",
    gridContainer: "grid grid-cols-2 place-items-center gap-[1px] p-[1px]",
    gridMemberSize: "2xs"
  },
  md: {
    box: "h-7 w-7",
    emptyIcon: "h-3.5 w-3.5",
    pairContainer: "flex items-center justify-center gap-[1px]",
    pairMemberSize: "2xs",
    gridContainer: "grid grid-cols-2 place-items-center gap-[1px] p-[3px]",
    gridMemberSize: "2xs"
  },
  lg: {
    box: "h-11 w-11",
    emptyIcon: "h-5 w-5",
    pairContainer: "flex items-center justify-center gap-0.5 px-0.5",
    pairMemberSize: "sm",
    gridContainer: "grid grid-cols-2 place-items-center gap-0.5 p-1.5",
    gridMemberSize: "xs"
  },
  xl: {
    box: "h-16 w-16",
    emptyIcon: "h-7 w-7",
    pairContainer: "flex items-center justify-center gap-1 px-1",
    pairMemberSize: "md",
    gridContainer: "grid grid-cols-2 place-items-center gap-1 p-2",
    gridMemberSize: "sm"
  }
};

/**
 * 群聊统一圆形复合头像组件（用于侧栏、顶栏、空会话欢迎区与右侧详情页）。
 * @author ding.shichen
 */
export const GroupAvatarView: React.FC<GroupAvatarViewProps> = ({
  participants,
  botsById,
  usersById,
  size = "lg",
  className = "",
  testId
}) => {
  const layout = GROUP_AVATAR_LAYOUT[size];
  const preview = participants.slice(0, 4);

  if (preview.length === 0) {
    return (
      <span
        data-testid={testId}
        data-group-avatar-shape="circle"
        aria-hidden="true"
        className={`flex shrink-0 items-center justify-center rounded-full border border-subtle bg-elevated text-fg-secondary ${layout.box} ${className}`.trim()}
      >
        <Users className={layout.emptyIcon} aria-hidden="true" />
      </span>
    );
  }

  if (preview.length === 1) {
    const only = preview[0]!;
    const liveBot = only.type === "bot" ? botsById.get(only.id) : undefined;
    const liveUser = only.type === "user" ? usersById?.get(only.id) : undefined;
    const name = liveBot?.name || liveUser?.displayName || only.name;
    const avatar =
      only.type === "bot"
        ? (liveBot?.avatar ?? only.avatar)
        : (liveUser?.avatar ?? only.avatar);
    return (
      <span
        data-testid={testId}
        data-group-avatar-shape="circle"
        className={`inline-flex shrink-0 rounded-full ${className}`.trim()}
      >
        <ParticipantAvatarView
          type={only.type}
          seed={only.type === "user" ? only.id : undefined}
          avatar={avatar}
          name={name}
          size={size}
        />
      </span>
    );
  }

  const isPair = preview.length === 2;
  const containerLayoutClass = isPair ? layout.pairContainer : layout.gridContainer;
  const memberSize = isPair ? layout.pairMemberSize : layout.gridMemberSize;

  return (
    <span
      data-testid={testId}
      data-group-avatar-shape="circle"
      aria-hidden="true"
      className={`shrink-0 overflow-hidden rounded-full border border-subtle bg-elevated ${layout.box} ${containerLayoutClass} ${className}`.trim()}
    >
      {preview.map((part) => {
        const liveBot = part.type === "bot" ? botsById.get(part.id) : undefined;
        const liveUser = part.type === "user" ? usersById?.get(part.id) : undefined;
        const name = liveBot?.name || liveUser?.displayName || part.name;
        const avatar =
          part.type === "bot"
            ? (liveBot?.avatar ?? part.avatar)
            : (liveUser?.avatar ?? part.avatar);
        return (
          <ParticipantAvatarView
            key={`${part.type}:${part.id}`}
            type={part.type}
            seed={part.type === "user" ? part.id : undefined}
            avatar={avatar}
            name={name}
            size={memberSize}
          />
        );
      })}
    </span>
  );
};
