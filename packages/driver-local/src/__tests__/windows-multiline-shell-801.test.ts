import { describe, expect, it } from "vitest";
import { LocalFileSystemDriver, LocalShellDriver } from "../index.js";
import { makeTempWorkspace, registerDriverCleanup } from "./helpers/driver-local-helpers.js";

registerDriverCleanup();

const describeWin = process.platform === "win32" ? describe : describe.skip;

describeWin("#801 Windows LocalShellDriver 多行命令完整执行与边界保护", () => {
  it("executes LF, CRLF, multi-statement, and single-line commands cleanly in the same workspace", async () => {
    const root = await makeTempWorkspace();
    const shell = new LocalShellDriver(root);
    const fsDriver = new LocalFileSystemDriver(root);

    // 1. LF 换行（Issue #801 最小复现）
    const lfRes = await shell.execute(
      `python -c "import os\nopen('probe_lf.txt','w').write('OK_LF')"`
    );
    expect(lfRes.exitCode).toBe(0);
    expect(await fsDriver.read("/probe_lf.txt")).toBe("OK_LF");

    // 2. CRLF 换行
    const crlfRes = await shell.execute(
      `python -c "import os\r\nopen('probe_crlf.txt','w').write('OK_CRLF')"`
    );
    expect(crlfRes.exitCode).toBe(0);
    expect(await fsDriver.read("/probe_crlf.txt")).toBe("OK_CRLF");

    // 3. 换行前后两次独立写入均须生效
    const twoLinesRes = await shell.execute(
      `python -c "open('before.txt','w').write('BEFORE')"\npython -c "open('after.txt','w').write('AFTER')"`
    );
    expect(twoLinesRes.exitCode).toBe(0);
    expect(await fsDriver.read("/before.txt")).toBe("BEFORE");
    expect(await fsDriver.read("/after.txt")).toBe("AFTER");

    // 4. 单行对照
    const singleRes = await shell.execute(
      `python -c "import os; open('probe_single.txt','w').write('OK_SINGLE')"`
    );
    expect(singleRes.exitCode).toBe(0);
    expect(await fsDriver.read("/probe_single.txt")).toBe("OK_SINGLE");
  });

  it("propagates non-zero exit codes accurately for multi-line commands", async () => {
    const root = await makeTempWorkspace();
    const shell = new LocalShellDriver(root);

    const failRes = await shell.execute(`python -c "import sys\nsys.exit(7)"`);
    expect(failRes.exitCode).toBe(7);
  });

  it("returns an explicit error before spawning when no Windows multi-line shell is available", async () => {
    const root = await makeTempWorkspace();
    const shell = new LocalShellDriver(root);
    const fsDriver = new LocalFileSystemDriver(root);

    const res = await shell.execute(
      `python -c "open('should_not_exist.txt','w').write('NO')"\npython -c "open('line2.txt','w').write('NO2')"`,
      {
        env: {
          HARNESS_WINDOWS_MULTILINE_SHELL: "none"
        }
      }
    );

    expect(res.exitCode).toBe(1);
    expect(res.output).toMatch(/multi-line/i);
    expect(await fsDriver.exists("/should_not_exist.txt")).toBe(false);
    expect(await fsDriver.exists("/line2.txt")).toBe(false);
  });
});
