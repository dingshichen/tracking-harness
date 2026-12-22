import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = fileURLToPath(new URL("../../../../", import.meta.url));
const SCAN_ROOTS = ["packages/ui/src", "apps/admin/src"];

const PALETTE_CLASS_RE =
  /(?<![\w-])(?:[a-z-]+:)*(?:bg|text|border|ring|outline|fill|stroke|divide|placeholder|decoration|from|via|to)-(?:white|slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)(?:-\d{2,3})?(?:\/\d{1,3})?(?![\w-])/g;

const ARBITRARY_REGISTERED_VAR_RE =
  /(?:bg|text|border(?:-[trblxy])?|outline|ring|accent|decoration|fill|stroke|divide(?:-[xy])?|caret)-\[var\(--(?:bg-(?:canvas|sidebar|elevated|composer|terminal|hover|active)|text-(?:primary|secondary|muted)|border-(?:subtle|strong)|accent(?:-hover|-soft)?|status-(?:neutral|success|warn|danger|accent)-(?:bg|fg)|diff-(?:add|del)-(?:bg|fg))\)\]/g;

const ARBITRARY_HEX_RE = /-\[#[0-9a-fA-F]{3,8}\]/g;
const ARBITRARY_HEX_WHITELIST = new Set<string>();

// 禁止在 SVG 元素属性中硬编码 fill / stroke 十六进制色值，统一使用语义 CSS 变量或 currentColor
const SVG_HEX_ATTR_RE =
  /\b(?:fill|stroke)\s*=\s*(?:\{\s*)?["']#[0-9a-fA-F]{3,8}["'](?:\s*\})?/g;

// 禁止静态或条件内联样式直接绑定主题色/边框/阴影变量，统一改用语义类名
const INLINE_THEME_STYLE_RE =
  /\b(?:color|backgroundColor|border(?:Top|Bottom|Left|Right|Color)?|boxShadow)\s*:\s*"(?:[^"]*var\(--(?:bg-|text-|border-|accent|status-|diff-|on-solid|danger|shadow-popover)|#[0-9a-fA-F]{3,8}|rgba?\([^)]*\))/g;

// 仅允许 xterm 调色板常量与自动压缩斜线纹理保留具体色值
const INLINE_COLOR_EXEMPT_FILES = new Set([
  "packages/ui/src/components/TerminalPane.tsx",
  "packages/ui/src/components/RightInspector.tsx"
]);

function collectSourceFiles(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "__tests__") continue;
      collectSourceFiles(full, out);
    } else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

describe("theme token guard", () => {
  it("forbids hardcoded Tailwind palette classes, registered arbitrary var() utilities, hex utilities, and static theme inline styles", () => {
    const violations: string[] = [];

    for (const relRoot of SCAN_ROOTS) {
      const files = collectSourceFiles(path.join(repoRoot, relRoot));
      for (const file of files) {
        const relFile = path.relative(repoRoot, file).replace(/\\/g, "/");
        const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
        const checkInline = !INLINE_COLOR_EXEMPT_FILES.has(relFile);
        const patterns = checkInline
          ? [
              PALETTE_CLASS_RE,
              ARBITRARY_REGISTERED_VAR_RE,
              ARBITRARY_HEX_RE,
              SVG_HEX_ATTR_RE,
              INLINE_THEME_STYLE_RE
            ]
          : [PALETTE_CLASS_RE, ARBITRARY_REGISTERED_VAR_RE, ARBITRARY_HEX_RE, SVG_HEX_ATTR_RE];

        lines.forEach((line, idx) => {
          const lineNo = idx + 1;
          for (const re of patterns) {
            re.lastIndex = 0;
            let match: RegExpExecArray | null;
            while ((match = re.exec(line)) !== null) {
              const token = match[0];
              if (re === ARBITRARY_HEX_RE && ARBITRARY_HEX_WHITELIST.has(token)) {
                continue;
              }
              violations.push(`${relFile}:${lineNo}:${token}`);
            }
          }
        });
      }
    }

    expect(violations).toEqual([]);
  });
});
