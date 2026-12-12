// pnpm deploy --legacy 不会给 workspace 包补上外部依赖软链，运行时 require 会落空。
// 按构建期 workspace 安装里的软链，把 /prod 的 .pnpm 商店重新链回去。
// 作者: ding.shichen
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const SKIP = new Set([".bin", "@tracking-harness", "@types"]);

function walkLinks(dir, rel = "") {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const name of fs.readdirSync(dir)) {
    if (!rel && SKIP.has(name)) continue;
    const full = path.join(dir, name);
    const child = rel ? `${rel}/${name}` : name;
    if (fs.lstatSync(full).isSymbolicLink()) out.push({ rel: child, full });
    else if (fs.lstatSync(full).isDirectory()) out.push(...walkLinks(full, child));
  }
  return out;
}

export function linkDeployedDeps(appRoot, prodRoot) {
  let linked = 0;
  const packagesDir = path.join(appRoot, "packages");
  for (const name of fs.readdirSync(packagesDir)) {
    const prodPkg = path.join(prodRoot, "node_modules", "@tracking-harness", name);
    if (!fs.existsSync(path.join(prodPkg, "package.json"))) continue;
    for (const link of walkLinks(path.join(packagesDir, name, "node_modules"))) {
      const target = fs.readlinkSync(link.full);
      const marker = ".pnpm/";
      const at = target.indexOf(marker);
      if (at < 0) continue;
      const abs = path.join(prodRoot, "node_modules", target.slice(at));
      if (!fs.existsSync(abs)) continue;
      const dest = path.join(prodPkg, "node_modules", link.rel);
      if (fs.lstatSync(dest, { throwIfNoEntry: false })) continue;
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      // 包目录本身是 .pnpm 软链时，相对路径必须从物理目录算，否则 ../../.. 指错地方
      const fromDir = fs.realpathSync(path.dirname(dest));
      fs.symlinkSync(path.relative(fromDir, fs.realpathSync(abs)), dest);
      linked++;
    }
  }
  return linked;
}

function assertResolves(prodRoot) {
  const base = path.join(prodRoot, "node_modules", "@tracking-harness");
  const checks = [
    ["driver-sandbox", "playwright/package.json"],
    ["driver-sandbox", "fast-glob"],
    ["harness-core", "@langchain/core/package.json"],
    ["protocol", "croner"],
  ];
  for (const [pkg, spec] of checks) {
    createRequire(path.join(base, pkg, "package.json")).resolve(spec);
  }
}

if (process.argv[2] === "--self-check") {
  const os = await import("node:os");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "link-deps-"));
  const app = path.join(root, "app");
  const prod = path.join(root, "prod");
  const store = path.join(app, "node_modules", ".pnpm", "playwright@1.0.0", "node_modules", "playwright");
  fs.mkdirSync(store, { recursive: true });
  fs.writeFileSync(path.join(store, "package.json"), '{"name":"playwright","main":"index.js"}');
  fs.writeFileSync(path.join(store, "index.js"), "");
  const srcNm = path.join(app, "packages", "driver-sandbox", "node_modules");
  fs.mkdirSync(srcNm, { recursive: true });
  fs.symlinkSync("../../../node_modules/.pnpm/playwright@1.0.0/node_modules/playwright", path.join(srcNm, "playwright"));
  const prodStore = path.join(prod, "node_modules", ".pnpm", "playwright@1.0.0", "node_modules", "playwright");
  fs.mkdirSync(prodStore, { recursive: true });
  fs.writeFileSync(path.join(prodStore, "package.json"), '{"name":"playwright","main":"index.js"}');
  fs.writeFileSync(path.join(prodStore, "index.js"), "");
  const physical = path.join(prod, "node_modules", ".pnpm", "ds@1", "node_modules", "@tracking-harness", "driver-sandbox");
  fs.mkdirSync(physical, { recursive: true });
  fs.writeFileSync(path.join(physical, "package.json"), '{"name":"@tracking-harness/driver-sandbox"}');
  const logicalParent = path.join(prod, "node_modules", "@tracking-harness");
  fs.mkdirSync(logicalParent, { recursive: true });
  fs.symlinkSync(path.relative(logicalParent, physical), path.join(logicalParent, "driver-sandbox"));
  const prodPkg = path.join(logicalParent, "driver-sandbox");
  const n = linkDeployedDeps(app, prod);
  if (n !== 1) throw new Error(`expected 1 link, got ${n}`);
  const resolved = createRequire(path.join(prodPkg, "package.json")).resolve("playwright/package.json");
  if (!resolved.replaceAll("\\", "/").endsWith("playwright/package.json")) throw new Error(resolved);
  fs.rmSync(root, { recursive: true, force: true });
  console.log("self-check ok");
} else if (process.argv[2] && process.argv[3]) {
  const n = linkDeployedDeps(process.argv[2], process.argv[3]);
  console.log(`linked ${n} dependency paths`);
  assertResolves(process.argv[3]);
} else {
  console.error("usage: link-deployed-deps.mjs <appRoot> <prodRoot>");
  process.exit(1);
}
