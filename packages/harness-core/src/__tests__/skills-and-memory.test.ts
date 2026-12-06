import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { FileEntryInfo, IHarnessDriver, MemoryFileSummary, SkillSummary } from "@tracking-harness/protocol";
import {
  createHarnessCompositeBackend,
  DeterministicMockChatModel,
  HarnessEngine,
  SkillVirtualBackend
} from "../index.js";
import { enableMockProviderAndModel, createInMemoryDriver, waitForStatus } from "./helpers/harness-core-helpers.js";

describe("HarnessEngine skills virtual backend, allowedTools, editing & memory", () => {
  it("#81 SkillVirtualBackend 通过 /skills/ 路由提供只读技能读取、downloadFiles 与 HarnessEngine 装配", async () => {
    const skillContent = [
      "---",
      "name: virtual-skill",
      "description: Virtual mounted skill for deepagents",
      "---",
      "",
      "# Virtual Skill",
      "Follow these virtual skill instructions."
    ].join("\n");

    const baseDriver = createInMemoryDriver();
    const skillSummary: SkillSummary = {
      id: "virtual-skill",
      name: "virtual-skill",
      description: "Virtual mounted skill for deepagents",
      path: "/skills/virtual-skill/SKILL.md",
      scope: "project",
      enabled: true,
      tokensEstimate: Math.ceil(skillContent.length / 4)
    };
    const listSkills = async () => [skillSummary];
    const readSkillFile = async (_wsRoot: string, relPath: string) => {
      const normalized = relPath.replace(/^\/+/, "");
      if (normalized === "virtual-skill/SKILL.md" || normalized === "skills/virtual-skill/SKILL.md") {
        return skillContent;
      }
      return null;
    };
    const driver = {
      ...baseDriver,
      env: {
        ...baseDriver.env,
        listSkills,
        readSkillFile
      }
    };

    const composite = createHarnessCompositeBackend(driver.fs, driver.shell, undefined, {
      listSkills,
      readSkillFile: (relPath) => readSkillFile("/workspace", relPath)
    });

    const rootLs = await composite.ls("/skills/");
    expect(rootLs.files?.map((f) => f.path)).toContain("/skills/virtual-skill/");

    const dirLs = await composite.ls("/skills/virtual-skill");
    expect(dirLs.files?.map((f) => f.path)).toContain("/skills/virtual-skill/SKILL.md");

    const readRes = await composite.read("/skills/virtual-skill/SKILL.md");
    expect(readRes.content).toContain("# Virtual Skill");

    const dl = await composite.downloadFiles([
      "/skills/virtual-skill/SKILL.md",
      "/skills/missing/SKILL.md"
    ]);
    expect(dl[0]?.error).toBeNull();
    expect(new TextDecoder().decode(dl[0]?.content ?? new Uint8Array())).toContain(
      "Follow these virtual skill instructions."
    );
    expect(dl[1]?.error).toBe("file_not_found");

    const writeRes = await composite.write("/skills/virtual-skill/SKILL.md", "mutated");
    expect(writeRes.error).toContain("read-only");

    const globRes = await composite.glob("**/SKILL.md", "/skills");
    expect(globRes.files?.map((f) => f.path)).toContain("/skills/virtual-skill/SKILL.md");

    const grepRes = await composite.grep("Virtual Skill", "/skills");
    expect(grepRes.matches?.some((m) => m.path === "/skills/virtual-skill/SKILL.md")).toBe(true);

    const standalone = new SkillVirtualBackend({
      listSkills: async () => [skillSummary],
      readSkillFile: async () => skillContent
    });
    const rawRes = await standalone.readRaw("/virtual-skill/SKILL.md");
    expect(rawRes.data?.content).toBe(skillContent);

    const engine = new HarnessEngine({ driver });
    await enableMockProviderAndModel(engine);
    const session = await engine.createSession({ title: "Skill virtual mount run" });
    await engine.sendMessage({ sessionId: session.id, content: "Check loaded skills" });
    await waitForStatus(engine, session.id, "idle");
  });

  it("filters disabled skills & memories from context snapshot and next model turn, and reflects edited memory (#98)", async () => {
    const baseDriver = createInMemoryDriver();
    const skillDocs = new Map<string, string>([
      [
        "proj-skill",
        "---\nname: proj-skill\ndescription: Project workflow skill alpha\n---\n# Proj Skill\nUse project workflow."
      ],
      [
        "global-skill",
        "---\nname: global-skill\ndescription: Global workflow skill beta\n---\n# Global Skill\nUse global workflow."
      ]
    ]);
    const memoryDocs = new Map<string, string>([
      ["/memories/AGENTS.md", "PROJECT_MEMORY_TOKEN_V1: Follow strict TS conventions."],
      ["/memories/USER_AGENTS.md", "GLOBAL_MEMORY_TOKEN_V1: Prefer concise Chinese answers."]
    ]);

    const buildSkills = (): SkillSummary[] => [
      {
        id: "proj-skill",
        name: "proj-skill",
        description: "Project workflow skill alpha",
        path: "/skills/proj-skill/SKILL.md",
        scope: "project",
        enabled: true,
        tokensEstimate: Math.ceil((skillDocs.get("proj-skill") ?? "").length / 4)
      },
      {
        id: "global-skill",
        name: "global-skill",
        description: "Global workflow skill beta",
        path: "/skills/global-skill/SKILL.md",
        scope: "global",
        enabled: true,
        tokensEstimate: Math.ceil((skillDocs.get("global-skill") ?? "").length / 4)
      }
    ];

    const buildMemories = (): MemoryFileSummary[] => [
      {
        path: "/memories/AGENTS.md",
        title: "Project AGENTS.md",
        scope: "project",
        enabled: true,
        tokensEstimate: Math.ceil((memoryDocs.get("/memories/AGENTS.md") ?? "").length / 4)
      },
      {
        path: "/memories/USER_AGENTS.md",
        title: "Global User Memory",
        scope: "global",
        enabled: true,
        tokensEstimate: Math.ceil((memoryDocs.get("/memories/USER_AGENTS.md") ?? "").length / 4)
      }
    ];

    const driver: IHarnessDriver = {
      ...baseDriver,
      env: {
        ...baseDriver.env,
        listSkills: async () => buildSkills(),
        readSkillFile: async (_wsRoot, relPath) => {
          const normalized = relPath.replace(/^\/+/, "");
          const parts = normalized.replace(/^skills\//, "").split("/").filter(Boolean);
          if (parts[1] === "SKILL.md" && parts[0]) {
            return skillDocs.get(parts[0]) ?? null;
          }
          return null;
        },
        listMemoryFiles: async () => buildMemories(),
        readMemoryFile: async (_wsRoot, memoryPath) => memoryDocs.get(memoryPath) ?? null,
        writeMemoryFile: async (_wsRoot, memoryPath, content) => {
          memoryDocs.set(memoryPath, content);
          return {
            path: memoryPath,
            title: memoryPath.endsWith("USER_AGENTS.md") ? "Global User Memory" : "Project AGENTS.md",
            scope: memoryPath.endsWith("USER_AGENTS.md") ? "global" : "project",
            enabled: true,
            tokensEstimate: content ? Math.max(1, Math.ceil(content.length / 4)) : 0,
            updatedAt: new Date().toISOString()
          };
        }
      }
    };

    const capturedSystemPrompts: string[] = [];
    const recordSystemPrompt = (messages: Parameters<DeterministicMockChatModel["_streamResponseChunks"]>[0]) => {
      const systemContent = messages
        .filter((m) => m.getType() === "system")
        .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
        .join("\n");
      capturedSystemPrompts.push(systemContent);
    };

    class SystemPromptProbeModel extends DeterministicMockChatModel {
      override bindTools(...args: Parameters<DeterministicMockChatModel["bindTools"]>) {
        const baseBound = super.bindTools(...args);
        const clone = new SystemPromptProbeModel({ modelName: this.modelName });
        Object.assign(clone, baseBound);
        return clone;
      }

      override async _generate(
        messages: Parameters<DeterministicMockChatModel["_generate"]>[0],
        options: Parameters<DeterministicMockChatModel["_generate"]>[1],
        runManager?: Parameters<DeterministicMockChatModel["_generate"]>[2]
      ) {
        recordSystemPrompt(messages);
        return super._generate(messages, options, runManager);
      }

      override async *_streamResponseChunks(
        messages: Parameters<DeterministicMockChatModel["_streamResponseChunks"]>[0],
        options: Parameters<DeterministicMockChatModel["_streamResponseChunks"]>[1],
        runManager?: Parameters<DeterministicMockChatModel["_streamResponseChunks"]>[2]
      ) {
        recordSystemPrompt(messages);
        yield* super._streamResponseChunks(messages, options, runManager);
      }
    }

    const engine = new HarnessEngine({
      driver,
      modelFactoryOptions: {
        mockModelFactory: (cfg) => new SystemPromptProbeModel({ modelName: cfg.model })
      }
    });
    await enableMockProviderAndModel(engine);

    const session = await engine.createSession({ title: "Skills & Memory Toggle #98" });
    const initialDetail = await engine.getSessionDetail(session.id);
    const initialSkillsTokens =
      initialDetail.context?.categories.find((c) => c.key === "skills")?.tokens ?? 0;
    const initialMemoryTokens =
      initialDetail.context?.categories.find((c) => c.key === "memory_files")?.tokens ?? 0;
    expect(initialSkillsTokens).toBeGreaterThan(0);
    expect(initialMemoryTokens).toBeGreaterThan(0);
    expect(initialDetail.context?.skillsList).toHaveLength(2);
    expect(initialDetail.context?.memoryFilesList).toHaveLength(2);

    // 第 1 轮：全部技能与记忆均启用，模型系统提示词应包含全部内容
    await engine.sendMessage({ sessionId: session.id, content: "Turn 1: check all enabled" });
    await waitForStatus(engine, session.id, "idle");
    expect(capturedSystemPrompts[0]).toContain("proj-skill");
    expect(capturedSystemPrompts[0]).toContain("global-skill");
    expect(capturedSystemPrompts[0]).toContain("PROJECT_MEMORY_TOKEN_V1");
    expect(capturedSystemPrompts[0]).toContain("GLOBAL_MEMORY_TOKEN_V1");

    // 禁用 proj-skill 与 /memories/AGENTS.md，验证 list/context 即时同步下降
    const toggledSkill = await engine.toggleSkill("proj-skill", false);
    expect(toggledSkill.enabled).toBe(false);
    const toggledMem = await engine.toggleMemoryFile("/memories/AGENTS.md", false);
    expect(toggledMem.enabled).toBe(false);

    const afterDisable = await engine.getSessionDetail(session.id);
    const afterSkillsTokens =
      afterDisable.context?.categories.find((c) => c.key === "skills")?.tokens ?? 0;
    const afterMemoryTokens =
      afterDisable.context?.categories.find((c) => c.key === "memory_files")?.tokens ?? 0;
    expect(afterSkillsTokens).toBeLessThan(initialSkillsTokens);
    expect(afterMemoryTokens).toBeLessThan(initialMemoryTokens);
    expect(afterDisable.context?.skillsList.map((s) => s.id)).toEqual(["global-skill"]);
    expect(afterDisable.context?.memoryFilesList.map((m) => m.id)).toEqual([
      "/memories/USER_AGENTS.md"
    ]);

    // 验证列表接口仍返回全部条目并带 enabled 标记，且即使禁用了技能也能通过预览接口查看 SKILL.md
    const listedSkills = await engine.listSkills();
    expect(listedSkills.find((s) => s.id === "proj-skill")?.enabled).toBe(false);
    expect((await engine.readSkillFile({ id: "proj-skill" })).content).toContain("# Proj Skill");

    // 第 2 轮（同一会话）：禁用项不得再注入给模型
    await engine.sendMessage({ sessionId: session.id, content: "Turn 2: disabled omitted" });
    await waitForStatus(engine, session.id, "idle");
    expect(capturedSystemPrompts[1]).not.toContain("proj-skill");
    expect(capturedSystemPrompts[1]).toContain("global-skill");
    expect(capturedSystemPrompts[1]).not.toContain("PROJECT_MEMORY_TOKEN_V1");
    expect(capturedSystemPrompts[1]).toContain("GLOBAL_MEMORY_TOKEN_V1");

    // 在线编辑保存启用的 /memories/USER_AGENTS.md，验证 Token 更新及第 3 轮模型收到新内容
    const editedMemContent =
      "GLOBAL_MEMORY_TOKEN_V2_EDITED: Always include regression tests and static DDL notes when editing.";
    const savedMem = await engine.writeMemoryFile("/memories/USER_AGENTS.md", editedMemContent);
    expect(savedMem.tokensEstimate).toBe(Math.ceil(editedMemContent.length / 4));
    const afterEdit = await engine.getSessionDetail(session.id);
    const editedMemoryTokens =
      afterEdit.context?.categories.find((c) => c.key === "memory_files")?.tokens ?? 0;
    expect(editedMemoryTokens).toBeGreaterThan(afterMemoryTokens);

    await engine.sendMessage({ sessionId: session.id, content: "Turn 3: edited memory" });
    await waitForStatus(engine, session.id, "idle");
    expect(capturedSystemPrompts[2]).toContain("GLOBAL_MEMORY_TOKEN_V2_EDITED");
    expect(capturedSystemPrompts[2]).not.toContain("GLOBAL_MEMORY_TOKEN_V1");

    // 全部禁用后，第 4 轮模型提示词不再包含任何技能或记忆，且 context 中两类占用归零
    await engine.toggleSkill("global-skill", false);
    await engine.toggleMemoryFile("/memories/USER_AGENTS.md", false);
    const afterDisableAll = await engine.getSessionDetail(session.id);
    expect(
      afterDisableAll.context?.categories.find((c) => c.key === "skills")?.tokens
    ).toBe(0);
    expect(
      afterDisableAll.context?.categories.find((c) => c.key === "memory_files")?.tokens
    ).toBe(0);

    await engine.sendMessage({ sessionId: session.id, content: "Turn 4: all disabled" });
    await waitForStatus(engine, session.id, "idle");
    expect(capturedSystemPrompts[3]).not.toContain("global-skill");
    expect(capturedSystemPrompts[3]).not.toContain("GLOBAL_MEMORY_TOKEN_V2_EDITED");
  }, 20_000);

  it("normalizes BOM and CRLF in SkillVirtualBackend so deepagents loads quoted YAML fields cleanly", async () => {
    const reactSkillCrlfBom =
      "\uFEFF" +
      [
        "---",
        "name: vercel-react-best-practices",
        "description: React and Next.js performance optimization guidelines.",
        "license: MIT",
        "metadata:",
        "  author: vercel",
        '  version: "1.0.0"',
        "---",
        "",
        "# Vercel React Best Practices",
        "Use async waterfalls elimination."
      ].join("\r\n");

    const vueSkillCrlf = [
      "---",
      "name: vue-best-practices",
      "description: Vue 3 TypeScript and component best practices.",
      "metadata:",
      "  author: antfu",
      '  version: "18.0.0"',
      "---",
      "",
      "# Vue Best Practices",
      "Prefer Composition API."
    ].join("\r\n");

    const skillDocs = new Map<string, string>([
      ["vercel-react-best-practices", reactSkillCrlfBom],
      ["vue-best-practices", vueSkillCrlf]
    ]);
    const skillSummaries: SkillSummary[] = [
      {
        id: "vercel-react-best-practices",
        name: "vercel-react-best-practices",
        description: "React and Next.js performance optimization guidelines.",
        path: "/skills/vercel-react-best-practices/SKILL.md",
        scope: "project",
        enabled: true,
        tokensEstimate: Math.ceil(reactSkillCrlfBom.length / 4)
      },
      {
        id: "vue-best-practices",
        name: "vue-best-practices",
        description: "Vue 3 TypeScript and component best practices.",
        path: "/skills/vue-best-practices/SKILL.md",
        scope: "project",
        enabled: true,
        tokensEstimate: Math.ceil(vueSkillCrlf.length / 4)
      }
    ];

    const readSkillFile = async (_wsRoot: string, relPath: string) => {
      const normalized = relPath.replace(/^\/+/, "").replace(/^skills\//, "");
      const parts = normalized.split("/").filter(Boolean);
      if (parts[1] === "SKILL.md" && parts[0]) {
        return skillDocs.get(parts[0]) ?? null;
      }
      return null;
    };

    const standalone = new SkillVirtualBackend({
      listSkills: async () => skillSummaries,
      readSkillFile: (relPath) => readSkillFile("/workspace", relPath)
    });

    const dl = await standalone.downloadFiles([
      "/vercel-react-best-practices/SKILL.md",
      "/vue-best-practices/SKILL.md"
    ]);
    for (const item of dl) {
      expect(item.error).toBeNull();
      const decoded = new TextDecoder().decode(item.content ?? new Uint8Array());
      expect(decoded.startsWith("---\n")).toBe(true);
      expect(decoded).not.toContain("\uFEFF");
      expect(decoded).not.toContain("\r");
    }

    const readRes = await standalone.read("/vercel-react-best-practices/SKILL.md");
    expect(readRes.error).toBeUndefined();
    expect(readRes.content).not.toContain("\uFEFF");
    expect(readRes.content).not.toContain("\r");

    const rawRes = await standalone.readRaw("/vue-best-practices/SKILL.md");
    expect(rawRes.error).toBeUndefined();
    expect(rawRes.data?.content).not.toContain("\r");

    const grepRes = await standalone.grep('version: "1\\.0\\.0"', "/");
    expect(grepRes.matches).toHaveLength(1);
    expect(grepRes.matches?.[0]?.text).not.toContain("\r");

    const baseDriver = createInMemoryDriver();
    const driver: IHarnessDriver = {
      ...baseDriver,
      env: {
        ...baseDriver.env,
        listSkills: async () => skillSummaries,
        readSkillFile
      }
    };

    const capturedSystemPrompts: string[] = [];
    const recordSystemPrompt = (messages: Parameters<DeterministicMockChatModel["_streamResponseChunks"]>[0]) => {
      const systemContent = messages
        .filter((m) => m.getType() === "system")
        .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
        .join("\n");
      capturedSystemPrompts.push(systemContent);
    };

    class SkillYamlProbeModel extends DeterministicMockChatModel {
      override bindTools(...args: Parameters<DeterministicMockChatModel["bindTools"]>) {
        const baseBound = super.bindTools(...args);
        const clone = new SkillYamlProbeModel({ modelName: this.modelName });
        Object.assign(clone, baseBound);
        return clone;
      }

      override async _generate(
        messages: Parameters<DeterministicMockChatModel["_generate"]>[0],
        options: Parameters<DeterministicMockChatModel["_generate"]>[1],
        runManager?: Parameters<DeterministicMockChatModel["_generate"]>[2]
      ) {
        recordSystemPrompt(messages);
        return super._generate(messages, options, runManager);
      }

      override async *_streamResponseChunks(
        messages: Parameters<DeterministicMockChatModel["_streamResponseChunks"]>[0],
        options: Parameters<DeterministicMockChatModel["_streamResponseChunks"]>[1],
        runManager?: Parameters<DeterministicMockChatModel["_streamResponseChunks"]>[2]
      ) {
        recordSystemPrompt(messages);
        yield* super._streamResponseChunks(messages, options, runManager);
      }
    }

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      const engine = new HarnessEngine({
        driver,
        modelFactoryOptions: {
          mockModelFactory: (cfg) => new SkillYamlProbeModel({ modelName: cfg.model })
        }
      });
      await enableMockProviderAndModel(engine);

      const session = await engine.createSession({ title: "CRLF Skill YAML Verification" });
      await engine.sendMessage({ sessionId: session.id, content: "Verify CRLF skills" });
      await waitForStatus(engine, session.id, "idle");

      const allWarnErrorMessages = [
        ...warnSpy.mock.calls.map((args) => args.map(String).join(" ")),
        ...errorSpy.mock.calls.map((args) => args.map(String).join(" "))
      ];
      expect(allWarnErrorMessages.some((msg) => msg.includes("Invalid YAML in"))).toBe(false);

      expect(capturedSystemPrompts.length).toBeGreaterThan(0);
      expect(capturedSystemPrompts[0]).toContain("vercel-react-best-practices");
      expect(capturedSystemPrompts[0]).toContain("vue-best-practices");
    } finally {
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it("exposes skill ancillary files via ls/glob/grep/read/downloadFiles and blocks disabled skills and traversal (#177)", async () => {
    const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), "th-core-skill-177-"));
    const wsDir = path.join(tmpBase, "ws");
    const homeDir = path.join(tmpBase, "home");

    const enabledDir = path.join(wsDir, ".agents", "skills", "fixture-audit");
    await fs.mkdir(path.join(enabledDir, "references"), { recursive: true });
    await fs.mkdir(path.join(enabledDir, "templates"), { recursive: true });
    await fs.mkdir(path.join(enabledDir, "scripts"), { recursive: true });
    await fs.writeFile(
      path.join(enabledDir, "SKILL.md"),
      "---\nname: fixture-audit\ndescription: Fixture audit skill\n---\n# Fixture Audit\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(enabledDir, "references", "guide.md"),
      "# Reference Guide\nRULE_REF_177\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(enabledDir, "templates", "report.json"),
      '{"marker":"TEMPLATE_MARKER_177"}\n',
      "utf8"
    );
    await fs.writeFile(
      path.join(enabledDir, "scripts", "verify.sh"),
      "#!/bin/sh\necho SCRIPT_OK_177\n",
      "utf8"
    );

    const disabledDir = path.join(wsDir, ".agents", "skills", "blocked-skill");
    await fs.mkdir(path.join(disabledDir, "references"), { recursive: true });
    await fs.writeFile(
      path.join(disabledDir, "SKILL.md"),
      "---\nname: blocked-skill\ndescription: Disabled skill\n---\n# Blocked\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(disabledDir, "references", "secret.md"),
      "DISABLED_SECRET_177\n",
      "utf8"
    );

    const readFixtureEntries = async (relPath: string): Promise<FileEntryInfo[] | null> => {
      if (relPath.includes("..") || relPath.includes("\\") || relPath.includes("\0")) return null;
      const trimmed = relPath.replace(/^\/+/, "").replace(/^skills\//, "");
      const segs = trimmed.split("/").filter(Boolean);
      const skillId = segs[0];
      if (!skillId) return null;
      const target = path.resolve(wsDir, ".agents", "skills", ...segs);
      const root = path.resolve(wsDir, ".agents", "skills", skillId);
      if (path.relative(root, target).startsWith("..")) return null;
      const entries = await fs.readdir(target, { withFileTypes: true }).catch(() => null);
      if (!entries) return null;
      const mapped: FileEntryInfo[] = [];
      for (const entry of entries) {
        const isDir = entry.isDirectory();
        const st = await fs.stat(path.join(target, entry.name));
        mapped.push({
          path: `/${segs.join("/")}/${entry.name}${isDir ? "/" : ""}`,
          name: entry.name,
          isDir,
          size: isDir ? 0 : st.size,
          modifiedAt: st.mtime.toISOString()
        });
      }
      mapped.sort((a, b) => (a.isDir !== b.isDir ? (a.isDir ? -1 : 1) : a.name.localeCompare(b.name)));
      return mapped;
    };

    const readFixtureFile = async (relPath: string): Promise<string | null> => {
      if (relPath.includes("..") || relPath.includes("\\") || relPath.includes("\0")) return null;
      const trimmed = relPath.replace(/^\/+/, "").replace(/^skills\//, "");
      const segs = trimmed.split("/").filter(Boolean);
      const skillId = segs[0];
      if (!skillId || segs.length < 2) return null;
      const target = path.resolve(wsDir, ".agents", "skills", ...segs);
      const root = path.resolve(wsDir, ".agents", "skills", skillId);
      if (path.relative(root, target).startsWith("..")) return null;
      return fs.readFile(target, "utf8").catch(() => null);
    };

    const allSkills: SkillSummary[] = [
      {
        id: "fixture-audit",
        name: "fixture-audit",
        description: "Fixture audit skill",
        path: "/skills/fixture-audit/SKILL.md",
        scope: "project",
        enabled: true,
        tokensEstimate: 20
      },
      {
        id: "blocked-skill",
        name: "blocked-skill",
        description: "Disabled skill",
        path: "/skills/blocked-skill/SKILL.md",
        scope: "project",
        enabled: true,
        tokensEstimate: 10
      }
    ];
    const activeSkills = allSkills.filter((s) => s.id !== "blocked-skill");
    const activeSet = new Set(activeSkills.map((s) => s.id));

    const backend = new SkillVirtualBackend({
      listSkills: async () => activeSkills,
      listSkillEntries: async (relPath) => {
        const seg = relPath.replace(/^\/+/, "").replace(/^skills\//, "").split("/").filter(Boolean)[0];
        if (!seg || !activeSet.has(seg)) return null;
        return readFixtureEntries(relPath);
      },
      readSkillFile: async (relPath) => {
        const seg = relPath.replace(/^\/+/, "").replace(/^skills\//, "").split("/").filter(Boolean)[0];
        if (!seg || !activeSet.has(seg)) return null;
        return readFixtureFile(relPath);
      }
    });

    try {
      const rootLs = await backend.ls("/fixture-audit");
      expect(rootLs.files?.map((f) => f.path)).toEqual([
        "/fixture-audit/references/",
        "/fixture-audit/scripts/",
        "/fixture-audit/templates/",
        "/fixture-audit/SKILL.md"
      ]);

      const refLs = await backend.ls("/fixture-audit/references");
      expect(refLs.files?.map((f) => f.path)).toEqual(["/fixture-audit/references/guide.md"]);

      const globMd = await backend.glob("**/*.md", "/");
      expect(globMd.files?.map((f) => f.path).sort()).toEqual([
        "/fixture-audit/SKILL.md",
        "/fixture-audit/references/guide.md"
      ]);

      const globJson = await backend.glob("templates/*.json", "/fixture-audit");
      expect(globJson.files?.map((f) => f.path)).toEqual(["/fixture-audit/templates/report.json"]);

      const grepRes = await backend.grep("TEMPLATE_MARKER_177", "/");
      expect(grepRes.matches).toEqual([
        {
          path: "/fixture-audit/templates/report.json",
          line: 1,
          text: '{"marker":"TEMPLATE_MARKER_177"}'
        }
      ]);

      const readRef = await backend.read("/fixture-audit/references/guide.md");
      expect(readRef.content).toContain("RULE_REF_177");

      const readRawTpl = await backend.readRaw("/fixture-audit/templates/report.json");
      expect(readRawTpl.data?.content).toBe('{"marker":"TEMPLATE_MARKER_177"}\n');

      const dl = await backend.downloadFiles([
        "/fixture-audit/scripts/verify.sh",
        "/fixture-audit/../blocked-skill/references/secret.md",
        "/blocked-skill/references/secret.md"
      ]);
      expect(dl[0]?.error).toBeNull();
      expect(new TextDecoder().decode(dl[0]?.content ?? new Uint8Array())).toContain("SCRIPT_OK_177");
      expect(dl[1]?.error).toBe("invalid_path");
      expect(dl[2]?.error).toBe("file_not_found");

      // 禁用技能与路径穿越均不可列出或读取
      expect((await backend.ls("/blocked-skill")).error).toBeDefined();
      expect((await backend.glob("**/*", "/blocked-skill")).files).toEqual([]);
      expect((await backend.grep("DISABLED_SECRET_177", "/")).matches).toEqual([]);
      expect((await backend.read("/fixture-audit/../blocked-skill/SKILL.md")).error).toBeDefined();
      expect((await backend.ls("/fixture-audit/..")).error).toBeDefined();
      expect((await backend.write("/fixture-audit/references/new.md")).error).toBe(
        "Skills directory is read-only"
      );

      // 端到端通过 HarnessEngine 装配 Agent 工具并读取附属文件（同时验证禁用技能不可列出）
      const memDriver = createInMemoryDriver();
      const driverWithSkills = {
        ...memDriver,
        env: {
          ...memDriver.env,
          listSkills: async () => allSkills,
          listSkillEntries: async (_ws: string, relPath: string) => readFixtureEntries(relPath),
          readSkillFile: async (_ws: string, relPath: string) => readFixtureFile(relPath)
        }
      };
      const scriptedModel = new DeterministicMockChatModel({
        scriptedResponses: [
          {
            content: "",
            toolCalls: [
              {
                id: "tc_ls_skill_177",
                name: "ls",
                args: { path: "/skills/fixture-audit" }
              },
              {
                id: "tc_read_skill_ref_177",
                name: "read_file",
                args: { file_path: "/skills/fixture-audit/references/guide.md" }
              },
              {
                id: "tc_ls_blocked_177",
                name: "ls",
                args: { path: "/skills/blocked-skill" }
              }
            ]
          },
          {
            content: "已从技能附属目录读取指引。"
          }
        ]
      });
      const engine = new HarnessEngine({
        driver: driverWithSkills,
        modelFactoryOptions: { mockModelFactory: () => scriptedModel }
      });
      await enableMockProviderAndModel(engine);
      await engine.updateSettings({ disabledSkillIds: ["blocked-skill"] });
      const sess = await engine.createSession({ title: "Skill Ancillary Files Agent Run" });
      await engine.sendMessage({ sessionId: sess.id, content: "列出并读取 fixture-audit 的参考文档" });
      await waitForStatus(engine, sess.id, "idle");

      const detail = await engine.getSessionDetail(sess.id, 0);
      const toolResults = detail.events
        .filter((e) => e.event.type === "tool.completed")
        .map((e) => (e.event.type === "tool.completed" ? e.event.result : ""));
      expect(toolResults.some((r) => r.includes("/skills/fixture-audit/references/"))).toBe(true);
      expect(toolResults.some((r) => r.includes("RULE_REF_177"))).toBe(true);
      expect(toolResults.some((r) => r.includes("Skill directory not found"))).toBe(true);
    } finally {
      await fs.rm(tmpBase, { recursive: true, force: true });
    }
  }, 20_000);

  it("exposes skill allowedTools and restricts tools only on explicit skill turns while honoring org deniedTools (#207)", async () => {
    const driver = createInMemoryDriver();
    const skillFiles = new Map<string, string>([
      [
        "/skills/strict-writer/SKILL.md",
        [
          "---",
          "name: strict-writer",
          "description: Only read_file and write_file are permitted",
          "allowed-tools:",
          "  - read_file",
          "  - write_file",
          "---",
          "",
          "# Strict Writer",
          "Use read_file or write_file only."
        ].join("\n")
      ],
      [
        "/skills/open-helper/SKILL.md",
        [
          "---",
          "name: open-helper",
          "description: No allowed-tools restriction",
          "---",
          "",
          "# Open Helper",
          "Unrestricted tools."
        ].join("\n")
      ],
      [
        "/skills/disabled-only/SKILL.md",
        [
          "---",
          "name: disabled-only",
          "description: Disabled skill",
          "allowed-tools: [ls]",
          "---",
          "",
          "# Disabled"
        ].join("\n")
      ]
    ]);
    const skillSummaries: SkillSummary[] = [
      {
        id: "strict-writer",
        name: "strict-writer",
        description: "Only read_file and write_file are permitted",
        path: "/skills/strict-writer/SKILL.md",
        scope: "project",
        enabled: true,
        tokensEstimate: 48,
        allowedTools: ["read_file", "write_file"]
      },
      {
        id: "open-helper",
        name: "open-helper",
        description: "No allowed-tools restriction",
        path: "/skills/open-helper/SKILL.md",
        scope: "project",
        enabled: true,
        tokensEstimate: 30
      },
      {
        id: "disabled-only",
        name: "disabled-only",
        description: "Disabled skill",
        path: "/skills/disabled-only/SKILL.md",
        scope: "project",
        enabled: true,
        tokensEstimate: 20,
        allowedTools: ["ls"]
      }
    ];
    driver.env.listSkills = async () => skillSummaries;
    driver.env.readSkillFile = async (_ws, relPath) => skillFiles.get(relPath) ?? null;

    const capturedBoundTools: string[][] = [];
    const origBind = DeterministicMockChatModel.prototype.bindTools;
    const bindSpy = vi.spyOn(DeterministicMockChatModel.prototype, "bindTools");
    bindSpy.mockImplementation(function (this: DeterministicMockChatModel, tools, kwargs) {
      capturedBoundTools.push(
        tools
          .map((t) =>
            typeof t === "object" && t !== null && "name" in t && typeof t.name === "string"
              ? t.name
              : ""
          )
          .filter(Boolean)
      );
      return origBind.call(this, tools, kwargs);
    });

    const engine = new HarnessEngine({ driver, allowLocalCustomProviders: false });
    engine.setManagedContext({
      managed: true,
      allowLocalCustomProviders: false,
      llmGatewayBaseUrl: "http://127.0.0.1:17721/llm",
      llmToken: "tok-207",
      models: [
        {
          id: "mdl-org-mock",
          providerId: "prov-org-mock",
          providerName: "Org Mock",
          providerType: "mock",
          scope: "org",
          modelKey: "mock-echo-agent",
          label: "Org Mock Agent",
          enabled: true,
          supportsReasoning: false,
          supportedReasoningEfforts: [],
          reasoningEffort: "off",
          contextWindowTokens: 128_000,
          maxOutputTokens: 16_384,
          temperature: 0.2,
          fallbackModelIds: []
        }
      ],
      defaultModelId: "mdl-org-mock",
      policy: {
        defaultPermissionMode: "auto",
        allowedPermissionModes: ["manual", "accept_edits", "auto"],
        deniedTools: ["delete"],
        systemInstructionsPrefix: ""
      }
    });
    await engine.updateSettings({ disabledSkillIds: ["disabled-only"] });

    try {
      // 1. skills.list 与 skills.read 正确暴露/省略 allowedTools
      const listed = await engine.listSkills();
      expect(listed.find((s) => s.id === "strict-writer")?.allowedTools).toEqual([
        "read_file",
        "write_file"
      ]);
      expect(listed.find((s) => s.id === "open-helper")?.allowedTools).toBeUndefined();

      const readStrict = await engine.readSkillFile({ id: "strict-writer" });
      expect(readStrict.allowedTools).toEqual(["read_file", "write_file"]);
      const readOpen = await engine.readSkillFile({ id: "open-helper" });
      expect(readOpen.allowedTools).toBeUndefined();

      // 显式传入不存在或停用技能应拒绝
      await expect(
        engine.sendMessage({
          sessionId: (await engine.createSession({ permissionMode: "auto" })).id,
          content: "hello",
          skillId: "missing-skill"
        })
      ).rejects.toThrow(/未找到技能/);

      const sessDisabled = await engine.createSession({ permissionMode: "auto" });
      await expect(
        engine.sendMessage({
          sessionId: sessDisabled.id,
          content: "hello",
          skillId: "disabled-only"
        })
      ).rejects.toThrow(/未启用/);

      // 2. 显式选用带 allowed-tools 的技能：模型仅绑定允许工具，强行调用列表外工具（execute）被中文提示拒绝
      const origStream = DeterministicMockChatModel.prototype._streamResponseChunks;
      const streamSpy = vi
        .spyOn(DeterministicMockChatModel.prototype, "_streamResponseChunks")
        .mockImplementation(async function* (
          this: DeterministicMockChatModel,
          messages,
          options,
          runManager
        ) {
          const last = messages[messages.length - 1];
          const text = typeof last?.content === "string" ? last.content : "";
          if (last?.getType?.() === "human" && text.includes("FORCE_OUT_OF_SCOPE_EXEC")) {
            const forced = new DeterministicMockChatModel({
              scriptedResponses: [
                {
                  content: "",
                  toolCalls: [
                    {
                      id: "tc_skill_blocked_exec",
                      name: "execute",
                      args: { command: "echo forbidden" }
                    }
                  ]
                }
              ]
            });
            yield* origStream.call(forced, messages, options, runManager);
            return;
          }
          yield* origStream.call(this, messages, options, runManager);
        });

      try {
        capturedBoundTools.length = 0;
        const sess = await engine.createSession({ permissionMode: "auto" });
        await engine.sendMessage({
          sessionId: sess.id,
          content: "/strict-writer FORCE_OUT_OF_SCOPE_EXEC"
        });
        await waitForStatus(engine, sess.id, "idle");

        expect(capturedBoundTools.length).toBeGreaterThan(0);
        expect(new Set(capturedBoundTools[0])).toEqual(new Set(["read_file", "write_file"]));

        const detail1 = await engine.getSessionDetail(sess.id);
        const blockedExec = detail1.events.find(
          (e) => e.event.type === "tool.completed" && e.event.toolCallId === "tc_skill_blocked_exec"
        );
        expect(blockedExec?.event.type === "tool.completed" && blockedExec.event.isError).toBe(true);
        expect(blockedExec?.event.type === "tool.completed" ? blockedExec.event.result : "").toContain(
          "不在技能「strict-writer」的允许工具列表内"
        );

        // 3. 下一轮不选技能发送：恢复完整工具集并允许正常调用其他工具
        capturedBoundTools.length = 0;
        await engine.sendMessage({
          sessionId: sess.id,
          content: "[write:/normal-after-skill.txt] unrestricted"
        });
        await waitForStatus(engine, sess.id, "idle");
        expect(capturedBoundTools[0]?.length).toBeGreaterThan(2);
        expect(capturedBoundTools[0]).toContain("execute");
        expect(capturedBoundTools[0]).not.toContain("delete"); // 组织黑名单仍生效
        expect(driver.files.get("/normal-after-skill.txt")).toContain("[write:/normal-after-skill.txt]");

        // 4. 选用未声明 allowed-tools 的技能：不缩减工具集
        capturedBoundTools.length = 0;
        await engine.sendMessage({
          sessionId: sess.id,
          content: "/open-helper [write:/open-skill-write.txt] ok"
        });
        await waitForStatus(engine, sess.id, "idle");
        expect(capturedBoundTools[0]?.length).toBeGreaterThan(2);
        expect(capturedBoundTools[0]).toContain("execute");
        expect(driver.files.get("/open-skill-write.txt")).toContain("open-skill-write.txt");

        // 5. ask 模式下列表内工具（write_file）仍按权限模式触发审批，批准恢复后本轮约束不丢失且成功写入
        const askSess = await engine.createSession({ permissionMode: "manual" });
        await engine.sendMessage({
          sessionId: askSess.id,
          content: "[write:/skill-ask-allowed.txt] need approval",
          skillId: "strict-writer"
        });
        await waitForStatus(engine, askSess.id, "awaiting_approval");
        const askDetail = await engine.getSessionDetail(askSess.id);
        const approvalEv = askDetail.events.find((e) => e.event.type === "approval.requested");
        expect(approvalEv?.event.type === "approval.requested" && approvalEv.event.toolName).toBe(
          "write_file"
        );
        capturedBoundTools.length = 0;
        if (approvalEv?.event.type === "approval.requested") {
          await engine.resumeApproval({
            sessionId: askSess.id,
            interruptId: approvalEv.event.interruptId,
            decision: "approve"
          });
        }
        await waitForStatus(engine, askSess.id, "idle");
        expect(new Set(capturedBoundTools[0])).toEqual(new Set(["read_file", "write_file"]));
        expect(driver.files.get("/skill-ask-allowed.txt")).toContain("need approval");
      } finally {
        streamSpy.mockRestore();
      }

      // 6. 组织黑名单中的工具即使写在技能 allowed-tools 里也不得放行
      engine.setManagedContext({
        managed: true,
        allowLocalCustomProviders: true,
        llmGatewayBaseUrl: "http://127.0.0.1:17721/llm",
        llmToken: "tok-207",
        models: [
          {
            id: "mdl-org-mock",
            providerId: "prov-org-mock",
            providerName: "Org Mock",
            providerType: "mock",
            scope: "org",
            modelKey: "mock-echo-agent",
            label: "Org Mock Agent",
            enabled: true,
            supportsReasoning: false,
            supportedReasoningEfforts: [],
            reasoningEffort: "off",
            contextWindowTokens: 128_000,
            maxOutputTokens: 16_384,
            temperature: 0.2,
            fallbackModelIds: []
          }
        ],
        defaultModelId: "mdl-org-mock",
        policy: {
          defaultPermissionMode: "auto",
          allowedPermissionModes: ["manual", "accept_edits", "auto"],
          deniedTools: ["write_file", "delete"],
          systemInstructionsPrefix: ""
        }
      });
      capturedBoundTools.length = 0;
      const orgBlockSess = await engine.createSession({ permissionMode: "auto" });
      await engine.sendMessage({
        sessionId: orgBlockSess.id,
        content: "try write while org denied",
        skillId: "strict-writer"
      });
      await waitForStatus(engine, orgBlockSess.id, "idle");
      expect(new Set(capturedBoundTools[0])).toEqual(new Set(["read_file"]));
    } finally {
      bindSpy.mockRestore();
    }
  }, 25_000);

  it("writes and imports skills into active context and applies updates on the next agent turn (#181)", async () => {
    const baseDriver = createInMemoryDriver();
    const skillFiles = new Map<string, string>();
    const skillSummaries = new Map<string, SkillSummary>();

    const driver = {
      ...baseDriver,
      env: {
        ...baseDriver.env,
        listSkills: async () => Array.from(skillSummaries.values()),
        readSkillFile: async (_wsRoot: string, relPath: string) => {
          const normalized = relPath.replace(/^\/+/, "");
          const key = normalized.startsWith("skills/") ? normalized.slice("skills/".length) : normalized;
          return skillFiles.get(key) ?? null;
        },
        writeSkillFile: async (
          _wsRoot: string,
          input: {
            id: string;
            scope?: "project" | "global";
            content?: string;
            mode?: "create" | "edit";
            files?: Array<{ relativePath: string; content: string }>;
          }
        ): Promise<SkillSummary> => {
          if (Array.isArray(input.files)) {
            const manifest = input.files.find((f) => f.relativePath === "SKILL.md");
            if (!manifest) throw new Error("导入的技能目录缺少顶层 SKILL.md 文件。");
            for (const f of input.files) {
              skillFiles.set(`${input.id}/${f.relativePath}`, f.content);
            }
            const summary: SkillSummary = {
              id: input.id,
              name: input.id,
              description: "Imported core skill",
              path: `/skills/${input.id}/SKILL.md`,
              scope: input.scope ?? "project",
              enabled: true,
              tokensEstimate: Math.ceil(manifest.content.length / 4)
            };
            skillSummaries.set(input.id, summary);
            return summary;
          }
          const content = input.content ?? "";
          skillFiles.set(`${input.id}/SKILL.md`, content);
          const summary: SkillSummary = {
            id: input.id,
            name: input.id,
            description: "Updated core skill",
            path: `/skills/${input.id}/SKILL.md`,
            scope: input.scope ?? "project",
            enabled: true,
            tokensEstimate: Math.ceil(content.length / 4)
          };
          skillSummaries.set(input.id, summary);
          return summary;
        }
      }
    };

    const engine = new HarnessEngine({ driver });
    await enableMockProviderAndModel(engine);
    const session = await engine.createSession({ permissionMode: "auto" });

    // 第 1 回合建立 activeAgents 缓存
    await engine.sendMessage({ sessionId: session.id, content: "Initial warmup turn" });
    await waitForStatus(engine, session.id, "idle");

    // 1. 新建并编辑技能，校验 activeAgents 被清理且上下文快照同步刷新
    const v1 = "---\nname: turn-skill\ndescription: V1\n---\n# Guide V1\nFirst edition.";
    await engine.writeSkill({ id: "turn-skill", scope: "project", content: v1, mode: "create" });
    const v2 = "---\nname: turn-skill\ndescription: V2\n---\n# Guide V2\n" + "Updated instructions. ".repeat(8);
    await engine.writeSkill({ id: "turn-skill", scope: "project", content: v2, mode: "edit" });

    const snapAfterEdit = (await engine.getSessionDetail(session.id)).context;
    expect(snapAfterEdit?.skillsList?.some((s) => s.id === "turn-skill")).toBe(true);

    // 2. 第 2 回合重新装配 Agent 并通过虚拟只读后端读取最新 SKILL.md，同时保持写入只读拦截
    const origStream = DeterministicMockChatModel.prototype._streamResponseChunks;
    const spyStream = vi
      .spyOn(DeterministicMockChatModel.prototype, "_streamResponseChunks")
      .mockImplementation(async function* (
        this: DeterministicMockChatModel,
        messages,
        options,
        runManager
      ) {
        const last = messages[messages.length - 1];
        const text = typeof last?.content === "string" ? last.content : "";
        if (last?.getType?.() === "human" && text.includes("Inspect updated skill on next turn")) {
          const forced = new DeterministicMockChatModel({
            scriptedResponses: [
              {
                content: "",
                toolCalls: [
                  {
                    id: "tc_read_updated_skill",
                    name: "read_file",
                    args: { file_path: "/skills/turn-skill/SKILL.md" }
                  }
                ]
              }
            ]
          });
          yield* origStream.call(forced, messages, options, runManager);
          return;
        }
        yield* origStream.call(this, messages, options, runManager);
      });

    try {
      await engine.sendMessage({ sessionId: session.id, content: "Inspect updated skill on next turn" });
      await waitForStatus(engine, session.id, "idle");
      const detail = await engine.getSessionDetail(session.id);
      const toolText = JSON.stringify(detail.events);
      expect(toolText).toContain("Updated instructions.");
    } finally {
      spyStream.mockRestore();
    }

    // 3. 仍受 disabledSkillIds 约束且虚拟后端保持只读
    await engine.toggleSkill("turn-skill", false);
    const imported = await engine.importSkill({
      id: "imported-bundle",
      scope: "global",
      files: [{ relativePath: "SKILL.md", content: "---\ndescription: Imported\n---\n# Bundle" }]
    });
    expect(imported.scope).toBe("global");
    expect((await engine.listSkills()).find((s) => s.id === "turn-skill")?.enabled).toBe(false);

    const composite = createHarnessCompositeBackend(driver.fs, driver.shell, undefined, {
      listSkills: () => engine.listSkills(),
      readSkillFile: (relPath) => driver.env.readSkillFile!(driver.fs.getRootPath(), relPath)
    });
    const roWrite = await composite.write("/skills/turn-skill/SKILL.md", "tamper");
    expect(roWrite.error).toContain("read-only");
  });

  it("#182 listSkills、toggleSkill 与 ContextSnapshot.skillsList 统一使用 frontmatter name 并保留目录 id", async () => {
    const baseDriver = createInMemoryDriver();
    const skillSummaries: SkillSummary[] = [
      {
        id: "example-skill",
        name: "示例技能",
        description: "中文展示名技能",
        path: "/skills/example-skill/SKILL.md",
        scope: "project",
        enabled: true,
        tokensEstimate: 42
      }
    ];
    const driver: IHarnessDriver = {
      ...baseDriver,
      env: {
        ...baseDriver.env,
        listSkills: async () => skillSummaries
      }
    };
    const engine = new HarnessEngine({ driver });
    await enableMockProviderAndModel(engine);

    const listed = await engine.listSkills();
    expect(listed[0]).toMatchObject({ id: "example-skill", name: "示例技能" });

    const baseline = await engine.getBaselineContextPreview();
    expect(baseline.skillsList).toEqual([
      {
        id: "example-skill",
        name: "示例技能",
        source: "/skills/example-skill/SKILL.md",
        tokens: 42
      }
    ]);

    const toggled = await engine.toggleSkill("example-skill", false);
    expect(toggled).toMatchObject({ id: "example-skill", name: "示例技能", enabled: false });

    const afterDisable = await engine.getBaselineContextPreview();
    expect(afterDisable.skillsList).toEqual([]);
  });
});
