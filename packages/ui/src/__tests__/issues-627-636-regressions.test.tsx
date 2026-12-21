/**
 * 工作台与产物预览核心回归测试（Issue #632 #633 #635 #636）。
 * @author ding.shichen
 */
import { describe, expect, it } from "vitest";
import {
  ARTIFACT_KIND_LABEL,
  enhanceArtifactSrcDoc
} from "../utils/artifact-preview.js";
import {
  formatMcpCategoryLabel,
  redactUrlForDisplay
} from "../utils/labels.js";

describe("artifact preview & MCP display utilities (#632 #633)", () => {
  it("maps all artifact kinds to Chinese labels (#632)", () => {
    expect(ARTIFACT_KIND_LABEL.markdown).toBe("文档");
    expect(ARTIFACT_KIND_LABEL.html).toBe("网页");
    expect(ARTIFACT_KIND_LABEL.react).toBe("组件");
    expect(ARTIFACT_KIND_LABEL.svg).toBe("图形");
    expect(ARTIFACT_KIND_LABEL.chart).toBe("图表");
    expect(ARTIFACT_KIND_LABEL.code).toBe("代码");
    expect(ARTIFACT_KIND_LABEL.json).toBe("JSON");
  });

  it("injects low-specificity color-scheme base style into html/svg srcDoc (#632)", () => {
    const html = "<html><head><title>Demo</title></head><body><p>Hello</p></body></html>";
    const darkHtml = enhanceArtifactSrcDoc(html, "html", "dark");
    expect(darkHtml).toContain('<meta name="color-scheme" content="dark">');
    expect(darkHtml).toContain(":where(html, body)");
    expect(darkHtml).toContain("color-scheme: dark;");

    const svg = '<svg width="10" height="10"></svg>';
    const darkSvg = enhanceArtifactSrcDoc(svg, "svg", "dark");
    expect(darkSvg).toContain('<meta name="color-scheme" content="dark">');
    expect(darkSvg).toContain(svg);
  });

  it("maps MCP template categories to Chinese (#633)", () => {
    expect(formatMcpCategoryLabel("docs")).toBe("文档检索");
    expect(formatMcpCategoryLabel("developer")).toBe("开发协作");
    expect(formatMcpCategoryLabel("web")).toBe("网页抓取");
    expect(formatMcpCategoryLabel("filesystem")).toBe("文件系统");
  });

  it("redacts userinfo and sensitive query params in displayed MCP URLs (#633)", () => {
    const redacted = redactUrlForDisplay(
      "https://alice:supersecret@mcp.example.com/sse?token=abc123&api_key=k999&mode=ro"
    );
    expect(redacted).not.toContain("supersecret");
    expect(redacted).not.toContain("abc123");
    expect(redacted).not.toContain("k999");
    expect(redacted).toContain("[REDACTED]");
    expect(redacted).toContain("mode=ro");
  });
});
