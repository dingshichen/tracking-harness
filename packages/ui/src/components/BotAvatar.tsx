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
  type LucideIcon
} from "lucide-react";
import {
  DEFAULT_BOT_AVATAR,
  type BotAvatar,
  type BotAvatarColor,
  type BotAvatarInput,
  type BotAvatarPresetId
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

const ALLOWED_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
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

const SIZE_CLASSES: Record<
  "xs" | "sm" | "md" | "lg",
  { box: string; icon: string }
> = {
  xs: { box: "h-4 w-4", icon: "h-2.5 w-2.5" },
  sm: { box: "h-5 w-5", icon: "h-3 w-3" },
  md: { box: "h-7 w-7", icon: "h-4 w-4" },
  lg: { box: "h-11 w-11", icon: "h-5 w-5" }
};

export interface BotAvatarViewProps {
  avatar?: BotAvatar | null;
  name: string;
  size?: "xs" | "sm" | "md" | "lg";
  className?: string;
  testId?: string;
}

export const BotAvatarView: React.FC<BotAvatarViewProps> = ({
  avatar,
  name,
  size = "sm",
  className = "",
  testId
}) => {
  const controlCenterClient = useHarnessStore((s) => s.controlCenterClient);
  const resolved: BotAvatar = avatar ?? DEFAULT_BOT_AVATAR;
  const uploadUrl = resolved.kind === "upload" ? resolved.url : "";
  const baseUrl = controlCenterClient.getBaseUrl();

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
  }, [controlCenterClient, baseUrl, uploadUrl]);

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
          alt={name || "Bot 头像"}
          onError={() => setImgFailed(true)}
          className="h-full w-full object-cover"
        />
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
  value: BotAvatar;
  onChange: (next: BotAvatar) => void;
  onUploadingChange?: (uploading: boolean) => void;
  onError?: (message: string | null) => void;
  disabled?: boolean;
  surfaceClassName?: string;
}

export const BotAvatarPicker: React.FC<BotAvatarPickerProps> = ({
  value,
  onChange,
  onUploadingChange,
  onError,
  disabled = false,
  surfaceClassName = "bg-sidebar"
}) => {
  const uploadBotAvatar = useHarnessStore((s) => s.uploadBotAvatar);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);

  const activePreset: BotAvatarPresetId =
    value.kind === "preset" ? value.presetId : DEFAULT_BOT_AVATAR.presetId;
  const activeColor: BotAvatarColor =
    value.kind === "preset" ? value.color : DEFAULT_BOT_AVATAR.color;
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
      const uploaded = await uploadBotAvatar(file);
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
      data-testid="bot-avatar-picker"
      className={`space-y-2 rounded-xl border border-subtle p-2.5 ${surfaceClassName}`}
    >
      <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="预置形象">
        {BOT_AVATAR_PRESET_META.map((preset) => {
          const Icon = preset.Icon;
          const active = value.kind === "preset" && value.presetId === preset.id;
          return (
            <button
              key={preset.id}
              type="button"
              disabled={isBusy}
              data-testid={`bot-avatar-preset-${preset.id}`}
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
            const active = value.kind === "preset" && value.color === color.id;
            return (
              <button
                key={color.id}
                type="button"
                disabled={isBusy}
                data-testid={`bot-avatar-color-${color.id}`}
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
          data-testid="bot-avatar-file-input"
          onChange={(e) => void handleFileChange(e)}
          className="hidden"
        />
        <button
          type="button"
          disabled={isBusy}
          data-testid="bot-avatar-upload-btn"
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
