import { describe, expect, it } from "vitest";
import { createEnhancedFilesystemMiddleware, createHarnessCompositeBackend } from "../index.js";
import { createInMemoryDriver } from "./helpers/harness-core-helpers.js";

function setup() {
  const driver = createInMemoryDriver();
  const tools = createEnhancedFilesystemMiddleware({
    backend: createHarnessCompositeBackend(driver.fs, driver.shell)
  }).tools ?? [];
  let callId = 0;
  const invoke = async (name: string, args: Record<string, unknown>) => {
    const result = await tools.find((tool) => tool.name === name)!.invoke(args, {
      toolCall: { id: `file-${++callId}` }, state: {}, config: {}, context: {}, store: null, writer: null
    });
    return typeof result === "string" ? result : JSON.stringify(result);
  };
  const file_path = "/tickets.ts";
  const read = (options = {}) => invoke("read_file", { file_path, ...options });
  const edit = (old_string: string, new_string: string, replace_all = false) =>
    invoke("edit_file", { file_path, old_string, new_string, replace_all });
  const write = (content: string) => invoke("write_file", { file_path, content });
  const lines = Array.from({ length: 598 }, (_, i) => `row:${i + 1};`);
  driver.files.set(file_path, lines.join("\n"));
  return { files: driver.files, file_path, lines, read, edit, write };
}

describe("文件工具按实际读取范围和文件版本写入", () => {
  it("默认首屏可编辑，重叠分页合并后才允许覆盖；allow_large 不再卡在 500 行", async () => {
    const { read, edit, write, files, file_path } = setup();
    expect(await read()).toContain("lines 1-500");
    expect(await write("不能覆盖")).toContain("Read all of");
    expect(await edit("row:34;", "首屏已改")).toContain("Successfully replaced 1");
    expect(await edit("row:550;", "不能修改")).toContain("offset=549 and limit=1");
    expect(await read({ offset: 490 })).toContain("lines 491-598");
    expect(await edit("row:500;\nrow:501;", "跨页已改")).toContain("Successfully replaced 1");
    expect(await write("分页读完后覆盖")).toContain("Successfully wrote");
    expect(files.get(file_path)).toBe("分页读完后覆盖");

    const large = setup();
    expect(await large.read({ allow_large: true })).toContain("lines 1-598");
    expect(await large.write("整读后覆盖")).toContain("Successfully wrote");
  });

  it("replace_all 不能改到未读命中，局部插行后已读页随其移动", async () => {
    const { files, file_path, lines, read, edit } = setup();
    lines[6] = lines[519] = "duplicate";
    const original = lines.join("\n");
    files.set(file_path, original);
    await read({ limit: 10 });
    await read({ offset: 100, limit: 1 });
    expect(await edit("duplicate", "changed", true)).toContain("offset=519 and limit=1");
    expect(files.get(file_path)).toBe(original);
    expect(await edit("row:2;", "inserted\nrow:2;")).toContain("Successfully replaced 1");
    expect(await edit("row:101;", "移位后已改")).toContain("Successfully replaced 1");
    expect(await edit("row:100;", "未读")).toContain("outside the line ranges");
    await read({ offset: 520, limit: 1 });
    expect(await edit("duplicate", "changed", true)).toContain("Successfully replaced 2");
  });

  it("同批整文件覆盖不会吞掉排在前面的 Edit", async () => {
    const { read, edit, write, files, file_path } = setup();
    await read({ allow_large: true });
    const [editResult, writeResult] = await Promise.all([
      edit("row:34;", "edit kept"),
      write("stale overwrite")
    ]);
    expect(editResult).toContain("Successfully replaced 1");
    expect(writeResult).toContain("changed on disk");
    expect(files.get(file_path)).toContain("edit kept");
  });

  it("外部改动后拒绝旧快照，不能混合两个版本的分页或授权截断单行", async () => {
    const { files, file_path, lines, read, edit, write } = setup();
    await read({ allow_large: true });
    files.set(file_path, [...lines.slice(0, -1), "external"].join("\n"));
    expect(await edit("row:34;", "stale edit")).toContain("changed on disk");
    expect(await write("stale overwrite")).toContain("changed on disk");
    await read({ offset: 490 });
    expect(await edit("row:34;", "unread in current version")).toContain("offset=33 and limit=1");

    files.set(file_path, `visible${"a".repeat(110_000)}\nsecond`);
    expect(await read()).toContain("truncated by size/token budget");
    expect(await edit("visible", "not a complete line")).toContain("offset=0 and limit=1");
    expect(await write("cannot overwrite a partial view")).toContain("Read all of");
    expect(await read({ allow_large: true })).toContain("complete");
    expect(await edit("visible", "now readable")).toContain("Successfully replaced 1");
  });
});