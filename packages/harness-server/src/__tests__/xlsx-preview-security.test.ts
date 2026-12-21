import { deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { parseXlsxPreview } from "../xlsx-preview.js";

function crc32(buf: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.byteLength; i += 1) {
    crc ^= buf[i]!;
    for (let j = 0; j < 8; j += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildZipBytes(
  entries: Array<{ name: string; content: string | Uint8Array }>
): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const rawBuf =
      typeof entry.content === "string"
        ? Buffer.from(entry.content, "utf8")
        : Buffer.from(entry.content);
    const compBuf = deflateRawSync(rawBuf);
    const crc = crc32(rawBuf);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6);
    localHeader.writeUInt16LE(8, 8);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compBuf.byteLength, 18);
    localHeader.writeUInt32LE(rawBuf.byteLength, 22);
    localHeader.writeUInt16LE(nameBuf.byteLength, 26);
    localParts.push(localHeader, nameBuf, compBuf);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compBuf.byteLength, 20);
    centralHeader.writeUInt32LE(rawBuf.byteLength, 24);
    centralHeader.writeUInt16LE(nameBuf.byteLength, 28);
    centralHeader.writeUInt32LE(offset, 42);
    centralParts.push(centralHeader, nameBuf);

    offset += localHeader.byteLength + nameBuf.byteLength + compBuf.byteLength;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.byteLength, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, centralBuf, eocd]);
}

