import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { deflateRawSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { createLocalDriver, LocalFileSystemDriver, LocalShellDriver } from "@tracking-harness/driver-local";
import {
  createEnhancedFilesystemMiddleware,
  createHarnessCompositeBackend,
  DeterministicMockChatModel
} from "@tracking-harness/harness-core";
import type { JsonRpcResponse } from "@tracking-harness/protocol";
import { createHarnessServer } from "../index.js";
import { execFileAsync, cleanups, registerServerCleanup } from "./helpers/harness-server-helpers.js";

registerServerCleanup();

describe("harness-server workspace files, uploads & preview", () => {
  it("preserves every edit to a partially read real workspace file in one tool batch", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "th-file-tool-batch-"));
    cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
    const driver = new LocalFileSystemDriver(root);
    const tools = createEnhancedFilesystemMiddleware({
      backend: createHarnessCompositeBackend(driver, new LocalShellDriver(root))
    }).tools ?? [];
    const file_path = "/tickets.ts";
    let callId = 0;
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await tools.find((tool) => tool.name === name)!.invoke({ file_path, ...args }, {
        toolCall: { id: `batch-${++callId}` }, state: {}, config: {}, context: {}, store: null, writer: null
      });
      return JSON.stringify(result);
    };
    const lines = Array.from({ length: 598 }, (_, i) => `row:${i + 1};`);
    await driver.write(file_path, lines.join("\r\n"));
    expect(await call("read_file", {})).toContain("lines 1-500");
    expect(await call("read_file", { offset: 490 })).toContain("lines 491-598");
    const targets = [...Array.from({ length: 23 }, (_, i) => i + 34), ...Array.from({ length: 7 }, (_, i) => i + 492)];
    const edits = await Promise.all(targets.map((row) => call("edit_file", {
      old_string: `row:${row};`, new_string: `// ${row}\nupdated:${row};`
    })));
    expect(edits.every((result) => result.includes("Successfully replaced 1"))).toBe(true);
    const expected = lines.map((line, i) => targets.includes(i + 1) ? `// ${i + 1}\r\nupdated:${i + 1};` : line).join("\r\n");
    expect(await fs.readFile(path.join(root, "tickets.ts"), "utf8")).toBe(expected);
  });

  it("handles workspace.writeFile RPC with traversal guard and local apiKeyEnv without plaintext persistence (#104)", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-srv-issue104-"));
    const dbPath = path.join(tmpDir, "harness.db");
    const driver = createLocalDriver({
      workspaceRoot: tmpDir,
      dbPath,
      enableBrowser: false
    });

    const seenAuth: string[] = [];
    const stubServer = await new Promise<{ port: number; close: () => Promise<void> }>((resolve) => {
      const srv = http.createServer((req, res) => {
        seenAuth.push(String(req.headers.authorization ?? ""));
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "stub-env-model" }] }));
      });
      srv.listen(0, "127.0.0.1", () => {
        const addr = srv.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        resolve({
          port,
          close: () => new Promise<void>((resClose) => srv.close(() => resClose()))
        });
      });
    });

    const server = await createHarnessServer({
      driver,
      envLookup: (key) => (key === "TH_SRV_LOCAL_KEY" ? "sk-srv-secret-104" : undefined)
    });
    const baseUrl = await server.listen(0, "127.0.0.1");

    cleanups.push(async () => {
      await server.close();
      await stubServer.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    });

    const rpc = async (method: string, params: unknown) => {
      const res = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: Date.now(), method, params })
      });
      return (await res.json()) as JsonRpcResponse;
    };

    // 1. workspace.writeFile 写入并读取，且拦截路径穿越
    const writeRes = await rpc("workspace.writeFile", {
      path: "artifacts/demo.py",
      content: "print('saved from artifact')\n"
    });
    expect(writeRes.error).toBeUndefined();
    expect(writeRes.result).toEqual({ path: "/artifacts/demo.py" });

    const readRes = await rpc("workspace.readFile", { path: "artifacts/demo.py" });
    expect(readRes.error).toBeUndefined();
    expect((readRes.result as { content: string }).content).toContain("print('saved from artifact')");

    const traversalRes = await rpc("workspace.writeFile", {
      path: "../outside-escape.txt",
      content: "blocked"
    });
    expect(traversalRes.error?.code).toBe(-32000);
    expect(traversalRes.error?.message).toContain("Path traversal denied");

    // 2. apiKeyEnv 落盘至 SQLite 不含明文密钥且可正常发现模型
    const updatedRes = await rpc("settings.update", {
      providers: [
        {
          id: "prov-srv-env",
          name: "Local Env Stub",
          type: "openai",
          baseUrl: `http://127.0.0.1:${stubServer.port}/v1`,
          apiKeyEnv: "TH_SRV_LOCAL_KEY",
          enabled: true,
          scope: "local",
          managed: false
        }
      ]
    });
    expect(updatedRes.error).toBeUndefined();

    const persistedSettings = await driver.persistence.settings.get();
    expect(persistedSettings?.providers[0]?.apiKey).toBeUndefined();
    expect(persistedSettings?.providers[0]?.apiKeyEnv).toBe("TH_SRV_LOCAL_KEY");
    expect(JSON.stringify(persistedSettings)).not.toContain("sk-srv-secret-104");

    const fetchRes = await rpc("provider.fetchModels", { providerId: "prov-srv-env" });
    expect(fetchRes.error).toBeUndefined();
    expect((fetchRes.result as { models: Array<{ model: string }> }).models.map((m) => m.model)).toEqual([
      "stub-env-model"
    ]);
    expect(seenAuth[0]).toBe("Bearer sk-srv-secret-104");

    // 3. 无 sessionId 时仍支持 workspace.mount 与 workspace.contextPreview
    const mountDir = path.join(tmpDir, "mounted-draft");
    await fs.mkdir(mountDir, { recursive: true });
    const mountRes = await rpc("workspace.mount", { rootPath: mountDir });
    expect(mountRes.error).toBeUndefined();
    expect((mountRes.result as { activeRoot: string }).activeRoot).toBe(mountDir);

    const previewRes = await rpc("workspace.contextPreview", { workspaceRoot: mountDir });
    expect(previewRes.error).toBeUndefined();
    expect((previewRes.result as { categories: unknown[] }).categories).toHaveLength(8);
  }, 15_000);

  it("infers image kind and mimeType on POST /upload when client omits mimeType (#176)", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-srv-upload-176-"));
    const driver = createLocalDriver({
      workspaceRoot: tmpDir,
      dbPath: ":memory:",
      enableBrowser: false
    });
    const server = await createHarnessServer({ driver });
    const baseUrl = await server.listen(0, "127.0.0.1");

    cleanups.push(async () => {
      await server.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    });

    const tinyPngB64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const fakeJpgB64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).toString("base64");

    // 1) 省略 mimeType 上传 .png
    const pngRes = await fetch(`${baseUrl}/upload`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "desktop-shot.PNG", contentBase64: tinyPngB64 })
    });
    expect(pngRes.status).toBe(200);
    const pngAtt = (await pngRes.json()) as {
      kind: string;
      mimeType?: string;
      path: string;
    };
    expect(pngAtt.kind).toBe("image");
    expect(pngAtt.mimeType).toBe("image/png");
    const savedPngBytes = await driver.fs.readBinary!(pngAtt.path);
    expect(Buffer.from(savedPngBytes).equals(Buffer.from(tinyPngB64, "base64"))).toBe(true);
    const savedPngText = await driver.fs.read(pngAtt.path);
    expect(savedPngText).not.toContain("[base64:");

    // 2) 传非图片占位 mimeType (application/octet-stream) 上传 .jpg
    const jpgRes = await fetch(`${baseUrl}/upload`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "photo.jpg",
        contentBase64: fakeJpgB64,
        mimeType: "application/octet-stream"
      })
    });
    expect(jpgRes.status).toBe(200);
    const jpgAtt = (await jpgRes.json()) as {
      kind: string;
      mimeType?: string;
      path: string;
    };
    expect(jpgAtt.kind).toBe("image");
    expect(jpgAtt.mimeType).toBe("image/jpeg");
    const savedJpgBytes = await driver.fs.readBinary!(jpgAtt.path);
    expect(Buffer.from(savedJpgBytes).equals(Buffer.from(fakeJpgB64, "base64"))).toBe(true);

    // 3) Web 正常携带 file.type 时不得回退
    const webRes = await fetch(`${baseUrl}/upload`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "web-clip.webp",
        contentBase64: tinyPngB64,
        mimeType: "image/webp"
      })
    });
    expect(webRes.status).toBe(200);
    const webAtt = (await webRes.json()) as { kind: string; mimeType?: string };
    expect(webAtt.kind).toBe("image");
    expect(webAtt.mimeType).toBe("image/webp");

    // 4) 非图片文件保持 kind = "file"
    const pdfRes = await fetch(`${baseUrl}/upload`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "manual.pdf",
        contentBase64: Buffer.from("%PDF-1.4").toString("base64")
      })
    });
    expect(pdfRes.status).toBe(200);
    const pdfAtt = (await pdfRes.json()) as { kind: string; mimeType?: string };
    expect(pdfAtt.kind).toBe("file");
  });

  it("writes raw bytes to session/worktree workspace on POST /upload and validates errors (#175)", async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-srv-upload-175-"));
    const repoDir = path.join(baseDir, "repo");
    const dataDir = path.join(baseDir, "data");
    await fs.mkdir(repoDir, { recursive: true });
    await fs.mkdir(dataDir, { recursive: true });

    await execFileAsync("git", ["init"], { cwd: repoDir, windowsHide: true });
    await execFileAsync("git", ["config", "user.name", "Test Upload 175"], { cwd: repoDir, windowsHide: true });
    await execFileAsync("git", ["config", "user.email", "upload175@example.com"], { cwd: repoDir, windowsHide: true });
    await fs.writeFile(path.join(repoDir, "README.md"), "# Upload 175 Repo\n", "utf8");
    await execFileAsync("git", ["add", "README.md"], { cwd: repoDir, windowsHide: true });
    await execFileAsync("git", ["commit", "-m", "init"], { cwd: repoDir, windowsHide: true });
    await execFileAsync("git", ["branch", "-M", "main"], { cwd: repoDir, windowsHide: true });

    const driver = createLocalDriver({
      workspaceRoot: repoDir,
      dbPath: path.join(dataDir, "harness.db"),
      enableBrowser: false
    });
    const server = await createHarnessServer({ driver });
    const baseUrl = await server.listen(0, "127.0.0.1");

    cleanups.push(async () => {
      await server.close();
      await fs.rm(baseDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });

    const rpc = async (method: string, params: unknown) => {
      const res = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: Date.now(), method, params })
      });
      return (await res.json()) as JsonRpcResponse;
    };

    await rpc("settings.update", {
      activeModelId: "prov-m175::vision-mock",
      providers: [{ id: "prov-m175", name: "Mock", type: "mock", enabled: true }],
      models: [
        {
          id: "prov-m175::vision-mock",
          providerId: "prov-m175",
          provider: "mock",
          model: "mock-echo-agent",
          label: "Mock Vision 175",
          enabled: true,
          supportsVision: true,
          supportsReasoning: false,
          supportedReasoningEfforts: [],
          reasoningEffort: "low",
          contextWindowTokens: 128_000,
          maxOutputTokens: 4096,
          temperature: 0.2,
          fallbackModels: []
        }
      ],
      worktreePreferences: { worktreeBranchPrefix: "feat/", defaultUseWorktree: false }
    });

    const wtRes = await rpc("session.create", {
      title: "Upload 175 Worktree",
      useWorktree: true
    });
    expect(wtRes.error).toBeUndefined();
    const wtSession = wtRes.result as {
      id: string;
      workspaceRoot: string;
      worktree?: { path: string; branch: string };
    };
    expect(wtSession.worktree).toBeDefined();

    const pngBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64"
    );
    const pdfBytes = Buffer.from("%PDF-1.4\n%\xe2\xe3\xcf\xd3\n1 0 obj<<>>endobj\n%%EOF", "latin1");
    const mdText = "# Worktree Attachment\n\n原始文本内容 175\n";
    const jsonText = '{"ok":true,"issue":175}\n';

    const uploadToSession = async (name: string, buf: Buffer, mimeType: string) => {
      const res = await fetch(`${baseUrl}/upload`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name,
          mimeType,
          sessionId: wtSession.id,
          contentBase64: buf.toString("base64")
        })
      });
      expect(res.status).toBe(200);
      return (await res.json()) as {
        id: string;
        kind: string;
        name: string;
        path: string;
        mimeType?: string;
        sizeBytes?: number;
      };
    };

    const pngAtt = await uploadToSession("wt-shot.png", pngBytes, "image/png");
    const pdfAtt = await uploadToSession("wt-manual.pdf", pdfBytes, "application/pdf");
    const mdAtt = await uploadToSession("wt-notes.md", Buffer.from(mdText, "utf8"), "text/markdown");
    const jsonAtt = await uploadToSession("wt-config.json", Buffer.from(jsonText, "utf8"), "application/json");

    // 1) 文件仅落在 Worktree 的 /.tracking-harness/uploads/ 下，且内容为原始字节（无 [base64:] 包装）
    for (const [att, expectedBuf] of [
      [pngAtt, pngBytes],
      [pdfAtt, pdfBytes],
      [mdAtt, Buffer.from(mdText, "utf8")],
      [jsonAtt, Buffer.from(jsonText, "utf8")]
    ] as const) {
      expect(att.path.startsWith("/.tracking-harness/uploads/")).toBe(true);
      const wtDiskPath = path.join(wtSession.worktree!.path, att.path.replace(/^\/+/, ""));
      const mainDiskPath = path.join(repoDir, att.path.replace(/^\/+/, ""));
      const actualBuf = await fs.readFile(wtDiskPath);
      expect(actualBuf.equals(expectedBuf)).toBe(true);
      expect(actualBuf.toString("latin1")).not.toContain("[base64:");
      await expect(fs.access(mainDiskPath)).rejects.toThrow();
    }

    // 2) 会话内 workspace.readFile 与 Agent read_file 均能读取 worktree 内文件真实内容
    const readMdRpc = await rpc("workspace.readFile", { sessionId: wtSession.id, path: mdAtt.path });
    expect((readMdRpc.result as { content: string }).content).toBe(mdText);
    const readMainErr = await rpc("workspace.readFile", { path: mdAtt.path });
    expect(readMainErr.error).toBeDefined();

    await rpc("session.send", {
      sessionId: wtSession.id,
      content: `[read:${pdfAtt.path}] 请确认 Worktree PDF 附件`,
      attachments: [pngAtt, pdfAtt, mdAtt, jsonAtt]
    });

    const deadline = Date.now() + 15_000;
    type SessionDetailShape = {
      session: { status: string };
      events: Array<{ event: { type: string; toolName?: string; result?: string } }>;
    };
    let detailResult: SessionDetailShape | undefined;
    while (Date.now() < deadline) {
      const detRes = await rpc("session.get", { sessionId: wtSession.id });
      const det = detRes.result as SessionDetailShape | undefined;
      if (det?.session.status === "idle") {
        detailResult = det;
        break;
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    expect(detailResult?.session.status).toBe("idle");
    const toolEv = detailResult?.events.find(
      (e) => e.event.type === "tool.completed" && e.event.toolName === "read_file"
    );
    expect(toolEv?.event.result).toContain(`application/pdf，${pdfBytes.byteLength} 字节`);

    // 3) 异常参数与无效 sessionId 返回简体中文错误提示
    const missingBodyRes = await fetch(`${baseUrl}/upload`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "empty.txt" })
    });
    expect(missingBodyRes.status).toBe(400);
    expect(((await missingBodyRes.json()) as { error: string }).error).toContain("上传参数无效");

    const badNameRes = await fetch(`${baseUrl}/upload`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "..", contentBase64: "AAAA" })
    });
    expect(badNameRes.status).toBe(400);
    expect(((await badNameRes.json()) as { error: string }).error).toContain("文件名无效");

    const missingSessRes = await fetch(`${baseUrl}/upload`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "orphan.txt",
        contentBase64: Buffer.from("x").toString("base64"),
        sessionId: "sess_not_exists_175"
      })
    });
    expect(missingSessRes.status).toBe(404);
    expect(((await missingSessRes.json()) as { error: string }).error).toContain("未找到目标会话");

    await rpc("session.delete", {
      sessionId: wtSession.id,
      removeWorktree: true,
      forceRemoveWorktree: true,
      deleteWorktreeBranch: true
    });
  }, 25_000);

  it("workspace.previewFile 准确返回图片原始 Base64、可读 UTF-8 文本与不可预览类型的中文拦截，并支持 Worktree 路由 (#179)", async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-preview-repo-179-"));
    const repoDir = path.join(baseDir, "repo");
    const dataDir = path.join(baseDir, "data");
    await fs.mkdir(repoDir, { recursive: true });
    await fs.mkdir(dataDir, { recursive: true });

    await execFileAsync("git", ["init"], { cwd: repoDir, windowsHide: true });
    await execFileAsync("git", ["config", "user.name", "Preview Test 179"], { cwd: repoDir, windowsHide: true });
    await execFileAsync("git", ["config", "user.email", "preview179@example.com"], { cwd: repoDir, windowsHide: true });
    await fs.writeFile(path.join(repoDir, "README.md"), "# Preview 179 Repo\n", "utf8");
    await execFileAsync("git", ["add", "README.md"], { cwd: repoDir, windowsHide: true });
    await execFileAsync("git", ["commit", "-m", "init"], { cwd: repoDir, windowsHide: true });
    await execFileAsync("git", ["branch", "-M", "main"], { cwd: repoDir, windowsHide: true });

    const driver = createLocalDriver({
      workspaceRoot: repoDir,
      dbPath: path.join(dataDir, "harness.db"),
      enableBrowser: false
    });
    const server = await createHarnessServer({ driver });
    const baseUrl = await server.listen(0, "127.0.0.1");
    cleanups.push(async () => {
      await server.close();
      await fs.rm(baseDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const rpc = async (method: string, params: unknown) => {
      const res = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: `${method}_${Date.now()}`, method, params })
      });
      return (await res.json()) as {
        result?: {
          path: string;
          name: string;
          kind: "image" | "text" | "spreadsheet" | "unsupported";
          mimeType: string;
          sizeBytes: number;
          contentBase64?: string;
          textContent?: string;
          spreadsheet?: {
            sheets: Array<{
              name: string;
              rows: string[][];
              totalRows: number;
              totalCols: number;
            }>;
            totalSheets: number;
          };
          truncated?: boolean;
          reason?: string;
        };
        error?: { code: number; message: string };
      };
    };

    const pngBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64"
    );
    const pdfBytes = Buffer.from("%PDF-1.4\n%\xe2\xe3\xcf\xd3\n1 0 obj<<>>endobj\n%%EOF", "latin1");
    const zipBytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
    const rawBinNoExt = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x00, 0xff]);
    const mdText = "# 预览标题\n\n第一行中文内容\n第二行正文\n第三行结束\n";
    const tsText = "export const issue = 179;\nconsole.log('preview ok');\n";

    await driver.fs.writeBinary!("/assets/logo.png", pngBytes);
    await driver.fs.writeBinary!("/docs/manual.pdf", pdfBytes);
    await driver.fs.writeBinary!("/docs/bundle.zip", zipBytes);
    await driver.fs.writeBinary!("/docs/mystery-blob", rawBinNoExt);
    await driver.fs.write("/docs/guide.md", mdText);
    await driver.fs.write("/src/app.ts", tsText);
    await driver.fs.write("/docs/zh-boundary.txt", "你好世界".repeat(20));

    // 1. 图片返回原始 Base64（无 [base64:] 包装）
    const imgRes = await rpc("workspace.previewFile", { path: "/assets/logo.png" });
    expect(imgRes.error).toBeUndefined();
    expect(imgRes.result?.kind).toBe("image");
    expect(imgRes.result?.mimeType).toBe("image/png");
    expect(imgRes.result?.sizeBytes).toBe(pngBytes.byteLength);
    expect(Buffer.from(imgRes.result?.contentBase64 ?? "", "base64").equals(pngBytes)).toBe(true);

    // 2. Markdown、TypeScript 与多字节中文按字节/行截断不产生乱码
    const mdRes = await rpc("workspace.previewFile", { path: "/docs/guide.md", maxLines: 3 });
    expect(mdRes.result?.kind).toBe("text");
    expect(mdRes.result?.mimeType).toBe("text/markdown");
    expect(mdRes.result?.textContent).toBe("# 预览标题\n\n第一行中文内容");
    expect(mdRes.result?.truncated).toBe(true);

    const tsRes = await rpc("workspace.previewFile", { path: "/src/app.ts" });
    expect(tsRes.result?.kind).toBe("text");
    expect(tsRes.result?.textContent).toBe(tsText);
    expect(tsRes.result?.truncated).toBe(false);

    // 按非 3 字节整数倍字节上限截断中文，应回退到完整字符边界而不被误判为二进制
    const zhBoundaryRes = await rpc("workspace.previewFile", {
      path: "/docs/zh-boundary.txt",
      maxBytes: 10
    });
    expect(zhBoundaryRes.result?.kind).toBe("text");
    expect(zhBoundaryRes.result?.textContent).toBe("你好世");
    expect(zhBoundaryRes.result?.truncated).toBe(true);

    // 3. PDF、ZIP、无扩展名二进制与目录均返回 unsupported + 中文提示
    for (const badPath of ["/docs/manual.pdf", "/docs/bundle.zip", "/docs/mystery-blob", "/docs"]) {
      const badRes = await rpc("workspace.previewFile", { path: badPath });
      expect(badRes.error).toBeUndefined();
      expect(badRes.result?.kind).toBe("unsupported");
      expect(badRes.result?.reason).toContain("暂不支持");
      expect(badRes.result?.textContent).toBeUndefined();
    }

    // 3.5 .xlsx 电子表格返回结构化 spreadsheet 预览，且损坏的 .xlsx 优雅降级为 unsupported
    const buildMinimalXlsx = (sheetName: string, rows: string[][]): Buffer => {
      const crc32 = (buf: Uint8Array): number => {
        let crc = 0xffffffff;
        for (let i = 0; i < buf.byteLength; i += 1) {
          crc ^= buf[i]!;
          for (let j = 0; j < 8; j += 1) {
            crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
          }
        }
        return (crc ^ 0xffffffff) >>> 0;
      };
      const sheetRowsXml = rows
        .map(
          (row, rIdx) =>
            `<row r="${rIdx + 1}">${row
              .map(
                (cell, cIdx) =>
                  `<c r="${String.fromCharCode(65 + cIdx)}${rIdx + 1}" t="inlineStr"><is><t>${cell}</t></is></c>`
              )
              .join("")}</row>`
        )
        .join("");
      const entries = [
        {
          name: "xl/workbook.xml",
          data: Buffer.from(
            `<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${sheetName}" sheetId="1" r:id="rId1"/></sheets></workbook>`,
            "utf8"
          )
        },
        {
          name: "xl/_rels/workbook.xml.rels",
          data: Buffer.from(
            `<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
            "utf8"
          )
        },
        {
          name: "xl/worksheets/sheet1.xml",
          data: Buffer.from(`<worksheet><sheetData>${sheetRowsXml}</sheetData></worksheet>`, "utf8")
        }
      ];
      const locals: Buffer[] = [];
      const centrals: Buffer[] = [];
      let off = 0;
      for (const e of entries) {
        const nameBuf = Buffer.from(e.name, "utf8");
        const comp = deflateRawSync(e.data);
        const crc = crc32(e.data);
        const lh = Buffer.alloc(30);
        lh.writeUInt32LE(0x04034b50, 0);
        lh.writeUInt16LE(20, 4);
        lh.writeUInt16LE(0x0800, 6);
        lh.writeUInt16LE(8, 8);
        lh.writeUInt32LE(crc, 14);
        lh.writeUInt32LE(comp.byteLength, 18);
        lh.writeUInt32LE(e.data.byteLength, 22);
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
        ch.writeUInt32LE(e.data.byteLength, 24);
        ch.writeUInt16LE(nameBuf.byteLength, 28);
        ch.writeUInt32LE(off, 42);
        centrals.push(ch, nameBuf);
        off += lh.byteLength + nameBuf.byteLength + comp.byteLength;
      }
      const cBuf = Buffer.concat(centrals);
      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(0x06054b50, 0);
      eocd.writeUInt16LE(entries.length, 8);
      eocd.writeUInt16LE(entries.length, 10);
      eocd.writeUInt32LE(cBuf.byteLength, 12);
      eocd.writeUInt32LE(off, 16);
      return Buffer.concat([...locals, cBuf, eocd]);
    };

    const xlsxBytes = buildMinimalXlsx("销售报表", [
      ["区域", "营收"],
      ["华北", "9800"]
    ]);
    await driver.fs.writeBinary!("/reports/sales.xlsx", xlsxBytes);
    await driver.fs.writeBinary!("/reports/corrupt.xlsx", Buffer.from("broken-xlsx", "utf8"));

    const xlsxRes = await rpc("workspace.previewFile", { path: "/reports/sales.xlsx" });
    expect(xlsxRes.error).toBeUndefined();
    expect(xlsxRes.result?.kind).toBe("spreadsheet");
    expect(xlsxRes.result?.mimeType).toBe(
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    );
    expect(xlsxRes.result?.sizeBytes).toBe(xlsxBytes.byteLength);
    expect(xlsxRes.result?.spreadsheet?.totalSheets).toBe(1);
    expect(xlsxRes.result?.spreadsheet?.sheets[0]).toMatchObject({
      name: "销售报表",
      rows: [
        ["区域", "营收"],
        ["华北", "9800"]
      ],
      totalRows: 2,
      totalCols: 2
    });

    const corruptXlsxRes = await rpc("workspace.previewFile", { path: "/reports/corrupt.xlsx" });
    expect(corruptXlsxRes.error).toBeUndefined();
    expect(corruptXlsxRes.result?.kind).toBe("unsupported");
    expect(corruptXlsxRes.result?.reason).toContain("无法在线预览");

    // 3.6 workspace.readFile (encoding: base64) 读取 .xlsx/.docx/.xls 等二进制办公文档时返回精确 MIME，不被 PKZIP/OLE2 魔数覆写为 application/zip
    await driver.fs.writeBinary!("/reports/summary.docx", xlsxBytes);
    await driver.fs.writeBinary!(
      "/reports/legacy.xls",
      Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00, 0x00])
    );
    await driver.fs.writeBinary!("/reports/raw-zip-no-ext", xlsxBytes);

    const readXlsxBin = await rpc("workspace.readFile", {
      path: "/reports/sales.xlsx",
      encoding: "base64"
    });
    expect(readXlsxBin.error).toBeUndefined();
    expect((readXlsxBin.result as { mimeType?: string }).mimeType).toBe(
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    );

    const readDocxBin = await rpc("workspace.readFile", {
      path: "/reports/summary.docx",
      encoding: "base64"
    });
    expect(readDocxBin.error).toBeUndefined();
    expect((readDocxBin.result as { mimeType?: string }).mimeType).toBe(
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    );

    const readXlsBin = await rpc("workspace.readFile", {
      path: "/reports/legacy.xls",
      encoding: "base64"
    });
    expect(readXlsBin.error).toBeUndefined();
    expect((readXlsBin.result as { mimeType?: string }).mimeType).toBe("application/vnd.ms-excel");

    const readZipBin = await rpc("workspace.readFile", {
      path: "/docs/bundle.zip",
      encoding: "base64"
    });
    expect(readZipBin.error).toBeUndefined();
    expect((readZipBin.result as { mimeType?: string }).mimeType).toBe("application/zip");

    const readNoExtZipBin = await rpc("workspace.readFile", {
      path: "/reports/raw-zip-no-ext",
      encoding: "base64"
    });
    expect(readNoExtZipBin.error).toBeUndefined();
    expect((readNoExtZipBin.result as { mimeType?: string }).mimeType).toBe("application/zip");

    // 4. Worktree 会话通过 sessionId 隔离读取 worktree 内文件
    const wtCreateRes = await rpc("session.create", {
      title: "Preview WT 179",
      useWorktree: true,
      workspaceRoot: repoDir
    });
    const wtSession = wtCreateRes.result as unknown as {
      id: string;
      worktree?: { path: string };
    };
    expect(wtSession.worktree?.path).toBeTruthy();

    const uploadRes = await fetch(`${baseUrl}/upload`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "wt-preview.png",
        mimeType: "image/png",
        sessionId: wtSession.id,
        contentBase64: pngBytes.toString("base64")
      })
    });
    expect(uploadRes.status).toBe(200);
    const wtAtt = (await uploadRes.json()) as { path: string };

    const wtPreview = await rpc("workspace.previewFile", {
      sessionId: wtSession.id,
      path: wtAtt.path
    });
    expect(wtPreview.result?.kind).toBe("image");
    expect(Buffer.from(wtPreview.result?.contentBase64 ?? "", "base64").equals(pngBytes)).toBe(true);

    const mainMiss = await rpc("workspace.previewFile", { path: wtAtt.path });
    expect(mainMiss.error?.message).toContain("文件不存在");

    // 5. 路径穿越必须拒绝
    const traversalRes = await rpc("workspace.previewFile", { path: "../../secret.txt" });
    expect(traversalRes.error?.message).toMatch(/traversal denied/i);

    await rpc("session.delete", {
      sessionId: wtSession.id,
      removeWorktree: true,
      forceRemoveWorktree: true,
      deleteWorktreeBranch: true
    });
  }, 25_000);

  it("workspace.readFile(encoding=base64) 读取工作区原始字节并经 /upload 写入会话工作区支持读图与 Agent 读取 (#209)", async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-attach-209-"));
    const repoDir = path.join(baseDir, "repo");
    const dataDir = path.join(baseDir, "data");
    await fs.mkdir(repoDir, { recursive: true });
    await fs.mkdir(dataDir, { recursive: true });

    await execFileAsync("git", ["init"], { cwd: repoDir, windowsHide: true });
    await execFileAsync("git", ["config", "user.name", "Attach Test 209"], { cwd: repoDir, windowsHide: true });
    await execFileAsync("git", ["config", "user.email", "attach209@example.com"], { cwd: repoDir, windowsHide: true });
    await fs.writeFile(path.join(repoDir, "README.md"), "# Attach 209 Repo\n", "utf8");
    await execFileAsync("git", ["add", "README.md"], { cwd: repoDir, windowsHide: true });
    await execFileAsync("git", ["commit", "-m", "init"], { cwd: repoDir, windowsHide: true });
    await execFileAsync("git", ["branch", "-M", "main"], { cwd: repoDir, windowsHide: true });

    const driver = createLocalDriver({
      workspaceRoot: repoDir,
      dbPath: path.join(dataDir, "harness.db"),
      enableBrowser: false
    });
    const server = await createHarnessServer({ driver });
    const baseUrl = await server.listen(0, "127.0.0.1");

    const capturedMessages: unknown[][] = [];
    const origStream = DeterministicMockChatModel.prototype._streamResponseChunks;
    const streamSpy = vi
      .spyOn(DeterministicMockChatModel.prototype, "_streamResponseChunks")
      .mockImplementation(async function* (
        this: DeterministicMockChatModel,
        messages,
        options,
        runManager
      ) {
        capturedMessages.push(messages);
        yield* origStream.call(this, messages, options, runManager);
      });

    cleanups.push(async () => {
      streamSpy.mockRestore();
      await server.close();
      await fs.rm(baseDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    });

    const rpc = async (method: string, params: unknown) => {
      const res = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: `${method}_${Date.now()}`, method, params })
      });
      return (await res.json()) as JsonRpcResponse;
    };

    await rpc("settings.update", {
      activeModelId: "prov-209::vision",
      providers: [{ id: "prov-209", name: "Mock", type: "mock", enabled: true }],
      models: [
        {
          id: "prov-209::vision",
          providerId: "prov-209",
          provider: "mock",
          model: "mock-echo-agent",
          label: "Vision 209",
          enabled: true,
          supportsVision: true,
          supportsReasoning: false,
          supportedReasoningEfforts: [],
          reasoningEffort: "low",
          contextWindowTokens: 128_000,
          maxOutputTokens: 4096,
          temperature: 0.2,
          fallbackModels: []
        },
        {
          id: "prov-209::text-only",
          providerId: "prov-209",
          provider: "mock",
          model: "mock-echo-agent",
          label: "Text Only 209",
          enabled: true,
          supportsVision: false,
          supportsReasoning: false,
          supportedReasoningEfforts: [],
          reasoningEffort: "low",
          contextWindowTokens: 32_000,
          maxOutputTokens: 4096,
          temperature: 0.2,
          fallbackModels: []
        }
      ],
      worktreePreferences: { worktreeBranchPrefix: "feat/", defaultUseWorktree: false }
    });

    const wtRes = await rpc("session.create", {
      title: "Attach 209 WT",
      useWorktree: true
    });
    const wtSession = wtRes.result as {
      id: string;
      worktree?: { path: string };
    };
    expect(wtSession.worktree?.path).toBeTruthy();
    const wtFs = driver.fs.withRootPath!(wtSession.worktree!.path);

    const pngBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64"
    );
    const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
    const webpBytes = Buffer.from([
      0x52, 0x49, 0x46, 0x46, 0x14, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20
    ]);
    const gifBytes = Buffer.from("GIF89a\x01\x00\x01\x00\x80\x00\x00\xff\xff\xff\x00\x00\x00!\xf9\x04\x01\x00\x00\x00\x00,\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x02D\x01\x00;", "latin1");
    const docText = "# 工作区附件正文 209\n\n从文件树直接添加为附件测试。\n";

    await wtFs.write!("/docs/guide-209.md", docText);
    await wtFs.writeBinary!("/assets/shot.png", pngBytes);
    await wtFs.writeBinary!("/assets/photo.jpeg", jpegBytes);
    await wtFs.writeBinary!("/assets/banner.webp", webpBytes);
    await wtFs.writeBinary!("/assets/anim.gif", gifBytes);
    await wtFs.writeBinary!("/assets/magic-noext", pngBytes);

    // 1. 默认 utf8 读取保持兼容
    const utf8Res = await rpc("workspace.readFile", {
      sessionId: wtSession.id,
      path: "/docs/guide-209.md"
    });
    expect((utf8Res.result as { content: string; encoding?: string }).content).toBe(docText);
    expect((utf8Res.result as { encoding?: string }).encoding).toBeUndefined();

    // 2. encoding: "base64" 精确读取原始字节与 mimeType（无 [base64:] 文本包装）并经 /upload 写入 worktree
    const readAndUpload = async (filePath: string) => {
      const readRes = await rpc("workspace.readFile", {
        sessionId: wtSession.id,
        path: filePath,
        encoding: "base64"
      });
      expect(readRes.error).toBeUndefined();
      const payload = readRes.result as {
        path: string;
        content: string;
        encoding: string;
        contentBase64: string;
        mimeType: string;
        sizeBytes: number;
      };
      expect(payload.encoding).toBe("base64");
      expect(payload.content).toBe("");
      expect(Buffer.from(payload.contentBase64, "base64").toString("latin1")).not.toContain("[base64:");

      const uploadRes = await fetch(`${baseUrl}/upload`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: path.posix.basename(filePath),
          contentBase64: payload.contentBase64,
          mimeType: payload.mimeType,
          sessionId: wtSession.id
        })
      });
      expect(uploadRes.status).toBe(200);
      return {
        readPayload: payload,
        attachment: (await uploadRes.json()) as {
          id: string;
          kind: "file" | "image";
          name: string;
          path: string;
          mimeType?: string;
          sizeBytes?: number;
        }
      };
    };

    const mdUploaded = await readAndUpload("/docs/guide-209.md");
    expect(mdUploaded.readPayload.mimeType).toBe("text/markdown");
    expect(mdUploaded.attachment.kind).toBe("file");
    expect(mdUploaded.attachment.path.startsWith("/.tracking-harness/uploads/")).toBe(true);
    expect(
      (await fs.readFile(path.join(wtSession.worktree!.path, mdUploaded.attachment.path.replace(/^\/+/, "")), "utf8"))
    ).toBe(docText);
    await expect(
      fs.access(path.join(repoDir, mdUploaded.attachment.path.replace(/^\/+/, "")))
    ).rejects.toThrow();

    const imageCases = [
      ["/assets/shot.png", pngBytes, "image/png"],
      ["/assets/photo.jpeg", jpegBytes, "image/jpeg"],
      ["/assets/banner.webp", webpBytes, "image/webp"],
      ["/assets/anim.gif", gifBytes, "image/gif"],
      ["/assets/magic-noext", pngBytes, "image/png"]
    ] as const;
    const uploadedImages = [];
    for (const [imgPath, expectedBytes, expectedMime] of imageCases) {
      const uploaded = await readAndUpload(imgPath);
      expect(uploaded.readPayload.mimeType).toBe(expectedMime);
      expect(Buffer.from(uploaded.readPayload.contentBase64, "base64").equals(expectedBytes)).toBe(true);
      expect(uploaded.attachment.kind).toBe("image");
      expect(uploaded.attachment.mimeType).toBe(expectedMime);
      uploadedImages.push(uploaded.attachment);
    }

    // 3. 图片附件在非视觉模型下被拦截，在视觉模型下携带真实 image_url 且 Agent read_file 能读出文本附件内容
    const textOnlyFail = await rpc("session.send", {
      sessionId: wtSession.id,
      modelId: "prov-209::text-only",
      content: "请看图",
      attachments: [uploadedImages[0]!]
    });
    expect(textOnlyFail.error?.message).toContain("不支持读图能力");

    await rpc("session.send", {
      sessionId: wtSession.id,
      modelId: "prov-209::vision",
      content: `[read:${mdUploaded.attachment.path}] 请读取文本附件并查看工作区图片`,
      attachments: [mdUploaded.attachment, uploadedImages[0]!, uploadedImages[2]!]
    });

    type Detail209 = {
      session: { status: string };
      events: Array<{ event: { type: string; toolName?: string; result?: string } }>;
    };
    let detail209: Detail209 | undefined;
    for (let deadline = Date.now() + 15_000; Date.now() < deadline; ) {
      const detRes = await rpc("session.get", { sessionId: wtSession.id });
      const det = detRes.result as Detail209 | undefined;
      if (det?.session.status === "idle") {
        detail209 = det;
        break;
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    expect(detail209?.session.status).toBe("idle");
    const toolEv = detail209?.events.find(
      (e) => e.event.type === "tool.completed" && e.event.toolName === "read_file"
    );
    expect(toolEv?.event.result).toContain("工作区附件正文 209");

    const firstTurnMessages = capturedMessages[0] ?? [];
    const humanMsg = firstTurnMessages.find(
      (m) => typeof m === "object" && m !== null && "getType" in m && (m as { getType: () => string }).getType() === "human"
    ) as { content: unknown } | undefined;
    expect(Array.isArray(humanMsg?.content)).toBe(true);
    const parts = (humanMsg?.content ?? []) as Array<{ type?: string; image_url?: { url?: string } }>;
    const imgUrls = parts.filter((p) => p.type === "image_url").map((p) => p.image_url?.url ?? "");
    expect(imgUrls).toContain(`data:image/png;base64,${pngBytes.toString("base64")}`);
    expect(imgUrls).toContain(`data:image/webp;base64,${webpBytes.toString("base64")}`);

    // 4. 异常场景：缺失文件 / 目录 / 超限体积 / 路径穿越
    const missingRes = await rpc("workspace.readFile", {
      sessionId: wtSession.id,
      path: "/docs/missing-209.txt",
      encoding: "base64"
    });
    expect(missingRes.error?.message).toContain("文件不存在");

    const dirRes = await rpc("workspace.readFile", {
      sessionId: wtSession.id,
      path: "/docs",
      encoding: "base64"
    });
    expect(dirRes.error?.message).toContain("暂不支持将文件夹直接添加为附件");

    await wtFs.writeBinary!("/assets/too-large-209.bin", Buffer.alloc(100 * 1024 * 1024 + 1, 0x41));
    const tooLargeRes = await rpc("workspace.readFile", {
      sessionId: wtSession.id,
      path: "/assets/too-large-209.bin",
      encoding: "base64"
    });
    expect(tooLargeRes.error?.message).toContain("100 MB 上限");

    const traversalRes = await rpc("workspace.readFile", {
      sessionId: wtSession.id,
      path: "../../outside.txt",
      encoding: "base64"
    });
    expect(traversalRes.error?.message).toMatch(/traversal denied/i);

    await rpc("session.delete", {
      sessionId: wtSession.id,
      removeWorktree: true,
      forceRemoveWorktree: true,
      deleteWorktreeBranch: true
    });
  }, 30_000);

  it("#241 真实本地守护进程会话级 grep 正则/gitignore、read_file PARTIAL 护栏与 edit_file 严格匹配门禁", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-srv-241-"));
    const driver = createLocalDriver({
      workspaceRoot: tmpDir,
      dbPath: ":memory:",
      enableBrowser: false
    });
    const server = await createHarnessServer({ driver });
    const baseUrl = await server.listen(0, "127.0.0.1");

    cleanups.push(async () => {
      await server.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    });

    await fs.writeFile(path.join(tmpDir, ".gitignore"), "ignored/\n*.ignored.log\n", "utf8");
    await fs.mkdir(path.join(tmpDir, "src"), { recursive: true });
    await fs.mkdir(path.join(tmpDir, "ignored"), { recursive: true });
    await fs.writeFile(
      path.join(tmpDir, "src", "service.ts"),
      [
        'export const firstSignal = "alpha_241_match";',
        'export const secondSignal = "beta_241_match";',
        'export const thirdSignal = "gamma_other";'
      ].join("\n"),
      "utf8"
    );
    await fs.writeFile(
      path.join(tmpDir, "ignored", "secret.log"),
      [
        "ignored_hit = alpha_241_match",
        "ignored_secret = beta_241_match"
      ].join("\n"),
      "utf8"
    );

    const bigLines = Array.from({ length: 650 }, (_, idx) => {
      const n = String(idx + 1).padStart(4, "0");
      if (idx + 1 === 10) return `line-${n}: header-anchor=HEADER_BEFORE`;
      if (idx + 1 === 620) return `line-${n}: tail-anchor=TAIL_BEFORE`;
      return `line-${n}: payload=${n}`;
    });
    const bigFilePath = path.join(tmpDir, "large-notes.txt");
    await fs.writeFile(bigFilePath, bigLines.join("\n"), "utf8");

    const strictFilePath = path.join(tmpDir, "strict-edit.ts");
    const initialStrictText = [
      'export const firstTag = "DUP_TOKEN_241";',
      'export const secondTag = "DUP_TOKEN_241";',
      'export const uniqueTag = "UNIQUE_TOKEN_241_OLD";'
    ].join("\n");
    await fs.writeFile(strictFilePath, initialStrictText, "utf8");

    const rpc = async (method: string, params: Record<string, unknown>) => {
      const res = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: `${method}_${Date.now()}`, method, params })
      });
      return (await res.json()) as JsonRpcResponse;
    };

    await rpc("settings.update", {
      permissionMode: "auto",
      activeModelId: "prov-241::echo",
      providers: [{ id: "prov-241", name: "Mock 241", type: "mock", enabled: true }],
      models: [
        {
          id: "prov-241::echo",
          providerId: "prov-241",
          provider: "mock",
          model: "mock-echo-agent",
          label: "Mock 241",
          enabled: true,
          supportsVision: false,
          supportsReasoning: false,
          supportedReasoningEfforts: [],
          reasoningEffort: "off",
          contextWindowTokens: 128000,
          maxOutputTokens: 4096,
          temperature: 0.2,
          fallbackModels: []
        }
      ]
    });

    const createdRes = await rpc("session.create", {
      title: "Issue 241 Server File Tools",
      permissionMode: "auto"
    });
    const sessionId = (createdRes.result as { id: string }).id;

    type Detail241 = {
      session: { status: string };
      events: Array<{
        seq: number;
        event: {
          type: string;
          toolName?: string;
          result?: string;
          isError?: boolean;
          diff?: { filePath: string };
        };
      }>;
    };

    let turnIndex = 0;
    let prevMaxSeq = 0;
    const runTurn = async (content: string) => {
      turnIndex += 1;
      await rpc("session.send", { sessionId, content });
      for (let deadline = Date.now() + 20_000; Date.now() < deadline; ) {
        const detRes = await rpc("session.get", { sessionId });
        const det = detRes.result as Detail241;
        const completedCount = det.events.filter((e) => e.event.type === "message.completed").length;
        if (det.session.status === "idle" && completedCount >= turnIndex) {
          const turnEvents = det.events.filter((e) => e.seq > prevMaxSeq);
          prevMaxSeq = det.events[det.events.length - 1]?.seq ?? prevMaxSeq;
          return { det, turnEvents };
        }
        await new Promise((r) => setTimeout(r, 40));
      }
      throw new Error(`Timeout waiting for turn ${turnIndex}`);
    };

    const findToolEv = (turnEvents: Detail241["events"], toolName: string) =>
      turnEvents.find((e) => e.event.type === "tool.completed" && e.event.toolName === toolName)?.event;

    // 1. grep 正则命中并默认跳过 .gitignore
    const t1 = await runTurn('[call-tool:grep:{"pattern":"(alpha|beta)_241_[a-z]+","path":"/"}]');
    const g1 = findToolEv(t1.turnEvents, "grep");
    expect(g1?.isError).toBe(false);
    expect(g1?.result).toContain("/src/service.ts");
    expect(g1?.result).toContain("alpha_241_match");
    expect(g1?.result).toContain("beta_241_match");
    expect(g1?.result).not.toContain("ignored/secret.log");

    // 2. grep 显式指向被忽略文件时仍可搜到
    const t2 = await runTurn('[call-tool:grep:{"pattern":"(alpha|beta)_241_[a-z]+","path":"/ignored/secret.log"}]');
    const g2 = findToolEv(t2.turnEvents, "grep");
    expect(g2?.isError).toBe(false);
    expect(g2?.result).toContain("/ignored/secret.log");
    expect(g2?.result).toContain("ignored_hit = alpha_241_match");

    // 3. grep 非法正则返回可改写诊断，而非空结果或 No matches found
    const t3 = await runTurn('[call-tool:grep:{"pattern":"(unclosed[group","path":"/"}]');
    const g3 = findToolEv(t3.turnEvents, "grep");
    expect(g3?.isError).toBe(true);
    expect(g3?.result).toMatch(/正则|regex/i);
    expect(g3?.result).not.toContain("No matches found");

    // 4. 超限 read_file 返回 PARTIAL VIEW 及续读引导
    const t4 = await runTurn('[call-tool:read_file:{"file_path":"/large-notes.txt"}]');
    const r4 = findToolEv(t4.turnEvents, "read_file");
    expect(r4?.isError).toBe(false);
    expect(r4?.result).toContain("[PARTIAL VIEW]");
    expect(r4?.result).toContain("offset=500");

    // 5. 默认读取返回的完整行可编辑
    const t5 = await runTurn(
      '[call-tool:edit_file:{"file_path":"/large-notes.txt","old_string":"line-0010: header-anchor=HEADER_BEFORE","new_string":"line-0010: header-anchor=HEADER_MUTATED","replace_all":false}]'
    );
    const e5 = findToolEv(t5.turnEvents, "edit_file");
    expect(e5?.isError).toBe(false);
    expect(e5?.result).toContain("Successfully replaced 1");
    expect(await fs.readFile(bigFilePath, "utf8")).toContain("HEADER_MUTATED");

    // 6. 显式分页读取尾部区段
    const t6 = await runTurn('[call-tool:read_file:{"file_path":"/large-notes.txt","offset":610,"limit":30}]');
    const r6 = findToolEv(t6.turnEvents, "read_file");
    expect(r6?.isError).toBe(false);
    expect(r6?.result).toContain("line-0620: tail-anchor=TAIL_BEFORE");

    // 7. 两页之间未读的文本仍被 edit_file 拒绝
    const t7 = await runTurn(
      '[call-tool:edit_file:{"file_path":"/large-notes.txt","old_string":"line-0550: payload=0550","new_string":"UNREAD_MUTATED","replace_all":false}]'
    );
    const e7 = findToolEv(t7.turnEvents, "edit_file");
    expect(e7?.isError).toBe(true);
    expect(e7?.result).toContain("outside the line ranges");
    expect(e7?.result).toContain("offset=549 and limit=1");

    // 8. 在显式读取区段内唯一匹配编辑成功
    const t8 = await runTurn(
      '[call-tool:edit_file:{"file_path":"/large-notes.txt","old_string":"line-0620: tail-anchor=TAIL_BEFORE","new_string":"line-0620: tail-anchor=TAIL_AFTER","replace_all":false}]'
    );
    const e8 = findToolEv(t8.turnEvents, "edit_file");
    expect(e8?.isError).toBe(false);
    expect(e8?.result).toContain("Successfully replaced 1");
    const bigAfter = await fs.readFile(bigFilePath, "utf8");
    expect(bigAfter).toContain("TAIL_AFTER");
    expect(bigAfter).toContain("HEADER_MUTATED");
    expect(bigAfter).not.toContain("UNREAD_MUTATED");

    // 9. 完整读取 strict-edit.ts
    const t9 = await runTurn('[call-tool:read_file:{"file_path":"/strict-edit.ts"}]');
    const r9 = findToolEv(t9.turnEvents, "read_file");
    expect(r9?.isError).toBe(false);
    expect(r9?.result).toContain("complete");

    // 10. 0 次匹配必须失败且不改写文件
    const t10 = await runTurn(
      '[call-tool:edit_file:{"file_path":"/strict-edit.ts","old_string":"NON_EXISTENT_TOKEN_241","new_string":"X","replace_all":false}]'
    );
    const e10 = findToolEv(t10.turnEvents, "edit_file");
    expect(e10?.isError).toBe(true);
    expect(e10?.result).toContain("not found");
    expect(await fs.readFile(strictFilePath, "utf8")).toBe(initialStrictText);

    // 11. 多处匹配且 replace_all=false 必须失败并提示补充上下文或 replace_all
    const t11 = await runTurn(
      '[call-tool:edit_file:{"file_path":"/strict-edit.ts","old_string":"DUP_TOKEN_241","new_string":"REPLACED","replace_all":false}]'
    );
    const e11 = findToolEv(t11.turnEvents, "edit_file");
    expect(e11?.isError).toBe(true);
    expect(e11?.result).toContain("multiple occurrences");
    expect(e11?.result).toContain("replace_all=true");
    expect(e11?.result).toContain("context");
    expect(await fs.readFile(strictFilePath, "utf8")).toBe(initialStrictText);

    // 12. 补充唯一上下文后编辑成功
    const t12 = await runTurn(
      '[call-tool:edit_file:{"file_path":"/strict-edit.ts","old_string":"export const firstTag = \\"DUP_TOKEN_241\\";","new_string":"export const firstTag = \\"DUP_TOKEN_241_FIRST\\";","replace_all":false}]'
    );
    const e12 = findToolEv(t12.turnEvents, "edit_file");
    expect(e12?.isError).toBe(false);
    expect(e12?.result).toContain("Successfully replaced 1");
    const strictAfter = await fs.readFile(strictFilePath, "utf8");
    expect(strictAfter).toContain('export const firstTag = "DUP_TOKEN_241_FIRST";');
    expect(strictAfter).toContain('export const secondTag = "DUP_TOKEN_241";');

    expect(t12.det.events.some((e) => e.event.toolName === "execute")).toBe(false);
    const recordedDiffPaths = t12.det.events
      .filter((e) => e.event.type === "diff.recorded")
      .map((e) => e.event.diff?.filePath);
    expect(recordedDiffPaths).toEqual(["/large-notes.txt", "/large-notes.txt", "/strict-edit.ts"]);
  }, 30_000);

  it("rejects empty and >100MB payloads on POST /upload before writing to disk (#406)", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-srv-upload-406-"));
    const driver = createLocalDriver({
      workspaceRoot: tmpDir,
      dbPath: path.join(tmpDir, "harness.db"),
      enableBrowser: false
    });
    const server = await createHarnessServer({ driver });
    const baseUrl = await server.listen(0, "127.0.0.1");

    cleanups.push(async () => {
      await server.close();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });

    const createRes = await fetch(`${baseUrl}/rpc`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: "s406", method: "session.create", params: { title: "Upload 406" } })
    });
    const sess = ((await createRes.json()) as { result: { id: string } }).result;

    const postUpload = (payload: Record<string, unknown>) =>
      fetch(`${baseUrl}/upload`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      });

    const over100MbBase64 = "A".repeat(Math.ceil((100 * 1024 * 1024 + 1) / 3) * 4);

    // 1. 拒绝 0 字节与空白 base64（默认工作区与指定 sessionId 均拦截）
    for (const targetSession of [undefined, sess.id]) {
      for (const contentBase64 of ["", "   "]) {
        const emptyRes = await postUpload({
          name: "empty.txt",
          contentBase64,
          ...(targetSession ? { sessionId: targetSession } : {})
        });
        expect(emptyRes.status).toBe(400);
        const emptyJson = (await emptyRes.json()) as { code?: string; error?: string };
        expect(emptyJson.code).toBe("INVALID_UPLOAD");
        expect(emptyJson.error).toContain("附件内容不能为空");
      }

      // 2. 拒绝 >100MB（绕过前端且在 140MB 上传路由 bodyLimit 内）
      const overRes = await postUpload({
        name: "over-100mb.bin",
        mimeType: "application/octet-stream",
        contentBase64: over100MbBase64,
        ...(targetSession ? { sessionId: targetSession } : {})
      });
      expect(overRes.status).toBe(413);
      const overJson = (await overRes.json()) as { code?: string; error?: string };
      expect(overJson.code).toBe("ATTACHMENT_TOO_LARGE");
      expect(overJson.error).toContain("100 MB");
    }

    // 3. 超过 Fastify 140MB bodyLimit 亦返回规范 413 中文提示
    const bodyLimitRes = await server.app.inject({
      method: "POST",
      url: "/upload",
      headers: { "content-type": "application/json" },
      payload: JSON.stringify({
        name: "over-body-limit.bin",
        mimeType: "application/octet-stream",
        contentBase64: "B".repeat(140 * 1024 * 1024 + 1024)
      })
    });
    expect(bodyLimitRes.statusCode).toBe(413);
    const bodyLimitJson = bodyLimitRes.json() as { code?: string; error?: string };
    expect(bodyLimitJson.code).toBe("ATTACHMENT_TOO_LARGE");
    expect(bodyLimitJson.error).toContain("100 MB");

    // 4. 以上拦截均发生在写入磁盘之前
    await expect(fs.access(path.join(tmpDir, ".tracking-harness", "uploads"))).rejects.toThrow();

    // 5. 恰好 100MB 边界允许成功落盘
    const exact100Mb = Buffer.alloc(100 * 1024 * 1024, 0x44);
    const exactRes = await postUpload({
      name: "exact-100mb.bin",
      mimeType: "application/octet-stream",
      contentBase64: exact100Mb.toString("base64"),
      sessionId: sess.id
    });
    expect(exactRes.status).toBe(200);
    const exactAtt = (await exactRes.json()) as { path: string; sizeBytes?: number };
    expect(exactAtt.sizeBytes).toBe(exact100Mb.byteLength);
    const diskBuf = await fs.readFile(path.join(tmpDir, exactAtt.path.replace(/^\/+/, "")));
    expect(diskBuf.byteLength).toBe(exact100Mb.byteLength);
  }, 45_000);
});
