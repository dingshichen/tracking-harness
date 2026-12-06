#!/usr/bin/env bash
# 在 Linux / Git Bash 上通过模拟本地构建与 SSH 检验桌面发布脚本，不访问网络。
# 作者: ding.shichen
set -euo pipefail
publisher="$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/publish-desktop.sh"
repo="$(cd "$(dirname -- "$publisher")/.." && pwd)"
work=$(mktemp -d)

# 备份仓库内三个版本文件，确保回归测试不残留脏改动
backup_dir="$work/version-backup"
mkdir -p "$backup_dir"
cp "$repo/apps/desktop/package.json" "$backup_dir/package.json"
cp "$repo/apps/desktop/src-tauri/tauri.conf.json" "$backup_dir/tauri.conf.json"
cp "$repo/apps/desktop/src-tauri/Cargo.toml" "$backup_dir/Cargo.toml"

cleanup() {
  cp "$backup_dir/package.json" "$repo/apps/desktop/package.json" || true
  cp "$backup_dir/tauri.conf.json" "$repo/apps/desktop/src-tauri/tauri.conf.json" || true
  cp "$backup_dir/Cargo.toml" "$repo/apps/desktop/src-tauri/Cargo.toml" || true
  rm -rf -- "$work" "$repo/apps/desktop/src-tauri/target/release/bundle/nsis"
}
trap cleanup EXIT

export DESKTOP_RELEASE_DIR="$work/releases" PATH="$work:$PATH"
printf 'FAKE_PRIVATE_KEY_CONTENT\n' > "$work/test-signing.key"
export TAURI_SIGNING_PRIVATE_KEY_PATH="$work/test-signing.key"

cat > "$work/pnpm" <<'EOF'
#!/usr/bin/env bash
set -eu
printf '%s\n' "$*" >> "${PNPM_LOG:?}"
if [[ $* == '--filter @tracking-harness/desktop pack:windows' ]]; then
  if [[ ${MODE:-} != missing ]]; then
    mkdir -p apps/desktop/src-tauri/target/release/bundle/nsis
    printf 'fake Windows installer\n' > apps/desktop/src-tauri/target/release/bundle/nsis/test_setup.exe
    if [[ ${MODE:-} != missing_sig ]]; then
      printf 'dW50cnVzdGVkIGNvbW1lbnQ6IGZha2Utc2lnbmF0dXJlCg==\n' > apps/desktop/src-tauri/target/release/bundle/nsis/test_setup.exe.sig
    fi
  fi
  exit 0
fi
exit 1
EOF

cat > "$work/ssh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
[[ $1 == -- && $2 == fake-test ]]
touch "$DESKTOP_RELEASE_DIR/connected"
if [[ ${MODE:-} == corrupt ]]; then
  dir=$(mktemp -d)
  trap 'rm -rf -- "$dir"' EXIT
  tar -xf - -C "$dir"
  exe_name=$(basename -- "$dir"/*-setup.exe)
  printf 'bad\n' >> "$dir/$exe_name"
  tar -cf - -C "$dir" -- "$exe_name" "${exe_name}.sig" NOTES.txt SHA256SUMS | bash -c "$3"
else
  exec bash -c "$3"
fi
EOF

: > "$work/pnpm.log"
export PNPM_LOG="$work/pnpm.log"
chmod +x "$work/pnpm" "$work/ssh"
mkdir "$DESKTOP_RELEASE_DIR"

# 1. 默认自动 patch +1，并附带更新说明
orig_version=$(node "$repo/scripts/bump-desktop-version.mjs" --current)
bash "$publisher" fake-test --notes "修复若干问题
优化自动更新体验"
next_version=$(node "$repo/scripts/bump-desktop-version.mjs" --current)
[[ $next_version != "$orig_version" ]]

manifest=$(<"$DESKTOP_RELEASE_DIR/latest/latest.json")
source_revision=$(printf '%s' "$manifest" | sed -n 's/.*"sourceRevision":"\([0-9a-f]*\)".*/\1/p')
[[ $manifest == *"\"version\":\"$next_version\""* ]]
[[ $manifest == *'"windows":{'* && $manifest != *'"macos":{'* ]]
[[ $manifest == *'"windows-x86_64":{'* ]]
[[ $manifest == *'"signature":"dW50cnVzdGVkIGNvbW1lbnQ6IGZha2Utc2lnbmF0dXJlCg=="'* ]]
[[ $manifest == *'"notes":"修复若干问题\n优化自动更新体验"'* ]]
[[ $source_revision =~ ^[0-9a-f]{40}$ ]]
[[ -f "$DESKTOP_RELEASE_DIR/latest/tracking-harness-windows.exe" ]]
[[ -f "$DESKTOP_RELEASE_DIR/latest/tracking-harness-windows-${next_version}-setup.exe" ]]
grep -Fx -- '--filter @tracking-harness/desktop pack:windows' "$work/pnpm.log"

# 2. 缺少安装包时直接失败且不连接远端
rm -- "$DESKTOP_RELEASE_DIR/connected"
if MODE=missing bash "$publisher" fake-test --no-bump; then exit 1; fi
[[ ! -e $DESKTOP_RELEASE_DIR/connected ]]

# 3. 缺少签名文件时直接失败且不连接远端
if MODE=missing_sig bash "$publisher" fake-test --no-bump; then exit 1; fi
[[ ! -e $DESKTOP_RELEASE_DIR/connected ]]

# 4. 传输损坏时远端保持原 latest.json 不变且无临时目录残留
if MODE=corrupt bash "$publisher" fake-test --no-bump; then exit 1; fi
[[ $(<"$DESKTOP_RELEASE_DIR/latest/latest.json") == "$manifest" ]]
shopt -s nullglob
staging=("$DESKTOP_RELEASE_DIR"/.upload.*)
[[ ${#staging[@]} -eq 0 ]]
printf '桌面安装包发布回归检查通过。\n'