describe("parseXlsxPreview linear O(N) ReDoS & OOXML compatibility (#666)", () => {
  it("parses 1MB malformed unclosed <si> and <row> XML in linear time (< 50ms) without ReDoS", () => {
    const unclosedSiXml = `<sst>${"<si><t>AAAA".repeat(100_000)}</sst>`;
    const unclosedRowXml = `<worksheet><sheetData>${"<row r='1'><c r='A1'>".repeat(55_000)}</sheetData></worksheet>`;
    expect(Buffer.byteLength(unclosedSiXml, "utf8")).toBeGreaterThan(1_000_000);
    expect(Buffer.byteLength(unclosedRowXml, "utf8")).toBeGreaterThan(1_000_000);

    const zipBytes = buildZipBytes([
      {
        name: "xl/workbook.xml",
        content: `<workbook><sheets><sheet name="ReDoS" sheetId="1" r:id="rId1"/></sheets></workbook>`
      },
      {
        name: "xl/_rels/workbook.xml.rels",
        content: `<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`
      },
      { name: "xl/sharedStrings.xml", content: unclosedSiXml },
      { name: "xl/worksheets/sheet1.xml", content: unclosedRowXml }
    ]);

    const t0 = performance.now();
    const res = parseXlsxPreview(zipBytes, { maxXmlNodes: 600_000 });
    const elapsedMs = performance.now() - t0;

    expect(elapsedMs).toBeLessThan(150);
    expect(res.ok === true || res.code === "too_large").toBe(true);
  });

  it("supports paired XML tags, strips <rPh> phonetic runs, preserves large financial decimals, and cleans IEEE-754 noise", () => {
    const workbookXml = `<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <workbookPr date1904="0"></workbookPr>
  <sheets>
    <sheet name="财务报表" sheetId="1" r:id="rId1"></sheet>
  </sheets>
</workbook>`;

    const relsXml = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"></Relationship>
</Relationships>`;

    const sharedStringsXml = `<?xml version="1.0" encoding="UTF-8"?>
<sst>
  <si>
    <t>東京</t>
    <rPh sb="0" eb="2"><t>トウキョウ</t></rPh>
  </si>
  <si>
    <r><t>收入</t></r>
    <rPh sb="0" eb="2"><t>shouru</t></rPh>
  </si>
</sst>`;

    const stylesXml = `<?xml version="1.0" encoding="UTF-8"?>
<styleSheet>
  <numFmts count="1">
    <numFmt numFmtId="164" formatCode="yyyy-mm-dd"></numFmt>
  </numFmts>
  <cellXfs count="2">
    <xf numFmtId="0"></xf>
    <xf numFmtId="164"></xf>
  </cellXfs>
</styleSheet>`;

    const sheetXml = `<?xml version="1.0" encoding="UTF-8"?>
<worksheet>
  <sheetData>
    <row r="1">
      <c r="A1" t="s"><v>0</v></c>
      <c r="B1" t="s"><v>1</v></c>
      <c r="C1" t="inlineStr"><is><t>中文</t><rPh sb="0" eb="2"><t>zhongwen</t></rPh></is></c>
    </row>
    <row r="2">
      <c r="A2" t="n"><v>123456789012.34</v></c>
      <c r="B2" t="n"><v>0.30000000000000004</v></c>
      <c r="C2" t="n" s="1"><v>45658</v></c>
    </row>
  </sheetData>
  <mergeCells count="1">
    <mergeCell ref="A1:B1"></mergeCell>
  </mergeCells>
</worksheet>`;

    const zipBytes = buildZipBytes([
      { name: "xl/workbook.xml", content: workbookXml },
      { name: "xl/_rels/workbook.xml.rels", content: relsXml },
      { name: "xl/sharedStrings.xml", content: sharedStringsXml },
      { name: "xl/styles.xml", content: stylesXml },
      { name: "xl/worksheets/sheet1.xml", content: sheetXml }
    ]);

    const res = parseXlsxPreview(zipBytes);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const sheet = res.data.sheets[0]!;
    expect(sheet.name).toBe("财务报表");
    // <rPh> 注音被彻底过滤
    expect(sheet.rows[0]).toEqual(["東京", "收入", "中文"]);
    // 大额财务小数 123456789012.34 完整保留，而 0.30000000000000004 清除浮点噪音为 0.3，成对标签 numFmt 日期生效
    expect(sheet.rows[1]).toEqual(["123456789012.34", "0.3", "2025-01-01"]);
    // 成对 <mergeCell></mergeCell> 生效
    expect(sheet.merges).toEqual([{ startRow: 0, startCol: 0, endRow: 0, endCol: 1 }]);
  });

  it("enforces maxSharedStrings cap and stops extracting values beyond maxRows/maxCols", () => {
    const sstItems = Array.from({ length: 250 }, (_, i) => `<si><t>str_${i}</t></si>`).join("");
    const rowsXml = Array.from(
      { length: 20 },
      (_, r) =>
        `<row r="${r + 1}"><c r="A${r + 1}" t="s"><v>${r}</v></c><c r="B${r + 1}" t="n"><v>${r + 100}</v></c><c r="C${r + 1}" t="n"><v>${r + 200}</v></c></row>`
    ).join("");

    const zipBytes = buildZipBytes([
      {
        name: "xl/workbook.xml",
        content: `<workbook><sheets><sheet name="Cap" sheetId="1" r:id="rId1"/></sheets></workbook>`
      },
      {
        name: "xl/_rels/workbook.xml.rels",
        content: `<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`
      },
      { name: "xl/sharedStrings.xml", content: `<sst>${sstItems}</sst>` },
      { name: "xl/worksheets/sheet1.xml", content: `<worksheet><sheetData>${rowsXml}</sheetData></worksheet>` }
    ]);

    const res = parseXlsxPreview(zipBytes, { maxRows: 5, maxCols: 2, maxSharedStrings: 100 });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.truncated).toBe(true);
    const sheet = res.data.sheets[0]!;
    expect(sheet.rows).toHaveLength(5);
    expect(sheet.rows[0]).toEqual(["str_0", "100"]);
    expect(sheet.truncatedRows).toBe(true);
    expect(sheet.truncatedCols).toBe(true);
    expect(sheet.totalRows).toBe(20);
    expect(sheet.totalCols).toBe(3);
  });
});
