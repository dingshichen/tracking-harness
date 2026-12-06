#!/usr/bin/env node
/**
 * 同步递增并校验 Tracking Harness 桌面端语义化版本号（SemVer X.Y.Z）：
 * - apps/desktop/package.json
 * - apps/desktop/src-tauri/tauri.conf.json
 * - apps/desktop/src-tauri/Cargo.toml
 * - apps/desktop/src-tauri/Cargo.lock（如存在）
 *
 * 用法：
 *   node scripts/bump-desktop-version.mjs --current
 *   node scripts/bump-desktop-version.mjs --bump patch|minor|major
 *   node scripts/bump-desktop-version.mjs --version 0.2.0
 *
 * @author ding.shichen
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const MAX_WINDOWS_VERSION_PART = 65535;

/**
 * 解析三段式语义化版本号，并校验符合 Windows 安装包每段 <= 65535 的约束。
 * @author ding.shichen
 */
export function parseSemver(raw) {
  const value = String(raw ?? "").trim();
  const match = SEMVER_RE.exec(value);
  if (!match) {
    throw new Error(`无效的版本号「${value}」，仅支持三段式语义化版本（如 0.1.1）。`);
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (
    major > MAX_WINDOWS_VERSION_PART ||
    minor > MAX_WINDOWS_VERSION_PART ||
    patch > MAX_WINDOWS_VERSION_PART
  ) {
    throw new Error(
      `版本号「${value}」的单个数字段不能超过 ${MAX_WINDOWS_VERSION_PART}（Windows 安装包限制）。`
    );
  }
  return { major, minor, patch };
}

export function formatSemver(parts) {
  return `${parts.major}.${parts.minor}.${parts.patch}`;
}

export function compareSemver(a, b) {
  const pa = typeof a === "string" ? parseSemver(a) : a;
  const pb = typeof b === "string" ? parseSemver(b) : b;
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  return 0;
}

export function computeNextVersion(currentVersion, bump = "patch") {
  const cur = parseSemver(currentVersion);
  switch (bump) {
    case "patch":
      return formatSemver({ major: cur.major, minor: cur.minor, patch: cur.patch + 1 });
    case "minor":
      return formatSemver({ major: cur.major, minor: cur.minor + 1, patch: 0 });
    case "major":
      return formatSemver({ major: cur.major + 1, minor: 0, patch: 0 });
    default:
      throw new Error(`不支持的递增级别「${bump}」，可选值：patch、minor、major。`);
  }
}

function getDesktopVersionPaths(repoRoot) {
  return {
    packageJson: path.join(repoRoot, "apps/desktop/package.json"),
    tauriConf: path.join(repoRoot, "apps/desktop/src-tauri/tauri.conf.json"),
    cargoToml: path.join(repoRoot, "apps/desktop/src-tauri/Cargo.toml"),
    cargoLock: path.join(repoRoot, "apps/desktop/src-tauri/Cargo.lock")
  };
}

function readCargoPackageVersion(rawToml) {
  const pkgSectionMatch = rawToml.match(/\[package\][\s\S]*?(?=\r?\n\[|$)/);
  if (!pkgSectionMatch) {
    throw new Error("Cargo.toml 中未找到 [package] 段落。");
  }
  const verMatch = pkgSectionMatch[0].match(/^version\s*=\s*"([^"]+)"/m);
  if (!verMatch) {
    throw new Error("Cargo.toml 的 [package] 段落中未找到 version 字段。");
  }
  return verMatch[1];
}

function replaceCargoPackageVersion(rawToml, nextVersion) {
  const pkgSectionMatch = rawToml.match(/\[package\][\s\S]*?(?=\r?\n\[|$)/);
  if (!pkgSectionMatch || typeof pkgSectionMatch.index !== "number") {
    throw new Error("Cargo.toml 中未找到 [package] 段落。");
  }
  const section = pkgSectionMatch[0];
  if (!/^version\s*=\s*"[^"]+"/m.test(section)) {
    throw new Error("Cargo.toml 的 [package] 段落中未找到 version 字段。");
  }
  const updatedSection = section.replace(/^version\s*=\s*"[^"]+"/m, `version = "${nextVersion}"`);
  return (
    rawToml.slice(0, pkgSectionMatch.index) +
    updatedSection +
    rawToml.slice(pkgSectionMatch.index + section.length)
  );
}

function replaceCargoLockPackageVersion(rawLock, packageName, nextVersion) {
  const escaped = packageName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(
    `(\\[\\[package\\]\\]\\r?\\nname\\s*=\\s*"${escaped}"\\r?\\nversion\\s*=\\s*")([^"]+)(")`,
    "m"
  );
  if (!re.test(rawLock)) {
    return rawLock;
  }
  return rawLock.replace(re, `$1${nextVersion}$3`);
}

function replaceJsonVersion(rawJson, nextVersion, fileLabel) {
  const re = /("version"\s*:\s*")([^"]+)(")/;
  if (!re.test(rawJson)) {
    throw new Error(`${fileLabel} 中未找到 "version" 字段。`);
  }
  return rawJson.replace(re, `$1${nextVersion}$3`);
}

/**
 * 读取并校验桌面端三处版本文件。
 * @author ding.shichen
 */
export function readDesktopVersions(repoRoot) {
  const paths = getDesktopVersionPaths(repoRoot);
  const pkgJson = JSON.parse(fs.readFileSync(paths.packageJson, "utf8"));
  const tauriConf = JSON.parse(fs.readFileSync(paths.tauriConf, "utf8"));
  const cargoToml = fs.readFileSync(paths.cargoToml, "utf8");
  const cargoVersion = readCargoPackageVersion(cargoToml);

  const versions = {
    packageJson: String(pkgJson.version ?? ""),
    tauriConf: String(tauriConf.version ?? ""),
    cargoToml: cargoVersion
  };
  parseSemver(versions.tauriConf);
  return versions;
}

/**
 * 同步写入桌面端所有版本文件。
 * @author ding.shichen
 */
export function syncDesktopVersionFiles(repoRoot, nextVersion, options = {}) {
  parseSemver(nextVersion);
  const { dryRun = false } = options;
  const paths = getDesktopVersionPaths(repoRoot);

  const rawPkg = fs.readFileSync(paths.packageJson, "utf8");
  const rawTauri = fs.readFileSync(paths.tauriConf, "utf8");
  const rawCargo = fs.readFileSync(paths.cargoToml, "utf8");

  const nextPkg = replaceJsonVersion(rawPkg, nextVersion, "apps/desktop/package.json");
  const nextTauri = replaceJsonVersion(
    rawTauri,
    nextVersion,
    "apps/desktop/src-tauri/tauri.conf.json"
  );
  const nextCargo = replaceCargoPackageVersion(rawCargo, nextVersion);

  const updatedFiles = [paths.packageJson, paths.tauriConf, paths.cargoToml];
  let nextLock = null;
  if (fs.existsSync(paths.cargoLock)) {
    const rawLock = fs.readFileSync(paths.cargoLock, "utf8");
    const replaced = replaceCargoLockPackageVersion(
      rawLock,
      "tracking-harness-desktop",
      nextVersion
    );
    if (replaced !== rawLock) {
      nextLock = replaced;
      updatedFiles.push(paths.cargoLock);
    }
  }

  if (!dryRun) {
    fs.writeFileSync(paths.packageJson, nextPkg, "utf8");
    fs.writeFileSync(paths.tauriConf, nextTauri, "utf8");
    fs.writeFileSync(paths.cargoToml, nextCargo, "utf8");
    if (nextLock !== null) {
      fs.writeFileSync(paths.cargoLock, nextLock, "utf8");
    }
  }

  return { version: nextVersion, updatedFiles };
}

function parseCliArgs(argv) {
  const opts = {
    mode: "bump",
    bump: "patch",
    explicitVersion: null,
    dryRun: false,
    allowSame: false,
    allowDowngrade: false,
    root: path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      opts.mode = "help";
      return opts;
    }
    if (arg === "--current") {
      opts.mode = "current";
      continue;
    }
    if (arg === "--dry-run") {
      opts.dryRun = true;
      continue;
    }
    if (arg === "--allow-same") {
      opts.allowSame = true;
      continue;
    }
    if (arg === "--allow-downgrade") {
      opts.allowDowngrade = true;
      continue;
    }
    if (arg === "--bump") {
      const next = argv[++i];
      if (!next) throw new Error("--bump 需要传入 patch、minor 或 major。");
      opts.mode = "bump";
      opts.bump = next;
      continue;
    }
    if (arg.startsWith("--bump=")) {
      opts.mode = "bump";
      opts.bump = arg.slice("--bump=".length);
      continue;
    }
    if (arg === "--version") {
      const next = argv[++i];
      if (!next) throw new Error("--version 需要传入版本号（如 0.2.0）。");
      opts.mode = "version";
      opts.explicitVersion = next;
      continue;
    }
    if (arg.startsWith("--version=")) {
      opts.mode = "version";
      opts.explicitVersion = arg.slice("--version=".length);
      continue;
    }
    if (arg === "--root") {
      const next = argv[++i];
      if (!next) throw new Error("--root 需要传入目录路径。");
      opts.root = path.resolve(next);
      continue;
    }
    throw new Error(`未知参数：${arg}`);
  }
  return opts;
}

