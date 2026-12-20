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

/**
 * 构造符合 PKZIP 规范的内存 ZIP 字节数组，用于生成最小可复现的 `.xlsx` 测试夹具。
 * @author ding.shichen
 */
function buildZipBytes(
  entries: Array<{ name: string; content: string | Uint8Array; store?: boolean }>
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
    const method = entry.store ? 0 : 8;
    const compBuf = entry.store ? rawBuf : deflateRawSync(rawBuf);
    const crc = crc32(rawBuf);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compBuf.byteLength, 18);
    localHeader.writeUInt32LE(rawBuf.byteLength, 22);
    localHeader.writeUInt16LE(nameBuf.byteLength, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, compBuf);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compBuf.byteLength, 20);
    centralHeader.writeUInt32LE(rawBuf.byteLength, 24);
    centralHeader.writeUInt16LE(nameBuf.byteLength, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.byteLength + nameBuf.byteLength + compBuf.byteLength;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.byteLength, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

describe("parseXlsxPreview", () => {
  it("解析多工作表、中文共享字符串/富文本、内联字符串、日期、百分比、公式与合并单元格", () => {
    const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="季度汇总" sheetId="1" r:id="rId1"/>
    <sheet name="隐藏辅助表" sheetId="2" state="hidden" r:id="rId2"/>
    <sheet name="明细表" sheetId="3" r:id="rId3"/>
  </sheets>
</workbook>`;

    const relsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="/xl/worksheets/sheet3.xml"/>
</Relationships>`;

    const sharedStringsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="4" uniqueCount="4">
  <si><t>Q4 财务汇总 &amp; 核对</t></si>
  <si><r><t>华东</t></r><r><t xml:space="preserve"> 大区</t></r></si>
  <si><t>完成率</t></si>
  <si><t>上线日期</t></si>
</sst>`;

    const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <numFmts count="1">
    <numFmt numFmtId="164" formatCode="yyyy-mm-dd"/>
  </numFmts>
  <cellXfs count="4">
    <xf numFmtId="0"/>
    <xf numFmtId="10"/>
    <xf numFmtId="164"/>
    <xf numFmtId="22"/>
  </cellXfs>
</styleSheet>`;

    // 46011 在 1900 日期系统对应 2025-12-20（+0.5 为 12:00:00）
    const sheet1Xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" t="s"><v>0</v></c>
    </row>
    <row r="2">
      <c r="A2" t="s"><v>1</v></c>
      <c r="B2" t="s"><v>2</v></c>
      <c r="C2" t="s"><v>3</v></c>
      <c r="D2" t="inlineStr"><is><t>状态</t></is></c>
      <c r="E2" t="inlineStr"><is><t>公式列</t></is></c>
    </row>
    <row r="3">
      <c r="A3"><v>1280.5</v></c>
      <c r="B3" s="1"><v>0.875</v></c>
      <c r="C3" s="2"><v>46011</v></c>
      <c r="D3" t="b"><v>1</v></c>
      <c r="E3"><f>SUM(A3:A3)</f><v>1280.5</v></c>
    </row>
    <row r="4">
      <c r="A4"><v>0.30000000000000004</v></c>
      <c r="B4" t="e"><v>#DIV/0!</v></c>
      <c r="C4" s="3"><v>46011.5</v></c>
      <c r="D4" t="b"><v>0</v></c>
      <c r="E4"><f>AVERAGE(A3:A4)</f></c>
    </row>
  </sheetData>
  <mergeCells count="1">
    <mergeCell ref="A1:E1"/>
  </mergeCells>
</worksheet>`;

    const sheet2Xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>hidden</t></is></c></row></sheetData>
</worksheet>`;

    const sheet3Xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="2">
      <c r="B2" t="inlineStr"><is><t>稀疏单元格_x000A_换行</t></is></c>
    </row>
  </sheetData>
</worksheet>`;

    const xlsxBytes = buildZipBytes([
      { name: "xl/workbook.xml", content: workbookXml },
      { name: "xl/_rels/workbook.xml.rels", content: relsXml },
      { name: "xl/sharedStrings.xml", content: sharedStringsXml },
      { name: "xl/styles.xml", content: stylesXml },
      { name: "xl/worksheets/sheet1.xml", content: sheet1Xml },
      { name: "xl/worksheets/sheet2.xml", content: sheet2Xml },
      { name: "xl/worksheets/sheet3.xml", content: sheet3Xml, store: true }
    ]);

    const res = parseXlsxPreview(xlsxBytes);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.truncated).toBe(false);
    expect(res.data.totalSheets).toBe(2);
    expect(res.data.sheets.map((s) => s.name)).toEqual(["季度汇总", "明细表"]);

    const first = res.data.sheets[0]!;
    expect(first.totalRows).toBe(4);
    expect(first.totalCols).toBe(5);
    expect(first.merges).toEqual([{ startRow: 0, startCol: 0, endRow: 0, endCol: 4 }]);
    expect(first.rows[0]).toEqual(["Q4 财务汇总 & 核对", "", "", "", ""]);
    expect(first.rows[1]).toEqual(["华东 大区", "完成率", "上线日期", "状态", "公式列"]);
    expect(first.rows[2]).toEqual(["1280.5", "87.50%", "2025-12-20", "TRUE", "1280.5"]);
    expect(first.rows[3]).toEqual([
      "0.3",
      "#DIV/0!",
      "2025-12-20 12:00:00",
      "FALSE",
      "=AVERAGE(A3:A4)"
    ]);

    const second = res.data.sheets[1]!;
    expect(second.totalRows).toBe(2);
    expect(second.totalCols).toBe(2);
    expect(second.rows[0]).toEqual(["", ""]);
    expect(second.rows[1]).toEqual(["", "稀疏单元格\n换行"]);
  });

  it("支持 1904 日期系统与行列/工作表截断标记", () => {
    const workbookXml = `<workbook><workbookPr date1904="1"/><sheets>
      <sheet name="表1" sheetId="1" r:id="rId1"/>
      <sheet name="表2" sheetId="2" r:id="rId2"/>
    </sheets></workbook>`;
    const relsXml = `<Relationships>
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
      <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
    </Relationships>`;
    const stylesXml = `<styleSheet><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs></styleSheet>`;
    const sheet1Xml = `<worksheet><sheetData>
      <row r="1"><c r="A1" s="1"><v>1</v></c><c r="B1"><v>2</v></c><c r="C1"><v>3</v></c></row>
      <row r="2"><c r="A2"><v>4</v></c><c r="B2"><v>5</v></c><c r="C2"><v>6</v></c></row>
      <row r="3"><c r="A3"><v>7</v></c><c r="B3"><v>8</v></c><c r="C3"><v>9</v></c></row>
    </sheetData></worksheet>`;
    const sheet2Xml = `<worksheet><sheetData/></worksheet>`;

    const bytes = buildZipBytes([
      { name: "xl/workbook.xml", content: workbookXml },
      { name: "xl/_rels/workbook.xml.rels", content: relsXml },
      { name: "xl/styles.xml", content: stylesXml },
      { name: "xl/worksheets/sheet1.xml", content: sheet1Xml },
      { name: "xl/worksheets/sheet2.xml", content: sheet2Xml }
    ]);

    const res = parseXlsxPreview(bytes, { maxSheets: 1, maxRows: 2, maxCols: 2 });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.truncated).toBe(true);
    expect(res.data.totalSheets).toBe(2);
    expect(res.data.truncatedSheets).toBe(true);
    expect(res.data.sheets).toHaveLength(1);
    expect(res.data.sheets[0]!.rows).toEqual([
      ["1904-01-02", "2"],
      ["4", "5"]
    ]);
    expect(res.data.sheets[0]!.totalRows).toBe(3);
    expect(res.data.sheets[0]!.totalCols).toBe(3);
    expect(res.data.sheets[0]!.truncatedRows).toBe(true);
    expect(res.data.sheets[0]!.truncatedCols).toBe(true);
  });

  it("优雅识别加密 OLE2、损坏文件、体积超限与解压超限", () => {
    const encrypted = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00, 0x00]);
    const encRes = parseXlsxPreview(encrypted);
    expect(encRes.ok).toBe(false);
    if (!encRes.ok) {
      expect(encRes.code).toBe("encrypted");
      expect(encRes.reason).toContain("加密");
    }

    const broken = Buffer.from("not a real xlsx file", "utf8");
    const brokenRes = parseXlsxPreview(broken);
    expect(brokenRes.ok).toBe(false);
    if (!brokenRes.ok) {
      expect(brokenRes.code).toBe("invalid");
      expect(brokenRes.reason).toContain("无法在线预览");
    }

    const tooLargeRes = parseXlsxPreview(Buffer.alloc(128), { maxFileBytes: 64 });
    expect(tooLargeRes.ok).toBe(false);
    if (!tooLargeRes.ok) {
      expect(tooLargeRes.code).toBe("too_large");
      expect(tooLargeRes.reason).toContain("超出预览上限");
    }

    // 拦截高压缩比 Zip Bomb（单个 XML 条目解压超过 maxEntryUncompressedBytes）
    const hugeRowXml = `<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>${"A".repeat(8192)}</t></is></c></row></sheetData></worksheet>`;
    const bombBytes = buildZipBytes([
      { name: "xl/workbook.xml", content: `<workbook><sheets><sheet name="S1" sheetId="1" r:id="rId1"/></sheets></workbook>` },
      {
        name: "xl/_rels/workbook.xml.rels",
        content: `<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`
      },
      { name: "xl/worksheets/sheet1.xml", content: hugeRowXml }
    ]);
    const bombRes = parseXlsxPreview(bombBytes, { maxEntryUncompressedBytes: 1024 });
    expect(bombRes.ok).toBe(false);
    if (!bombRes.ok) {
      expect(bombRes.code).toBe("too_large");
      expect(bombRes.reason).toContain("解压后体积过大");
    }
  });
});
