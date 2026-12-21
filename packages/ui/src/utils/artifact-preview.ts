/**
 * 产物类型中文标签与 HTML/SVG `srcDoc` 主题基底注入工具。
 * 遵循 `tokens.css` 语义变量单一来源原则，避免深色模式下无背景产物呈刺眼纯白矩形。
 *
 * @author ding.shichen
 */
import type { ArtifactRecord } from "@tracking-harness/protocol";

export const ARTIFACT_KIND_LABEL: Record<ArtifactRecord["kind"], string> = {
  markdown: "文档",
  html: "网页",
  react: "组件",
  svg: "图形",
  chart: "图表",
  code: "代码",
  json: "JSON"
};

function readRootCssVar(name: string): string {
  if (typeof window === "undefined" || typeof document === "undefined") return "";
  try {
    return window.getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  } catch {
    return "";
  }
}

/**
 * 为未显式声明背景/配色的 HTML 或 SVG `srcDoc` 注入低优先级主题基底样式。
 * 通过 `:where(html, body)` 控制特异性为 0，确保不覆盖页面自带主题样式。
 *
 * @author ding.shichen
 */
export function enhanceArtifactSrcDoc(
  content: string,
  kind: "html" | "svg",
  theme: "light" | "dark"
): string {
  if (!content) return content;

  const isDark = theme === "dark";
  const canvasBg = readRootCssVar("--bg-canvas");
  const primaryFg = readRootCssVar("--text-primary");
  const borderSubtle = readRootCssVar("--border-subtle");
  const accentFg = readRootCssVar("--accent");

  const resolvedBg = canvasBg || (isDark ? "Canvas" : "Canvas");
  const resolvedFg = primaryFg || (isDark ? "CanvasText" : "CanvasText");
  const resolvedBorder = borderSubtle || "currentColor";
  const resolvedAccent = accentFg || "LinkText";

  const baseCss = [
    `:root { color-scheme: ${theme}; }`,
    `:where(html, body) { background-color: ${resolvedBg}; color: ${resolvedFg}; }`,
    `:where(body) { margin: 0; font-family: system-ui, -apple-system, sans-serif; }`,
    `:where(a) { color: ${resolvedAccent}; }`,
    `:where(hr, th, td) { border-color: ${resolvedBorder}; }`
  ].join("\n");

  const metaTag = `<meta name="color-scheme" content="${theme}">`;
  const styleTag = `<style data-th-artifact-theme="${theme}">${baseCss}</style>`;

  if (kind === "svg") {
    return `<!doctype html><html><head><meta charset="utf-8">${metaTag}${styleTag}</head><body style="display:flex;align-items:center;justify-content:center;min-height:100vh;padding:12px;box-sizing:border-box;">${content}</body></html>`;
  }

  // 若文档已包含显式 <head>，在 <head> 起始处注入（低优先级，不覆盖作者样式）
  if (/<head[\s>]/i.test(content)) {
    return content.replace(/<head(\s[^>]*)?>/i, (match) => `${match}${metaTag}${styleTag}`);
  }
  if (/<html[\s>]/i.test(content)) {
    return content.replace(
      /<html(\s[^>]*)?>/i,
      (match) => `${match}<head>${metaTag}${styleTag}</head>`
    );
  }
  return `<!doctype html><html><head><meta charset="utf-8">${metaTag}${styleTag}</head><body>${content}</body></html>`;
}
