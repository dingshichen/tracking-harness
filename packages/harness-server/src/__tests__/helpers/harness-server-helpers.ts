import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterEach } from "vitest";

export const execFileAsync = promisify(execFile);

export const cleanups: Array<() => Promise<void>> = [];

export function registerServerCleanup(): void {
  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });
}
