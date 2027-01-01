import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { SandboxStagedAttachment, Trigger } from "@tracking-harness/superagent-core";
import type { IFileSystemDriver, WriteFileResult } from "@tracking-harness/protocol";
import { SteeringMailbox, SuperagentAgentHost } from "@tracking-harness/harness-core";
import { createPgliteDatabase } from "../index.js";
import { readSuperagentResource } from "../superagent/resources.js";
import { createPgSuperagentRepositories } from "../superagent/pg-repositories.js";
import { SuperagentOrchestrator } from "../superagent/orchestrator.js";
import type { BotRow } from "../chat/types.js";

/**
 * Issues #879 / #881 回归测试：
 * - #879: Bot 私聊通过 `/upload` 写入沙箱根目录的附件在校验会话、Bot、上传者与路径归属后，
 *         随 `stagedAttachments` 投递至当前工单 `/attachments/` 目录（覆盖直传、回退表、同名文件、跨重启与工单隔离）；
 * - #881: Worker 调用 `sa_read(trigger/...)` 回读已落盘的附件时返回稳定可读的本工单路径，
 *         并明确区分 `original_path` 字段，绝不对未投递附件推断为已存在。
 *
 * @author ding.shichen
 */

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

async function createMigratedDb() {
  const migrationsDir = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../migrations"
  );
  const files = (await fs.readdir(migrationsDir)).filter((f) => f.endsWith(".sql")).sort();
  const db = await createPgliteDatabase();
  for (const file of files) {
    const sql = await fs.readFile(path.join(migrationsDir, file), "utf8");
    await db.exec!(sql);
  }
  return { db, migrationsDir, files };
}

function createRealSandboxFs(rootPath: string): IFileSystemDriver {
  const resolvedRoot = path.resolve(rootPath);
  const resolveSafe = async (p: string) => {
    const relInput = (p || "/").trim().replaceAll("\\", "/").replace(/^\/+/, "");
    const abs = path.resolve(resolvedRoot, relInput);
    const rel = path.relative(resolvedRoot, abs);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(`Sandbox path traversal denied: ${p}`);
    }
    return { abs, relPosix: rel ? `/${rel.replaceAll("\\", "/")}` : "/" };
  };
  return {
    id: "cp-test-sandbox-fs",
    getRootPath: () => resolvedRoot,
    setRootPath: async () => {},
    withRootPath: (nextRoot: string) => createRealSandboxFs(nextRoot),
    tree: async () => [],
    lsInfo: async () => [],
    read: async (p: string) => {
      const { abs } = await resolveSafe(p);
      return fs.readFile(abs, "utf8");
    },
    readRaw: async (p: string) => {
      const { abs } = await resolveSafe(p);
      const [text, st] = await Promise.all([fs.readFile(abs, "utf8"), fs.stat(abs)]);
      return { content: text.split(/\r?\n/), createdAt: st.birthtime.toISOString(), modifiedAt: st.mtime.toISOString() };
    },
    readBinary: async (p: string) => {
      const { abs } = await resolveSafe(p);
      const buf = await fs.readFile(abs);
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    },
    write: async (p: string, content: string): Promise<WriteFileResult> => {
      try {
        const { abs, relPosix } = await resolveSafe(p);
        await fs.mkdir(path.dirname(abs), { recursive: true });
        await fs.writeFile(abs, content, "utf8");
        return { path: relPosix };
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
      }
    },
    writeBinary: async (p: string, content: Uint8Array): Promise<WriteFileResult> => {
      try {
        const { abs, relPosix } = await resolveSafe(p);
        await fs.mkdir(path.dirname(abs), { recursive: true });
        await fs.writeFile(abs, content);
        return { path: relPosix };
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
      }
    },
    edit: async () => ({ error: "unsupported" }),
    grepRaw: async () => [],
    globInfo: async () => [],
    exists: async (p: string) => {
      try {
        const { abs } = await resolveSafe(p);
        await fs.access(abs);
        return true;
      } catch {
        return false;
      }
    }
  };
}

