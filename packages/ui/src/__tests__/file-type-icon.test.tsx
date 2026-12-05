// @vitest-environment happy-dom
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { FileTypeIcon } from "../components/FileTypeIcon.js";

it("uses distinct file glyphs and falls back from a generic MIME type to the extension", () => {
  const examples = {
    "letter.doc": "word",
    "letter.DOCX": "word",
    "index.html": "html",
    "main.css": "css",
    "feed.xml": "xml",
    "README.md": "markdown",
    "photo.JPG": "image",
    "report.pdf": "pdf",
    "budget.xlsx": "spreadsheet",
    "slides.pptx": "presentation",
    "backup.tar.gz": "archive",
    "README": "unknown"
  };
  const shapes = new Map<string, string>();
  for (const [name, kind] of Object.entries(examples)) {
    const markup = renderToStaticMarkup(<FileTypeIcon name={name} mimeType="application/octet-stream" />);
    expect(markup).toContain(`data-file-kind="${kind}"`);
    shapes.set(kind, markup.slice(markup.indexOf(">") + 1));
  }
  expect(new Set(shapes.values()).size).toBe(shapes.size);
  expect(renderToStaticMarkup(<FileTypeIcon name="attachment" mimeType="image/jpeg" />))
    .toContain('data-file-kind="image"');
});
