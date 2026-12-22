import type { ArtifactRecord } from "@tracking-harness/protocol";

const CODE_LANGUAGE_EXTENSIONS: Record<string, string> = {
  ts: "ts",
  typescript: "ts",
  tsx: "tsx",
  typescriptreact: "tsx",
  js: "js",
  javascript: "js",
  mjs: "mjs",
  cjs: "cjs",
  jsx: "jsx",
  javascriptreact: "jsx",
  py: "py",
  python: "py",
  python3: "py",
  rs: "rs",
  rust: "rs",
  go: "go",
  golang: "go",
  java: "java",
  kt: "kt",
  kts: "kts",
  kotlin: "kt",
  swift: "swift",
  c: "c",
  h: "h",
  cpp: "cpp",
  "c++": "cpp",
  cxx: "cpp",
  cc: "cpp",
  hpp: "hpp",
  cs: "cs",
  csharp: "cs",
  "c#": "cs",
  rb: "rb",
  ruby: "rb",
  php: "php",
  sh: "sh",
  bash: "sh",
  zsh: "sh",
  shell: "sh",
  shellscript: "sh",
  ps1: "ps1",
  pwsh: "ps1",
  powershell: "ps1",
  sql: "sql",
  html: "html",
  htm: "html",
  css: "css",
  scss: "scss",
  sass: "scss",
  less: "less",
  json: "json",
  jsonc: "json",
  yaml: "yaml",
  yml: "yaml",
  toml: "toml",
  xml: "xml",
  svg: "svg",
  md: "md",
  markdown: "md",
  vue: "vue",
  svelte: "svelte",
  lua: "lua",
  r: "r",
  dart: "dart",
  scala: "scala",
  ex: "ex",
  exs: "exs",
  elixir: "ex",
  hs: "hs",
  haskell: "hs",
  graphql: "graphql",
  gql: "graphql",
  proto: "proto",
  protobuf: "proto",
  diff: "diff",
  patch: "diff",
  ini: "ini",
  conf: "conf",
  env: "env",
  dockerfile: "dockerfile",
  docker: "dockerfile",
  makefile: "mk"
};

function extractExtensionFromPath(filePath?: string): string | null {
  if (!filePath) return null;
  const normalized = filePath.replaceAll("\\", "/").trim();
  if (!normalized) return null;
  const baseName = normalized.split("/").pop() ?? "";
  const dotIdx = baseName.lastIndexOf(".");
  if (dotIdx <= 0 || dotIdx === baseName.length - 1) return null;
  const ext = baseName.slice(dotIdx + 1).toLowerCase();
  return /^[a-z0-9]{1,12}$/.test(ext) ? ext : null;
}

/**
 * 根据 Artifact 的产物类型（kind）、代码语言（language）与源文件路径推断导出的文件扩展名。
 * 修复 `code` 类型默认落回 `.md` 的问题，确保按语言匹配正确后缀。
 * @author ding.shichen
 */
export function resolveArtifactFileExtension(
  artifact: Pick<ArtifactRecord, "kind" | "language" | "filePath">
): string {
  switch (artifact.kind) {
    case "html":
      return "html";
    case "svg":
      return "svg";
    case "json":
    case "chart":
      return "json";
    case "markdown":
      return "md";
    case "react": {
      const lang = artifact.language?.trim().toLowerCase().replace(/^\./, "") ?? "";
      return lang === "js" || lang === "javascript" || lang === "jsx" || lang === "javascriptreact"
        ? "jsx"
        : "tsx";
    }
    case "code": {
      const rawLang = artifact.language?.trim().toLowerCase().replace(/^\./, "") ?? "";
      if (rawLang && CODE_LANGUAGE_EXTENSIONS[rawLang]) {
        return CODE_LANGUAGE_EXTENSIONS[rawLang];
      }
      const pathExt = extractExtensionFromPath(artifact.filePath);
      if (pathExt) {
        return pathExt;
      }
      if (
        rawLang &&
        rawLang !== "code" &&
        rawLang !== "text" &&
        rawLang !== "plaintext" &&
        /^[a-z0-9]{1,8}$/.test(rawLang)
      ) {
        return rawLang;
      }
      return "txt";
    }
  }
}

const WINDOWS_RESERVED_DEVICE_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const MAX_ARTIFACT_FILE_STEM_LENGTH = 80;

function escapeWindowsReservedStem(stem: string): string {
  const firstSegment = stem.split(".")[0] ?? stem;
  return WINDOWS_RESERVED_DEVICE_NAME_RE.test(firstSegment) ? `_${stem}` : stem;
}

function sanitizeFileStem(title: string): string {
  const cleaned = title
    .trim()
    .replace(/\s+/g, "_")
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, "_")
    .replace(/^[._]+|[._]+$/g, "")
    .slice(0, MAX_ARTIFACT_FILE_STEM_LENGTH)
    .replace(/[._]+$/g, "");
  return escapeWindowsReservedStem(cleaned || "artifact");
}

/**
 * 生成浏览器下载及工作区默认使用的安全产物文件名（截断超长标题、规避 Windows 保留设备名并避免重复追加同类扩展名）。
 * @author ding.shichen
 */
export function buildArtifactExportFileName(
  artifact: Pick<ArtifactRecord, "title" | "kind" | "language" | "filePath">
): string {
  const ext = resolveArtifactFileExtension(artifact);
  const extSuffix = `.${ext.toLowerCase()}`;
  const rawTrimmed = artifact.title.trim();
  const hasMatchingExt = rawTrimmed.toLowerCase().endsWith(extSuffix);
  const rawBase = hasMatchingExt
    ? rawTrimmed.slice(0, rawTrimmed.length - extSuffix.length)
    : rawTrimmed;
  const stem = sanitizeFileStem(rawBase);
  return `${stem}.${ext}`;
}

/**
 * 为“保存到当前工作区文件”计算工作区内的安全相对目标路径。
 * 优先采用安全相对 `filePath`（过滤路径穿越与外部盘符绝对路径），否则使用导出的默认文件名。
 * @author ding.shichen
 */
export function resolveArtifactWorkspacePath(
  artifact: Pick<ArtifactRecord, "title" | "kind" | "language" | "filePath">
): string {
  const ext = resolveArtifactFileExtension(artifact);
  const rawPath = artifact.filePath?.replaceAll("\\", "/").trim();
  if (rawPath) {
    const isWindowsAbs = /^[A-Za-z]:\//.test(rawPath);
    const trimmed = rawPath.replace(/^\/+/, "");
    const segments = trimmed.split("/").filter(Boolean);
    const hasTraversal = segments.some((seg) => seg === "." || seg === "..");
    if (!isWindowsAbs && !hasTraversal && segments.length > 0 && !rawPath.endsWith("/")) {
      const joined = segments.join("/");
      const baseName = segments[segments.length - 1]!;
      const hasExtension = baseName.includes(".") && !baseName.startsWith(".");
      const isExtensionlessConvention = /^(dockerfile|makefile|readme|license)$/i.test(baseName);
      return hasExtension || isExtensionlessConvention ? joined : `${joined}.${ext}`;
    }
  }
  return buildArtifactExportFileName(artifact);
}
