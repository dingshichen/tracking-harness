import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  collectSkillsFromDirectories,
  createLocalDriver,
  normalizeSkillText,
  parseSkillFrontmatter
} from "../index.js";
import {
  removeDirWithRetry,
  resources,
  makeTempWorkspace,
  createTrackedDriver,
  registerDriverCleanup
} from "./helpers/driver-local-helpers.js";

registerDriverCleanup();

describe("driver-local skills & memory discovery and editing", () => {
  it("#81 扫描工作区与用户目录 .agents/skills、支持多行 YAML frontmatter 及安全读取虚拟技能文件", async () => {
    const wsDir = await makeTempWorkspace();
    const homeDir = await makeTempWorkspace();
    const sharedDir = await makeTempWorkspace();

    await fs.mkdir(path.join(wsDir, ".tracking-harness", "skills", "priority-skill"), { recursive: true });
    await fs.writeFile(
      path.join(wsDir, ".tracking-harness", "skills", "priority-skill", "SKILL.md"),
      "---\nname: priority-skill\ndescription: Workspace tracking-harness wins\n---\n# TH\n",
      "utf8"
    );

    await fs.mkdir(path.join(wsDir, ".agents", "skills", "priority-skill"), { recursive: true });
    await fs.writeFile(
      path.join(wsDir, ".agents", "skills", "priority-skill", "SKILL.md"),
      "---\nname: priority-skill\ndescription: Should be shadowed by tracking-harness\n---\n# Shadowed\n",
      "utf8"
    );

    await fs.mkdir(path.join(wsDir, ".agents", "skills", "ws-agent-skill", "references"), { recursive: true });
    await fs.writeFile(
      path.join(wsDir, ".agents", "skills", "ws-agent-skill", "SKILL.md"),
      [
        "---",
        "name: ws-agent-skill",
        "description: >-",
        "  Folded workspace agent",
        "  description line.",
        "---",
        "# Workspace Agent Skill"
      ].join("\n"),
      "utf8"
    );
    await fs.writeFile(
      path.join(wsDir, ".agents", "skills", "ws-agent-skill", "references", "guide.md"),
      "Workspace guide content\n",
      "utf8"
    );

    await fs.mkdir(path.join(homeDir, ".agents", "skills", "ws-agent-skill"), { recursive: true });
    await fs.writeFile(
      path.join(homeDir, ".agents", "skills", "ws-agent-skill", "SKILL.md"),
      "---\ndescription: Shadowed home agent skill\n---\n# Home Shadowed\n",
      "utf8"
    );

    await fs.mkdir(path.join(homeDir, ".agents", "skills", "user-agent-skill"), { recursive: true });
    await fs.writeFile(
      path.join(homeDir, ".agents", "skills", "user-agent-skill", "SKILL.md"),
      "---\nname: user-agent-skill\ndescription: |\n  Literal user line 1\n  Literal user line 2\n---\n# User Skill\n",
      "utf8"
    );

    await fs.writeFile(
      path.join(sharedDir, "SKILL.md"),
      "---\nname: symlinked-agent-skill\ndescription: Linked global skill\n---\n# Linked\n",
      "utf8"
    );
    // 指向技能目录外部的符号链接目录必须被 #671 realBaseDir 校验阻断
    await fs.symlink(
      sharedDir,
      path.join(homeDir, ".agents", "skills", "symlinked-agent-skill"),
      process.platform === "win32" ? "junction" : "dir"
    );

    // 位于同一技能根目录内部的安全符号链接目录仍可被正常发现
    const internalTarget = path.join(homeDir, ".agents", "skills", ".shared", "internal-linked");
    await fs.mkdir(internalTarget, { recursive: true });
    await fs.writeFile(
      path.join(internalTarget, "SKILL.md"),
      "---\nname: internal-symlink-skill\ndescription: Linked internal skill\n---\n# Internal Linked\n",
      "utf8"
    );
    await fs.symlink(
      internalTarget,
      path.join(homeDir, ".agents", "skills", "internal-symlink-skill"),
      process.platform === "win32" ? "junction" : "dir"
    );

    await fs.writeFile(path.join(wsDir, "secret.txt"), "top-secret\n", "utf8");

    const driver = createTrackedDriver({
      workspaceRoot: wsDir,
      dbPath: ":memory:",
      homeDir,
      enableBrowser: false
    });

    try {
      const skills = await driver.env.listSkills(wsDir);
      const byId = new Map(skills.map((s) => [s.id, s]));

      expect(byId.get("priority-skill")?.description).toBe("Workspace tracking-harness wins");
      expect(byId.get("ws-agent-skill")?.description).toBe("Folded workspace agent description line.");
      expect(byId.get("ws-agent-skill")?.path).toBe("/skills/ws-agent-skill/SKILL.md");
      expect(byId.get("user-agent-skill")?.description).toContain("Literal user line 1");
      expect(byId.get("symlinked-agent-skill")).toBeUndefined();
      expect(byId.get("internal-symlink-skill")?.description).toBe("Linked internal skill");

      const readSkill = await driver.env.readSkillFile?.(wsDir, "/skills/ws-agent-skill/SKILL.md");
      expect(readSkill).toContain("# Workspace Agent Skill");

      const readRef = await driver.env.readSkillFile?.(wsDir, "/skills/ws-agent-skill/references/guide.md");
      expect(readRef).toBe("Workspace guide content\n");

      const traversal = await driver.env.readSkillFile?.(wsDir, "/skills/ws-agent-skill/../../../secret.txt");
      expect(traversal).toBeNull();
    } finally {
      await driver.close();
    }
  });

  it("#98 区分 Skills 与 Memory 作用域、支持安全在线读写 Memory 并拦截路径穿越与符号链接逃逸", async () => {
    const wsDir = await makeTempWorkspace();
    const homeDir = await makeTempWorkspace();
    const outsideDir = await makeTempWorkspace();

    await fs.mkdir(path.join(wsDir, ".agents", "skills", "proj-skill"), { recursive: true });
    await fs.writeFile(
      path.join(wsDir, ".agents", "skills", "proj-skill", "SKILL.md"),
      "---\nname: proj-skill\ndescription: Project scoped skill\n---\n# Project Skill\n",
      "utf8"
    );

    await fs.mkdir(path.join(homeDir, ".agents", "skills", "global-skill"), { recursive: true });
    await fs.writeFile(
      path.join(homeDir, ".agents", "skills", "global-skill", "SKILL.md"),
      "---\nname: global-skill\ndescription: Global scoped skill\n---\n# Global Skill\n",
      "utf8"
    );

    // 工作区同名技能覆盖全局时应标记为 project 作用域
    await fs.mkdir(path.join(homeDir, ".agents", "skills", "proj-skill"), { recursive: true });
    await fs.writeFile(
      path.join(homeDir, ".agents", "skills", "proj-skill", "SKILL.md"),
      "---\nname: proj-skill\ndescription: Shadowed global skill\n---\n# Global Shadow\n",
      "utf8"
    );

    await fs.writeFile(path.join(wsDir, "AGENTS.md"), "# Project Rules\nInitial rule\n", "utf8");
    await fs.mkdir(path.join(homeDir, ".tracking-harness"), { recursive: true });
    await fs.writeFile(
      path.join(homeDir, ".tracking-harness", "AGENTS.md"),
      "# Global Rules\nUser preference\n",
      "utf8"
    );
    await fs.writeFile(path.join(outsideDir, "secret.txt"), "DO_NOT_TOUCH", "utf8");

    const driver = createTrackedDriver({
      workspaceRoot: wsDir,
      dbPath: ":memory:",
      homeDir,
      enableBrowser: false
    });

    try {
      const skills = await driver.env.listSkills(wsDir);
      const skillMap = new Map(skills.map((s) => [s.id, s]));
      expect(skillMap.get("proj-skill")?.scope).toBe("project");
      expect(skillMap.get("proj-skill")?.description).toBe("Project scoped skill");
      expect(skillMap.get("global-skill")?.scope).toBe("global");

      const memories = await driver.env.listMemoryFiles(wsDir);
      const memMap = new Map(memories.map((m) => [m.path, m]));
      expect(memMap.get("/memories/AGENTS.md")?.scope).toBe("project");
      expect(memMap.get("/memories/AGENTS.md")?.enabled).toBe(true);
      expect(memMap.get("/memories/USER_AGENTS.md")?.scope).toBe("global");

      // 合法读取与在线编辑写入
      const initialBody = await driver.env.readMemoryFile?.(wsDir, "/memories/AGENTS.md");
      expect(initialBody).toContain("Initial rule");

      const updatedBody = "# Project Rules\nUpdated enterprise policy with detailed guidelines.\n";
      const saved = await driver.env.writeMemoryFile?.(wsDir, "/memories/AGENTS.md", updatedBody);
      expect(saved?.tokensEstimate).toBe(Math.ceil(updatedBody.length / 4));
      expect(await fs.readFile(path.join(wsDir, "AGENTS.md"), "utf8")).toBe(updatedBody);

      // 新建 .tracking-harness/MEMORY.md
      const createdMem = await driver.env.writeMemoryFile?.(
        wsDir,
        "/memories/MEMORY.md",
        "# Workspace Memory\nSaved note.\n"
      );
      expect(createdMem?.path).toBe("/memories/MEMORY.md");
      expect(createdMem?.scope).toBe("project");

      // 路径穿越与非法虚拟路径全部拦截
      expect(await driver.env.readMemoryFile?.(wsDir, "/memories/../outside/secret.txt")).toBeNull();
      expect(await driver.env.readMemoryFile?.(wsDir, "/memories/unknown.md")).toBeNull();
      expect(await driver.env.readMemoryFile?.(wsDir, "..\\secret.txt")).toBeNull();
      await expect(
        driver.env.writeMemoryFile!(wsDir, "/memories/../secret.txt", "pwned")
      ).rejects.toThrow(/denied/i);
      await expect(
        driver.env.writeMemoryFile!(wsDir, "/memories/custom.md", "unauthorized")
      ).rejects.toThrow(/denied/i);

      // 若 .tracking-harness 目录被替换为指向外部目录的符号链接/junction，必须拒绝读写
      const thDir = path.join(wsDir, ".tracking-harness");
      await fs.writeFile(path.join(outsideDir, "MEMORY.md"), "OUTSIDE_MEM_SECRET", "utf8");
      await removeDirWithRetry(thDir);
      await fs.symlink(
        outsideDir,
        thDir,
        process.platform === "win32" ? "junction" : "dir"
      );
      expect(await driver.env.readMemoryFile?.(wsDir, "/memories/MEMORY.md")).toBeNull();
      await expect(
        driver.env.writeMemoryFile!(wsDir, "/memories/MEMORY.md", "overwrite-outside")
      ).rejects.toThrow(/escapes allowed root/i);
      expect(await fs.readFile(path.join(outsideDir, "MEMORY.md"), "utf8")).toBe("OUTSIDE_MEM_SECRET");
      expect(await fs.readFile(path.join(outsideDir, "secret.txt"), "utf8")).toBe("DO_NOT_TOUCH");
    } finally {
      await driver.close();
    }
  });

  it("reads SKILL.md with UTF-8 BOM and CRLF line endings normalized to LF", async () => {
    const wsDir = await makeTempWorkspace();
    const homeDir = await makeTempWorkspace();
    const skillDir = path.join(wsDir, ".agents", "skills", "vercel-react-best-practices");
    await fs.mkdir(skillDir, { recursive: true });

    const crlfWithBom =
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
        "Line 1"
      ].join("\r\n");

    await fs.writeFile(path.join(skillDir, "SKILL.md"), crlfWithBom, "utf8");

    expect(normalizeSkillText("\uFEFFa\r\nb\rc\n")).toBe("a\nb\nc\n");
    expect(parseSkillFrontmatter(crlfWithBom)).toEqual({
      name: "vercel-react-best-practices",
      description: "React and Next.js performance optimization guidelines."
    });

    const driver = createTrackedDriver({
      workspaceRoot: wsDir,
      dbPath: ":memory:",
      homeDir,
      enableBrowser: false
    });

    try {
      const skills = await driver.env.listSkills(wsDir);
      const found = skills.find((s) => s.id === "vercel-react-best-practices");
      expect(found?.description).toBe("React and Next.js performance optimization guidelines.");

      const content = await driver.env.readSkillFile?.(
        wsDir,
        "/skills/vercel-react-best-practices/SKILL.md"
      );
      expect(content).not.toBeNull();
      expect(content?.startsWith("---\n")).toBe(true);
      expect(content).not.toContain("\uFEFF");
      expect(content).not.toContain("\r");
      expect(content).toContain('  version: "1.0.0"\n---');
    } finally {
      await driver.close();
    }
  });

  it("lists and reads skill ancillary directories/files while blocking traversal and symlink escapes (#177)", async () => {
    const wsDir = await makeTempWorkspace();
    const homeDir = await makeTempWorkspace();
    const outsideDir = await makeTempWorkspace();

    const skillDir = path.join(wsDir, ".agents", "skills", "audit-kit");
    await fs.mkdir(path.join(skillDir, "references"), { recursive: true });
    await fs.mkdir(path.join(skillDir, "templates"), { recursive: true });
    await fs.mkdir(path.join(skillDir, "scripts"), { recursive: true });

    await fs.writeFile(
      path.join(skillDir, "SKILL.md"),
      "---\nname: audit-kit\ndescription: Audit kit with ancillary files\n---\n# Audit Kit\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(skillDir, "references", "checklist.md"),
      "# Checklist\n- Verify RBAC\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(skillDir, "templates", "report.json"),
      '{"ok":true,"section":"summary"}\n',
      "utf8"
    );
    await fs.writeFile(
      path.join(skillDir, "scripts", "check.sh"),
      "#!/usr/bin/env bash\necho ok\n",
      "utf8"
    );

    // 在外部目录放一个敏感文件，并尝试在技能目录内建符号链接逃逸（若系统禁止创建则跳过符号链接子断言）
    const outsideSecret = path.join(outsideDir, "host-secret.txt");
    await fs.writeFile(outsideSecret, "TOP_SECRET_OUTSIDE\n", "utf8");
    let symlinkCreated = false;
    try {
      await fs.symlink(outsideSecret, path.join(skillDir, "references", "leak.txt"), "file");
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }

    const driver = createTrackedDriver({
      workspaceRoot: wsDir,
      dbPath: ":memory:",
      homeDir,
      enableBrowser: false
    });

    try {
      const rootEntries = await driver.env.listSkillEntries?.(wsDir, "/skills/audit-kit");
      expect(rootEntries?.map((e) => e.path)).toEqual([
        "/audit-kit/references/",
        "/audit-kit/scripts/",
        "/audit-kit/templates/",
        "/audit-kit/SKILL.md"
      ]);
      expect(rootEntries?.find((e) => e.name === "references")?.isDir).toBe(true);

      const refEntries = await driver.env.listSkillEntries?.(wsDir, "/skills/audit-kit/references");
      expect(refEntries?.map((e) => e.path)).toEqual(["/audit-kit/references/checklist.md"]);
      if (symlinkCreated) {
        expect(refEntries?.some((e) => e.name === "leak.txt")).toBe(false);
        expect(
          await driver.env.readSkillFile?.(wsDir, "/skills/audit-kit/references/leak.txt")
        ).toBeNull();
      }

      const tplBody = await driver.env.readSkillFile?.(wsDir, "/skills/audit-kit/templates/report.json");
      expect(tplBody).toBe('{"ok":true,"section":"summary"}\n');

      const scriptBody = await driver.env.readSkillFile?.(wsDir, "/skills/audit-kit/scripts/check.sh");
      expect(scriptBody).toContain("echo ok");

      // 路径穿越与不存在技能均返回 null
      expect(await driver.env.listSkillEntries?.(wsDir, "/skills/audit-kit/..")).toBeNull();
      expect(await driver.env.listSkillEntries?.(wsDir, "/skills/audit-kit/../..")).toBeNull();
      expect(await driver.env.readSkillFile?.(wsDir, "/skills/audit-kit/../../secret.txt")).toBeNull();
      expect(await driver.env.listSkillEntries?.(wsDir, "/skills/missing-skill")).toBeNull();
    } finally {
      await driver.close();
    }
  });

  it("parses SKILL.md allowed-tools across YAML formats and omits field when absent (#207)", async () => {
    const wsDir = await makeTempWorkspace();
    const skillsRoot = path.join(wsDir, ".agents", "skills");

    await fs.mkdir(path.join(skillsRoot, "yaml-list-skill"), { recursive: true });
    await fs.writeFile(
      path.join(skillsRoot, "yaml-list-skill", "SKILL.md"),
      [
        "---",
        "name: yaml-list-skill",
        "description: YAML list allowed-tools",
        "allowed-tools:",
        "  - read_file",
        "  - grep",
        "---",
        "",
        "# YAML List Skill"
      ].join("\n"),
      "utf8"
    );

    await fs.mkdir(path.join(skillsRoot, "scalar-skill"), { recursive: true });
    await fs.writeFile(
      path.join(skillsRoot, "scalar-skill", "SKILL.md"),
      [
        "---",
        "name: scalar-skill",
        "description: Comma and space separated allowed-tools",
        "allowed-tools: read_file, glob ls",
        "---",
        "",
        "# Scalar Skill"
      ].join("\n"),
      "utf8"
    );

    await fs.mkdir(path.join(skillsRoot, "open-skill"), { recursive: true });
    await fs.writeFile(
      path.join(skillsRoot, "open-skill", "SKILL.md"),
      [
        "---",
        "name: open-skill",
        "description: Unrestricted skill",
        "---",
        "",
        "# Open Skill",
        "allowed-tools: execute"
      ].join("\n"),
      "utf8"
    );

    expect(
      parseSkillFrontmatter(
        "---\nname: inline\ndescription: d\nallowed-tools: [read_file, write_file]\n---\nBody"
      )
    ).toEqual({
      name: "inline",
      description: "d",
      allowedTools: ["read_file", "write_file"]
    });

    const collected = await collectSkillsFromDirectories([
      { dir: skillsRoot, scope: "project" }
    ]);
    const byId = new Map(collected.map((item) => [item.id, item]));
    expect(byId.get("yaml-list-skill")?.allowedTools).toEqual(["read_file", "grep"]);
    expect(byId.get("scalar-skill")?.allowedTools).toEqual(["read_file", "glob", "ls"]);
    expect(byId.get("open-skill")?.allowedTools).toBeUndefined();
    expect("allowedTools" in (byId.get("open-skill") ?? {})).toBe(false);
  });

  it("supports creating, editing, importing skills safely across scopes and rejects traversal (#181)", async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "th-skill-write-181-"));
    const ws = path.join(base, "ws");
    const home = path.join(base, "home");
    const outside = path.join(base, "outside");
    await fs.mkdir(ws, { recursive: true });
    await fs.mkdir(home, { recursive: true });
    await fs.mkdir(outside, { recursive: true });

    const driver = createLocalDriver({
      workspaceRoot: ws,
      homeDir: home,
      dbPath: ":memory:",
      enableBrowser: false
    });
    let sbxLocal: ReturnType<typeof createLocalDriver> | null = null;

    try {
      // 1. 项目作用域创建 & 重名拦截
      const created = await driver.env.writeSkillFile!(ws, {
        id: "proj-writer",
        scope: "project",
        content: "---\nname: Project Writer\ndescription: 编写项目规范\n---\n\n# V1",
        mode: "create"
      });
      expect(created.id).toBe("proj-writer");
      expect(created.scope).toBe("project");
      expect(
        await fs.readFile(path.join(ws, ".tracking-harness", "skills", "proj-writer", "SKILL.md"), "utf8")
      ).toContain("# V1");

      await expect(
        driver.env.writeSkillFile!(ws, {
          id: "proj-writer",
          scope: "project",
          content: "# Dup",
          mode: "create"
        })
      ).rejects.toThrow(/已存在技能/);

      // 2. 编辑既有 .agents/skills 技能应原地更新，同时写入 global 作用域不污染项目
      const agentsSkillDir = path.join(ws, ".agents", "skills", "legacy-agent-skill");
      await fs.mkdir(agentsSkillDir, { recursive: true });
      await fs.writeFile(path.join(agentsSkillDir, "SKILL.md"), "---\ndescription: Old\n---\n# Old", "utf8");
      await driver.env.writeSkillFile!(ws, {
        id: "legacy-agent-skill",
        scope: "project",
        content: "---\ndescription: New\n---\n\n# Updated In Place",
        mode: "edit"
      });
      expect(await fs.readFile(path.join(agentsSkillDir, "SKILL.md"), "utf8")).toContain(
        "# Updated In Place"
      );

      await driver.env.writeSkillFile!(ws, {
        id: "global-helper",
        scope: "global",
        content: "---\ndescription: Global skill\n---\n\n# Global Helper",
        mode: "create"
      });
      expect(
        await fs.readFile(path.join(home, ".tracking-harness", "skills", "global-helper", "SKILL.md"), "utf8")
      ).toContain("# Global Helper");

      // 3. 目录导入（含附属文件）与非法导入拒绝
      await driver.env.writeSkillFile!(ws, {
        id: "imported-pack",
        scope: "project",
        files: [
          { relativePath: "SKILL.md", content: "---\ndescription: Imported Pack\n---\n\n# Pack V1" },
          { relativePath: "references/guide.md", content: "Extra docs" }
        ]
      });
      expect(
        await fs.readFile(
          path.join(ws, ".tracking-harness", "skills", "imported-pack", "references", "guide.md"),
          "utf8"
        )
      ).toBe("Extra docs");

      await expect(
        driver.env.writeSkillFile!(ws, {
          id: "../escape",
          scope: "project",
          content: "# Evil",
          mode: "create"
        })
      ).rejects.toThrow(/非法字符或路径穿越/);

      await expect(
        driver.env.writeSkillFile!(ws, {
          id: "empty-skill",
          scope: "project",
          content: "   \n  ",
          mode: "create"
        })
      ).rejects.toThrow(/不能为空/);

      await expect(
        driver.env.writeSkillFile!(ws, {
          id: "missing-manifest",
          scope: "project",
          files: [{ relativePath: "README.md", content: "no skill md" }]
        })
      ).rejects.toThrow(/缺少顶层 SKILL\.md/);

      await expect(
        driver.env.writeSkillFile!(ws, {
          id: "bad-rel",
          scope: "project",
          files: [
            { relativePath: "SKILL.md", content: "# ok" },
            { relativePath: "../outside.txt", content: "pwn" }
          ]
        })
      ).rejects.toThrow(/路径穿越/);

      // 4. 沙箱复用的 local-process 模式下，global 只能写入 dataDir/skills，不得越界写入 homeDir
      const sbxData = path.join(base, "sbx-data");
      sbxLocal = createLocalDriver({
        workspaceRoot: ws,
        homeDir: home,
        dataDir: sbxData,
        dbPath: path.join(sbxData, "harness.db"),
        environmentMode: "sandbox",
        enableBrowser: false
      });
      await sbxLocal.env.writeSkillFile!(ws, {
        id: "sbx-global-only",
        scope: "global",
        content: "---\ndescription: Sandbox global\n---\n\n# Sandbox Only",
        mode: "create"
      });
      expect(
        await fs.readFile(path.join(sbxData, "skills", "sbx-global-only", "SKILL.md"), "utf8")
      ).toContain("# Sandbox Only");
      await expect(
        fs.access(path.join(home, ".tracking-harness", "skills", "sbx-global-only", "SKILL.md"))
      ).rejects.toThrow();
    } finally {
      await sbxLocal?.close();
      await driver.close();
      await fs.rm(base, { recursive: true, force: true });
    }
  });

  it("#182 技能列表优先使用 frontmatter name 作为显示名，支持引号与块标量，保留目录 id 唯一性", async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "th-skill-name-182-"));
    resources.trackDir(base);
    const skillsDir = path.join(base, "skills");

    await fs.mkdir(path.join(skillsDir, "example-skill"), { recursive: true });
    await fs.writeFile(
      path.join(skillsDir, "example-skill", "SKILL.md"),
      "---\nname: 示例技能\ndescription: 中文展示名示例\n---\n# 示例\n",
      "utf8"
    );

    await fs.mkdir(path.join(skillsDir, "quoted-skill"), { recursive: true });
    await fs.writeFile(
      path.join(skillsDir, "quoted-skill", "SKILL.md"),
      "---\nname: \"引用: 技能名称\"\ndescription: 带引号标题\n---\n# Quoted\n",
      "utf8"
    );

    await fs.mkdir(path.join(skillsDir, "block-folded-skill"), { recursive: true });
    await fs.writeFile(
      path.join(skillsDir, "block-folded-skill", "SKILL.md"),
      "---\nname: >-\n  多行折叠\n  显示名\ndescription: folded\n---\n# Folded\n",
      "utf8"
    );

    await fs.mkdir(path.join(skillsDir, "block-literal-skill"), { recursive: true });
    await fs.writeFile(
      path.join(skillsDir, "block-literal-skill", "SKILL.md"),
      "---\nname: |-\n  字面块\n  显示名\ndescription: literal\n---\n# Literal\n",
      "utf8"
    );

    await fs.mkdir(path.join(skillsDir, "fallback-empty-skill"), { recursive: true });
    await fs.writeFile(
      path.join(skillsDir, "fallback-empty-skill", "SKILL.md"),
      "---\nname: \"   \"\ndescription: empty name fallback\n---\n# Fallback\n",
      "utf8"
    );

    // 同名显示名但不同目录名不得合并或覆盖 id
    await fs.mkdir(path.join(skillsDir, "duplicate-display-a"), { recursive: true });
    await fs.writeFile(
      path.join(skillsDir, "duplicate-display-a", "SKILL.md"),
      "---\nname: 相同显示名\ndescription: A\n---\n",
      "utf8"
    );
    await fs.mkdir(path.join(skillsDir, "duplicate-display-b"), { recursive: true });
    await fs.writeFile(
      path.join(skillsDir, "duplicate-display-b", "SKILL.md"),
      "---\nname: 相同显示名\ndescription: B\n---\n",
      "utf8"
    );

    const collected = await collectSkillsFromDirectories([{ dir: skillsDir, scope: "project" }]);
    const byId = new Map(collected.map((s) => [s.id, s]));

    expect(byId.get("example-skill")).toMatchObject({
      id: "example-skill",
      name: "示例技能",
      path: "/skills/example-skill/SKILL.md"
    });
    expect(byId.get("quoted-skill")?.name).toBe("引用: 技能名称");
    expect(byId.get("block-folded-skill")?.name).toBe("多行折叠 显示名");
    expect(byId.get("block-literal-skill")?.name).toBe("字面块 显示名");
    expect(byId.get("fallback-empty-skill")?.name).toBe("fallback-empty-skill");
    expect(byId.get("duplicate-display-a")?.name).toBe("相同显示名");
    expect(byId.get("duplicate-display-b")?.name).toBe("相同显示名");
    expect(collected.filter((s) => s.name === "相同显示名")).toHaveLength(2);
  });

  it("collectSkillsFromDirectories 按目录名确定性排序以保持 LLM 前缀缓存稳定", async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "th-skill-sort-"));
    resources.trackDir(base);
    const skillsDir = path.join(base, "skills");
    for (const name of ["zeta-skill", "alpha-skill", "middle-skill"]) {
      await fs.mkdir(path.join(skillsDir, name), { recursive: true });
      await fs.writeFile(
        path.join(skillsDir, name, "SKILL.md"),
        `---\nname: ${name}\ndescription: Skill ${name}\n---\n# ${name}\n`,
        "utf8"
      );
    }
    const collected = await collectSkillsFromDirectories([{ dir: skillsDir, scope: "project" }]);
    expect(collected.map((s) => s.id)).toEqual(["alpha-skill", "middle-skill", "zeta-skill"]);
  });
});