describe("#879 & #881 Bot 工单附件暂存与 sa_read(trigger/...) 工单路径映射", () => {
  it("applies 0047_sa_ticket_staged_attachments.sql statically and idempotently", async () => {
    const { db, migrationsDir, files } = await createMigratedDb();
    try {
      expect(files).toContain("0047_sa_ticket_staged_attachments.sql");
      const sql47 = await fs.readFile(
        path.join(migrationsDir, "0047_sa_ticket_staged_attachments.sql"),
        "utf8"
      );
      expect(sql47).toContain("ding.shichen");
      expect(sql47).toContain("sa_ticket_staged_attachments");
      expect(sql47).not.toMatch(/\bPREPARE\b/i);
      expect(sql47).not.toMatch(/\bEXECUTE\b/i);
      expect(sql47).not.toMatch(/\bDO\s+\$\$/i);

      // 幂等重复执行
      await db.exec!(sql47);

      const tbl = await db.query<{ table_name: string }>(
        `SELECT table_name
         FROM information_schema.tables
         WHERE table_schema = 'public' AND table_name = 'sa_ticket_staged_attachments'`
      );
      expect(tbl.rows).toHaveLength(1);
    } finally {
      await db.close();
    }
  }, 30_000);

  it("stages authorized bot_dm sandbox uploads alongside fallback chat attachments and enforces ownership & isolation (#879)", async () => {
    const { db } = await createMigratedDb();
    const sandboxRoot = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-879-"));
    tempDirs.push(sandboxRoot);

    try {
      await db.query("INSERT INTO cc_organizations (id, name, slug) VALUES ('org_1', 'Org1', 'org1')");
      await db.query(
        "INSERT INTO cc_users (id, email, display_name, password_hash) VALUES ('u_owner', 'o@t.local', 'Owner', 'h'), ('u_other', 'x@t.local', 'Other', 'h')"
      );
      await db.query(
        `INSERT INTO cc_workspaces (id, org_id, owner_user_id, name, internal_token_encrypted)
         VALUES ('ws_bot1', 'org_1', 'u_owner', 'Bot1 Space', 'enc_tok_1'),
                ('ws_bot2', 'org_1', 'u_owner', 'Bot2 Space', 'enc_tok_2')`
      );
      await db.query(
        `INSERT INTO cc_bots (id, org_id, owner_user_id, name, runtime_space_id, dm_session_id, status)
         VALUES ('bot_1', 'org_1', 'u_owner', 'Bot1', 'ws_bot1', 'sess_dm_1', 'active'),
                ('bot_2', 'org_1', 'u_owner', 'Bot2', 'ws_bot2', 'sess_dm_2', 'active')`
      );
      await db.query(
        `INSERT INTO cc_cloud_sessions (id, org_id, owner_user_id, kind, bot_id, title)
         VALUES ('sess_dm_1', 'org_1', 'u_owner', 'bot_dm', 'bot_1', 'DM1'),
                ('sess_dm_2', 'org_1', 'u_owner', 'bot_dm', 'bot_2', 'DM2')`
      );

      // 直传至 Bot 沙箱根目录的两份同名文件 + 一份回退至 cc_chat_attachments 的文件 + 一份跨 Bot 文件
      await db.query(
        `INSERT INTO cc_bot_dm_sandbox_uploads (id, org_id, session_id, uploader_user_id, name, path, mime_type, kind, byte_size)
         VALUES ('att_dm_1', 'org_1', 'sess_dm_1', 'u_owner', 'example.txt', '/.tracking-harness/uploads/1001_example.txt', 'text/plain', 'file', 12),
                ('att_dm_2', 'org_1', 'sess_dm_1', 'u_owner', 'example.txt', '/.tracking-harness/uploads/1002_example.txt', 'text/plain', 'file', 12),
                ('att_other_bot', 'org_1', 'sess_dm_2', 'u_owner', 'leak.txt', '/.tracking-harness/uploads/2001_leak.txt', 'text/plain', 'file', 10)`
      );
      await db.query(
        `INSERT INTO cc_chat_attachments (id, org_id, session_id, uploader_user_id, name, mime_type, kind, byte_size, data_base64)
         VALUES ('att_fb_1', 'org_1', 'sess_dm_1', 'u_owner', 'example.csv', 'text/csv', 'file', 7, $1)`,
        [Buffer.from("a,b\n1,2", "utf8").toString("base64")]
      );

      const botRow = {
        id: "bot_1",
        org_id: "org_1",
        owner_user_id: "u_owner",
        name: "Bot1",
        runtime_space_id: "ws_bot1",
        status: "active"
      } as unknown as BotRow;

      // 构造最小 Orchestrator 实例调用 prepareTriggerAttachmentsForWorker
      const fakeOrchestrator = Object.create(SuperagentOrchestrator.prototype) as {
        db: typeof db;
        prepareTriggerAttachmentsForWorker: (
          bot: BotRow,
          triggers: readonly Trigger[]
        ) => Promise<{
          triggers: Trigger[];
          stagedAttachments: SandboxStagedAttachment[];
          stagedRecords: Array<{
            attachmentId: string;
            originalPath: string;
            localPath: string;
            name: string;
            mimeType?: string;
          }>;
        }>;
      };
      fakeOrchestrator.db = db;

      const makeTrigger = (
        id: string,
        actorId: string,
        attachments: Trigger["attachments"]
      ): Trigger => ({
        id,
        source: "chat",
        threads: [{ source: "chat", id: "sess_dm_1:root" }],
        actor: { source: "chat", id: actorId, name: actorId },
        human: true,
        addressed: "direct",
        at: new Date().toISOString(),
        text: "请读取附件",
        channel: {
          source: "chat",
          thread: "chat:sess_dm_1:root",
          address: { sessionId: "sess_dm_1", threadRootId: "root" }
        },
        conversation: { id: "sess_dm_1", kind: "bot_dm", label: "DM1" },
        meta: {},
        attachments
      });

      const trigOk = makeTrigger("tr_ok", "u_owner", [
        {
          id: "att_dm_1",
          name: "example.txt",
          mimeType: "text/plain",
          path: "/.tracking-harness/uploads/1001_example.txt"
        },
        {
          id: "att_dm_2",
          name: "example.txt",
          mimeType: "text/plain",
          path: "/.tracking-harness/uploads/1002_example.txt"
        },
        {
          id: "att_fb_1",
          name: "example.csv",
          mimeType: "text/csv",
          path: "/chat-attachments/att_fb_1/example.csv"
        },
        // 跨 Bot 伪造附件：不得被暂存
        {
          id: "att_other_bot",
          name: "leak.txt",
          mimeType: "text/plain",
          path: "/.tracking-harness/uploads/2001_leak.txt"
        }
      ]);

      // 非上传者引用同一私聊附件：不得被暂存
      const trigWrongActor = makeTrigger("tr_wrong_actor", "u_other", [
        {
          id: "att_dm_1",
          name: "example.txt",
          mimeType: "text/plain",
          path: "/.tracking-harness/uploads/1001_example.txt"
        }
      ]);

      const prepared = await fakeOrchestrator.prepareTriggerAttachmentsForWorker(botRow, [
        trigOk,
        trigWrongActor
      ]);

      expect(prepared.stagedAttachments).toHaveLength(3);
      const dm1 = prepared.stagedAttachments.find((a) => a.id === "att_dm_1")!;
      const dm2 = prepared.stagedAttachments.find((a) => a.id === "att_dm_2")!;
      const fb1 = prepared.stagedAttachments.find((a) => a.id === "att_fb_1")!;

      // 同名文件映射到不同工单路径，互不覆盖
      expect(dm1.localPath).toBe("/attachments/att_dm_1_example.txt");
      expect(dm1.sandboxSourcePath).toBe("/.tracking-harness/uploads/1001_example.txt");
      expect(dm2.localPath).toBe("/attachments/att_dm_2_example.txt");
      expect(dm2.sandboxSourcePath).toBe("/.tracking-harness/uploads/1002_example.txt");
      expect(fb1.localPath).toBe("/attachments/att_fb_1_example.csv");
      expect(fb1.contentBase64).toBe(Buffer.from("a,b\n1,2", "utf8").toString("base64"));

      // 未获授权的跨 Bot 附件和非上传者引用不会被改写或暂存
      expect(prepared.triggers[0]!.attachments![3]!.path).toBe(
        "/.tracking-harness/uploads/2001_leak.txt"
      );
      expect(prepared.triggers[1]!.attachments![0]!.path).toBe(
        "/.tracking-harness/uploads/1001_example.txt"
      );

      // 真实落盘至沙箱隔离工单目录并由 Worker 文件根读回内容
      const botFs = createRealSandboxFs(sandboxRoot);
      await botFs.writeBinary!(
        "/.tracking-harness/uploads/1001_example.txt",
        Buffer.from("first-upload", "utf8")
      );
      await botFs.writeBinary!(
        "/.tracking-harness/uploads/1002_example.txt",
        Buffer.from("second-upload", "utf8")
      );

      const host = new SuperagentAgentHost({
        driver: {
          mode: "sandbox",
          fs: botFs,
          shell: { id: "s", execute: async () => ({ exitCode: 0, output: "", truncated: false }) },
          env: {
            getInfo: async () => ({
              hostLabel: "sb",
              mode: "sandbox",
              platform: process.platform,
              workspaceRoots: [sandboxRoot],
              activeRoot: sandboxRoot,
              vncAvailable: false
            }),
            listSkills: async () => [],
            listMemoryFiles: async () => []
          },
          close: async () => {}
        } as never,
        mailbox: new SteeringMailbox(),
        callbackClient: { callTool: async () => ({}), emitFact: async () => {} },
        resolveModelForSession: async () => {
          throw new Error("unused");
        },
        buildWorkerAgent: async () => ({
          invoke: async () => ({ messages: [] })
        })
      });

      await host.launchWorker({
        botId: "bot_1",
        ticketId: "tkt_dm",
        assignmentId: "asg_dm",
        sessionId: "sa-worker-tkt_dm",
        shortName: "demo",
        title: "DM Demo",
        messageId: "m1",
        text: "read files",
        attachments: prepared.stagedAttachments,
        callback: {
          baseUrl: "http://127.0.0.1:17721",
          token: "tok",
          botId: "bot_1",
          botName: "Bot1",
          botInstructions: "",
          botMemory: ""
        }
      });

      const workerFs = botFs.withRootPath!(path.join(sandboxRoot, "work", "demo"));
      expect(await workerFs.read("/attachments/att_dm_1_example.txt")).toBe("first-upload");
      expect(await workerFs.read("/attachments/att_dm_2_example.txt")).toBe("second-upload");
      expect(await workerFs.read("/attachments/att_fb_1_example.csv")).toBe("a,b\n1,2");
      await host.shutdownAll(500);
    } finally {
      await db.close();
    }
  }, 30_000);

  it("maps staged attachments on sa_read(trigger/...) for worker while keeping original_path distinct and never fabricating unstaged files (#881)", async () => {
    const { db } = await createMigratedDb();
    try {
      await db.query("INSERT INTO cc_organizations (id, name, slug) VALUES ('org_1', 'Org1', 'org1')");
      await db.query(
        "INSERT INTO cc_users (id, email, display_name, password_hash) VALUES ('u_1', 'u1@t.local', 'User1', 'h')"
      );
      await db.query(
        "INSERT INTO cc_workspaces (id, org_id, owner_user_id, name, internal_token_encrypted) VALUES ('ws_1', 'org_1', 'u_1', 'WS', 'enc_tok')"
      );
      await db.query(
        "INSERT INTO cc_bots (id, org_id, owner_user_id, name, runtime_space_id, dm_session_id, status) VALUES ('bot_1', 'org_1', 'u_1', 'Bot1', 'ws_1', 'sess_dm_881', 'active')"
      );

      const repo = createPgSuperagentRepositories(db, "bot_1");
      const longText = "很长的群聊需求描述：".repeat(300);
      const trigger1: Trigger = {
        id: "tr_long_1",
        source: "chat",
        threads: [{ source: "chat", id: "sess_grp:root1" }],
        actor: { source: "chat", id: "u_1", name: "User1" },
        human: true,
        addressed: "mention",
        at: new Date().toISOString(),
        text: longText,
        channel: {
          source: "chat",
          thread: "chat:sess_grp:root1",
          address: { sessionId: "sess_grp", threadRootId: "root1" }
        },
        conversation: { id: "sess_grp", kind: "group", label: "测试群" },
        meta: {},
        attachments: [
          {
            id: "att_csv",
            name: "Q1 report final.csv",
            mimeType: "text/csv",
            path: "/chat-attachments/att_csv/Q1 report final.csv"
          },
          {
            id: "att_png",
            name: "chart.png",
            mimeType: "image/png",
            path: "/chat-attachments/att_png/chart.png"
          },
          {
            id: "att_unstaged",
            name: "pending.pdf",
            mimeType: "application/pdf",
            path: "/chat-attachments/att_unstaged/pending.pdf"
          }
        ]
      };
      await repo.triggers.save(trigger1);

      const now = new Date().toISOString();
      await db.query(
        `INSERT INTO sa_tickets (
           id, bot_id, title, short_name, decision_id, mandate, origin, created_at, updated_at
         ) VALUES (
           'tkt_881', 'bot_1', '长消息附件测试', 'long-msg', 'dec_1',
           $1::jsonb, $2::jsonb, $3::timestamptz, $3::timestamptz
         )`,
        [
          JSON.stringify({ actor: { source: "chat", id: "u_1" }, scope: "test" }),
          JSON.stringify({ triggerId: "tr_long_1", triggerIds: ["tr_long_1"] }),
          now
        ]
      );

      // 仅记录已实际投递成功的 att_csv 和 att_png；att_unstaged 未投递
      await db.query(
        `INSERT INTO sa_ticket_staged_attachments (
           bot_id, ticket_id, attachment_id, original_path, local_path, name, mime_type
         ) VALUES
           ('bot_1', 'tkt_881', 'att_csv', '/chat-attachments/att_csv/Q1 report final.csv', '/attachments/att_csv_Q1_report_final.csv', 'Q1 report final.csv', 'text/csv'),
           ('bot_1', 'tkt_881', 'att_png', '/chat-attachments/att_png/chart.png', '/attachments/att_png_chart.png', 'chart.png', 'image/png')`
      );

      const workerRead = (await readSuperagentResource({
        db,
        chatEvents: {} as never,
        repo,
        botId: "bot_1",
        role: "worker",
        workerTicketId: "tkt_881",
        resource: "trigger/tr_long_1"
      })) as {
        attachments: Array<{ id: string; path: string; original_path?: string; staged?: boolean }>;
      };

      expect(workerRead.attachments).toHaveLength(3);
      // 含空格文件名和二进制附件返回稳定本工单路径，并明确区分 original_path
      expect(workerRead.attachments[0]).toMatchObject({
        id: "att_csv",
        path: "/attachments/att_csv_Q1_report_final.csv",
        original_path: "/chat-attachments/att_csv/Q1 report final.csv",
        staged: true
      });
      expect(workerRead.attachments[1]).toMatchObject({
        id: "att_png",
        path: "/attachments/att_png_chart.png",
        original_path: "/chat-attachments/att_png/chart.png",
        staged: true
      });
      // 未投递附件绝不被推断为已存在在 /attachments/
      expect(workerRead.attachments[2]!.path).toBe("/chat-attachments/att_unstaged/pending.pdf");
      expect(workerRead.attachments[2]!.staged).toBeUndefined();

      // Router 角色回读保持原始中控路径
      const routerRead = (await readSuperagentResource({
        db,
        chatEvents: {} as never,
        repo,
        botId: "bot_1",
        role: "router",
        resource: "trigger/tr_long_1"
      })) as {
        attachments: Array<{ id: string; path: string; original_path?: string }>;
      };
      expect(routerRead.attachments[0]!.path).toBe("/chat-attachments/att_csv/Q1 report final.csv");
      expect(routerRead.attachments[0]!.original_path).toBeUndefined();
    } finally {
      await db.close();
    }
  }, 30_000);
});
