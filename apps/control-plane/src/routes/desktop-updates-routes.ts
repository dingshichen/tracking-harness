import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { FastifyInstance, FastifyRequest } from "fastify";

interface RawPlatformArtifact {
  fileName?: unknown;
  signature?: unknown;
  sha256?: unknown;
  size?: unknown;
  url?: unknown;
}

interface RawDesktopReleaseManifest {
  version?: unknown;
  pubDate?: unknown;
  pub_date?: unknown;
  notes?: unknown;
  releaseId?: unknown;
  sourceRevision?: unknown;
  artifacts?: {
    windows?: {
      version?: unknown;
      fileName?: unknown;
      versionedFileName?: unknown;
      signature?: unknown;
      sha256?: unknown;
      size?: unknown;
    };
  };
  platforms?: Record<string, RawPlatformArtifact>;
}

export interface DesktopUpdatesRouteOptions {
  desktopReleaseDir: string;
  resolvePublicBaseUrl: (reqHost?: string, proto?: string) => string;
}

const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
const ALLOWED_DOWNLOAD_SUFFIXES = [".exe", ".msi", ".tar.gz", ".dmg", ".sig"] as const;
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/;

function isSafeSegment(value: string): boolean {
  if (!SAFE_SEGMENT_RE.test(value)) return false;
  if (value === "." || value === ".." || value.includes("..")) return false;
  return true;
}

function isAllowedFileName(fileName: string): boolean {
  if (!isSafeSegment(fileName)) return false;
  const lower = fileName.toLowerCase();
  return ALLOWED_DOWNLOAD_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

function resolveRequestOrigin(
  req: FastifyRequest,
  fallbackResolver: (reqHost?: string, proto?: string) => string
): string {
  const forwardedProtoRaw = req.headers["x-forwarded-proto"];
  const forwardedProto = Array.isArray(forwardedProtoRaw)
    ? forwardedProtoRaw[0]
    : forwardedProtoRaw;
  const proto =
    forwardedProto?.split(",")[0]?.trim().toLowerCase() === "https"
      ? "https"
      : req.protocol === "https"
        ? "https"
        : "http";

  const forwardedHostRaw = req.headers["x-forwarded-host"];
  const forwardedHost = Array.isArray(forwardedHostRaw) ? forwardedHostRaw[0] : forwardedHostRaw;
  const rawHost = forwardedHost?.split(",")[0]?.trim() || req.headers.host?.trim();

  if (rawHost && !/[\r\n\s/\\]/.test(rawHost)) {
    return `${proto}://${rawHost}`;
  }
  return fallbackResolver(rawHost, proto).replace(/\/+$/, "");
}

function isPathInsideBase(baseRealPath: string, candidateRealPath: string): boolean {
  const rel = path.relative(baseRealPath, candidateRealPath);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * 注册桌面客户端自动更新公开只读路由（供 Tauri tauri-plugin-updater 与安装包下载使用）。
 * 1) GET /api/desktop/updates/latest.json：返回 Tauri 标准更新清单；尚未发布有效版本时返回 204；
 * 2) GET /api/desktop/updates/files/:releaseId/:fileName：严格校验路径边界后流式下发安装包与签名。
 *
 * @author ding.shichen
 */