function runCli() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.mode === "help") {
    console.log(
      [
        "用法：node scripts/bump-desktop-version.mjs [选项]",
        "",
        "选项：",
        "  --current              读取当前桌面端版本号",
        "  --bump <level>         按 patch（默认）| minor | major 递增版本号",
        "  --version <X.Y.Z>      显式设置目标语义化版本号",
        "  --allow-same           与 --version 同用，允许与当前版本号相同",
        "  --allow-downgrade      与 --version 同用，允许低于当前版本号",
        "  --dry-run              仅计算并输出目标版本号，不写入文件",
        "  --root <dir>           指定仓库根目录（默认自动定位）"
      ].join("\n")
    );
    return;
  }

  const versions = readDesktopVersions(opts.root);
  const current = versions.tauriConf;

  if (opts.mode === "current") {
    if (versions.packageJson !== current || versions.cargoToml !== current) {
      throw new Error(
        `桌面端版本号不一致：package.json=${versions.packageJson}, tauri.conf.json=${versions.tauriConf}, Cargo.toml=${versions.cargoToml}`
      );
    }
    process.stdout.write(`${current}\n`);
    return;
  }

  let nextVersion;
  if (opts.mode === "version") {
    parseSemver(opts.explicitVersion);
    const cmp = compareSemver(opts.explicitVersion, current);
    if (cmp < 0 && !opts.allowDowngrade) {
      throw new Error(
        `目标版本号 ${opts.explicitVersion} 低于当前版本号 ${current}（如需降级请传入 --allow-downgrade）。`
      );
    }
    if (cmp === 0 && !opts.allowSame) {
      throw new Error(
        `目标版本号 ${opts.explicitVersion} 与当前版本号相同（如确认复用请传入 --allow-same）。`
      );
    }
    nextVersion = opts.explicitVersion;
  } else {
    nextVersion = computeNextVersion(current, opts.bump);
  }

  syncDesktopVersionFiles(opts.root, nextVersion, { dryRun: opts.dryRun });
  process.stdout.write(`${nextVersion}\n`);
}

const isDirectExecution =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectExecution) {
  try {
    runCli();
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
