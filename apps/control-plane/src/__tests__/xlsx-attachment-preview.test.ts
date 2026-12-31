import { deflateRawSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import type {
  AttachmentRef,
  BotDetail,
  SessionSummary,
  WorkspaceFilePreviewResult
} from "@tracking-harness/protocol";
import {
  registerCloudBotCleanup,
  rpcCall,
  setupSuperagentCluster
} from "./helpers/cloud-bots-helpers.js";

registerCloudBotCleanup();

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

function buildMinimalXlsx(sheets: Array<{ name: string; rows: string[][] }>): Buffer {
  const entries: Array<{ name: string; data: Buffer }> = [
    {
      name: "xl/workbook.xml",
      data: Buffer.from(
        `<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheets
          .map(
            (s, i) => `<sheet name="${s.name}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`
          )
          .join("")}</sheets></workbook>`,
        "utf8"
      )
    },
    {
      name: "xl/_rels/workbook.xml.rels",
      data: Buffer.from(
        `<Relationships>${sheets
          .map(
            (_, i) =>
              `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`
          )
          .join("")}</Relationships>`,
        "utf8"
      )
    },
    ...sheets.map((sheet, i) => ({
      name: `xl/worksheets/sheet${i + 1}.xml`,
      data: Buffer.from(
        `<worksheet><sheetData>${sheet.rows
          .map(
            (row, rIdx) =>
              `<row r="${rIdx + 1}">${row
                .map(
                  (cell, cIdx) =>
                    `<c r="${String.fromCharCode(65 + cIdx)}${rIdx + 1}" t="inlineStr"><is><t>${cell}</t></is></c>`
                )
                .join("")}</row>`
          )
          .join("")}</sheetData></worksheet>`,
        "utf8"
      )
    }))
  ];

  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const comp = deflateRawSync(entry.data);
    const crc = crc32(entry.data);

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x0800, 6);
    lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.byteLength, 18);
    lh.writeUInt32LE(entry.data.byteLength, 22);
    lh.writeUInt16LE(nameBuf.byteLength, 26);
    locals.push(lh, nameBuf, comp);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(8, 10);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(comp.byteLength, 20);
    ch.writeUInt32LE(entry.data.byteLength, 24);
    ch.writeUInt16LE(nameBuf.byteLength, 28);
    ch.writeUInt32LE(offset, 42);
    centrals.push(ch, nameBuf);

    offset += lh.byteLength + nameBuf.byteLength + comp.byteLength;
  }

  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.byteLength, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...locals, centralBuf, eocd]);
}

describe("control-plane .xlsx attachment preview", () => {
  it("直接解析聊天附件表中的 .xlsx 并返回结构化 spreadsheet 预览，且损坏文件优雅降级", async () => {
    const { baseUrl, sandboxManager, alice, bob } = await setupSuperagentCluster();
    const botRes = await rpcCall<{ bot: BotDetail }>(baseUrl, alice.accessToken, "bot.create", {
      name: "表格汇总助手",
      instructions: "负责汇总报表"
    });
    const group = await rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.create", {
      kind: "group",
      title: "财务核对群",
      participantUserIds: [bob.user.id],
      participantBotIds: [botRes.bot.id]
    });

    const ensureSpy = vi.spyOn(sandboxManager, "ensureSandbox");
    const xlsxBytes = buildMinimalXlsx([
      {
        name: "月度汇总",
        rows: [
          ["部门", "预算"],
          ["研发部", "520000"]
        ]
      },
      {
        name: "人员明细",
        rows: [["姓名"], ["张三"]]
      }
    ]);

    const uploadRes = await fetch(`${baseUrl}/upload`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${alice.accessToken}`
      },
      body: JSON.stringify({
        sessionId: group.id,
        name: "budget-2026.xlsx",
        mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        contentBase64: xlsxBytes.toString("base64")
      })
    });
    expect(uploadRes.status).toBe(200);
    const xlsxAtt = (await uploadRes.json()) as AttachmentRef;

    const brokenRes = await fetch(`${baseUrl}/upload`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${alice.accessToken}`
      },
      body: JSON.stringify({
        sessionId: group.id,
        name: "broken.xlsx",
        mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        contentBase64: Buffer.from("not-a-zip", "utf8").toString("base64")
      })
    });
    expect(brokenRes.status).toBe(200);
    const brokenAtt = (await brokenRes.json()) as AttachmentRef;

    // 通过 session.send 将两个附件发布到群聊，另一位群成员 Bob 即可预览
    await rpcCall(baseUrl, alice.accessToken, "session.send", {
      sessionId: group.id,
      content: "上传了两份表格文件供核对",
      attachments: [xlsxAtt, brokenAtt]
    });

    // 预览聊天附件直接读取数据库记录，不会触发 ensureSandbox
    ensureSpy.mockClear();
    const preview = await rpcCall<WorkspaceFilePreviewResult>(
      baseUrl,
      bob.accessToken,
      "workspace.previewFile",
      { sessionId: group.id, path: xlsxAtt.path }
    );
    expect(ensureSpy).not.toHaveBeenCalled();
    expect(preview.kind).toBe("spreadsheet");
    expect(preview.spreadsheet?.totalSheets).toBe(2);
    expect(preview.spreadsheet?.sheets[0]).toMatchObject({
      name: "月度汇总",
      rows: [
        ["部门", "预算"],
        ["研发部", "520000"]
      ]
    });
    expect(preview.spreadsheet?.sheets[1]?.name).toBe("人员明细");

    // 损坏文件优雅返回 unsupported + 中文原因
    const brokenPreview = await rpcCall<WorkspaceFilePreviewResult>(
      baseUrl,
      bob.accessToken,
      "workspace.previewFile",
      { sessionId: group.id, path: brokenAtt.path }
    );
    expect(brokenPreview.kind).toBe("unsupported");
    expect(brokenPreview.reason).toContain("无法在线预览");

    // 下载原件返回完整原始字节与精确 .xlsx MIME（不会被污染为 application/zip）
    const rawRead = await rpcCall<{ contentBase64?: string; mimeType?: string }>(
      baseUrl,
      bob.accessToken,
      "workspace.readFile",
      { sessionId: group.id, path: xlsxAtt.path, encoding: "base64" }
    );
    expect(Buffer.from(rawRead.contentBase64 ?? "", "base64").equals(xlsxBytes)).toBe(true);
    expect(rawRead.mimeType).toBe(
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    );

    // 即使上传时传入被污染的 application/zip，落库与下载均自动纠正为精确 .xlsx MIME
    const pollutedUploadRes = await fetch(`${baseUrl}/upload`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${alice.accessToken}`
      },
      body: JSON.stringify({
        sessionId: group.id,
        name: "polluted-sheet.xlsx",
        mimeType: "application/zip",
        contentBase64: xlsxBytes.toString("base64")
      })
    });
    expect(pollutedUploadRes.status).toBe(200);
    const pollutedAtt = (await pollutedUploadRes.json()) as AttachmentRef;
    expect(pollutedAtt.mimeType).toBe(
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    );
    await rpcCall(baseUrl, alice.accessToken, "session.send", {
      sessionId: group.id,
      content: "补发一份测试表格",
      attachments: [pollutedAtt]
    });
    const pollutedRead = await rpcCall<{ contentBase64?: string; mimeType?: string }>(
      baseUrl,
      bob.accessToken,
      "workspace.readFile",
      { sessionId: group.id, path: pollutedAtt.path, encoding: "base64" }
    );
    expect(pollutedRead.mimeType).toBe(
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    );
  }, 30_000);
});