export function registerDesktopUpdatesRoutes(
  app: FastifyInstance,
  options: DesktopUpdatesRouteOptions
): void {
  const releaseDir = path.resolve(options.desktopReleaseDir);

  app.get("/api/desktop/updates/latest.json", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    reply.header("X-Content-Type-Options", "nosniff");

    const latestManifestPath = path.join(releaseDir, "latest", "latest.json");
    let rawText: string;
    try {
      rawText = await fsp.readFile(latestManifestPath, "utf8");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        return reply.status(204).send();
      }
      req.log.error({ err }, "Failed to read desktop release latest.json");
      return reply.status(503).send({
        error: "Desktop update metadata unavailable",
        code: "DESKTOP_UPDATE_UNAVAILABLE"
      });
    }

    let parsed: RawDesktopReleaseManifest;
    try {
      parsed = JSON.parse(rawText) as RawDesktopReleaseManifest;
    } catch (err) {
      req.log.error({ err }, "Invalid JSON in desktop release latest.json");
      return reply.status(503).send({
        error: "Desktop update metadata corrupted",
        code: "DESKTOP_UPDATE_INVALID"
      });
    }

    const version =
      typeof parsed.version === "string"
        ? parsed.version.trim()
        : typeof parsed.artifacts?.windows?.version === "string"
          ? parsed.artifacts.windows.version.trim()
          : "";
    if (!version || !SEMVER_RE.test(version)) {
      return reply.status(204).send();
    }

    const releaseId =
      typeof parsed.releaseId === "string" && isSafeSegment(parsed.releaseId.trim())
        ? parsed.releaseId.trim()
        : "latest";
    const pubDate =
      typeof parsed.pubDate === "string" && parsed.pubDate.trim()
        ? parsed.pubDate.trim()
        : typeof parsed.pub_date === "string" && parsed.pub_date.trim()
          ? parsed.pub_date.trim()
          : undefined;
    const notes = typeof parsed.notes === "string" ? parsed.notes : "";

    const origin = resolveRequestOrigin(req, options.resolvePublicBaseUrl);
    const platforms: Record<string, { signature: string; url: string }> = {};

    const rawPlatforms = parsed.platforms && typeof parsed.platforms === "object"
      ? parsed.platforms
      : null;

    if (rawPlatforms) {
      for (const [platformKey, entry] of Object.entries(rawPlatforms)) {
        if (!entry || typeof entry !== "object") continue;
        const signature = typeof entry.signature === "string" ? entry.signature.trim() : "";
        const fileName = typeof entry.fileName === "string" ? entry.fileName.trim() : "";
        if (!signature || !isAllowedFileName(fileName)) continue;
        platforms[platformKey] = {
          signature,
          url: `${origin}/api/desktop/updates/files/${encodeURIComponent(releaseId)}/${encodeURIComponent(fileName)}`
        };
      }
    }

    // 兼容仅有 artifacts.windows 且已附带 signature 的清单格式
    if (Object.keys(platforms).length === 0 && parsed.artifacts?.windows) {
      const win = parsed.artifacts.windows;
      const signature = typeof win.signature === "string" ? win.signature.trim() : "";
      const fileName =
        typeof win.versionedFileName === "string" && win.versionedFileName.trim()
          ? win.versionedFileName.trim()
          : typeof win.fileName === "string"
            ? win.fileName.trim()
            : "";
      if (signature && isAllowedFileName(fileName)) {
        platforms["windows-x86_64"] = {
          signature,
          url: `${origin}/api/desktop/updates/files/${encodeURIComponent(releaseId)}/${encodeURIComponent(fileName)}`
        };
      }
    }

    if (Object.keys(platforms).length === 0) {
      return reply.status(204).send();
    }

    return reply.status(200).send({
      version,
      notes,
      ...(pubDate ? { pub_date: pubDate } : {}),
      platforms
    });
  });

  app.get<{ Params: { releaseId: string; fileName: string } }>(
    "/api/desktop/updates/files/:releaseId/:fileName",
    async (req, reply) => {
      const { releaseId, fileName } = req.params;
      if (!isSafeSegment(releaseId) || !isAllowedFileName(fileName)) {
        return reply.status(400).send({
          error: "Invalid desktop update file request",
          code: "DESKTOP_UPDATE_INVALID_PATH"
        });
      }

      const candidatePath =
        releaseId === "latest"
          ? path.join(releaseDir, "latest", fileName)
          : path.join(releaseDir, "releases", releaseId, fileName);

      let baseRealPath: string;
      let targetRealPath: string;
      let stat: fs.Stats;
      try {
        [baseRealPath, targetRealPath] = await Promise.all([
          fsp.realpath(releaseDir),
          fsp.realpath(candidatePath)
        ]);
        if (!isPathInsideBase(baseRealPath, targetRealPath)) {
          return reply.status(403).send({
            error: "Forbidden desktop update path",
            code: "DESKTOP_UPDATE_FORBIDDEN"
          });
        }
        stat = await fsp.stat(targetRealPath);
        if (!stat.isFile()) {
          return reply.status(404).send({
            error: "Desktop update artifact not found",
            code: "DESKTOP_UPDATE_NOT_FOUND"
          });
        }
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (code === "ENOENT" || code === "ENOTDIR") {
          return reply.status(404).send({
            error: "Desktop update artifact not found",
            code: "DESKTOP_UPDATE_NOT_FOUND"
          });
        }
        req.log.error({ err }, "Failed to resolve desktop update artifact");
        return reply.status(503).send({
          error: "Desktop update artifact unavailable",
          code: "DESKTOP_UPDATE_UNAVAILABLE"
        });
      }

      reply.header("Cache-Control", "no-store");
      reply.header("X-Content-Type-Options", "nosniff");
      reply.header("Content-Type", "application/octet-stream");
      reply.header("Content-Length", String(stat.size));
      reply.header("Content-Disposition", `attachment; filename="${fileName}"`);
      return reply.send(fs.createReadStream(targetRealPath));
    }
  );
}
