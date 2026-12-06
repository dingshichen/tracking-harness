#!/usr/bin/env bash
# 在 Linux 上通过模拟本地构建与 SSH 检验发布，不访问网络。
set -euo pipefail
publisher="$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/publish-desktop.sh"
repo="$(cd "$(dirname -- "$publisher")/.." && pwd)"
work=$(mktemp -d)
trap 'rm -rf -- "$work" "$repo/apps/desktop/src-tauri/target/release/bundle/nsis"' EXIT
export DESKTOP_RELEASE_DIR="$work/releases" PATH="$work:$PATH"
cat > "$work/pnpm" <<'EOF'
#!/usr/bin/env bash
set -eu
printf '%s\n' "$*" >> "${PNPM_LOG:?}"
if [[ $* == '--filter @tracking-harness/protocol... build' ]]; then
  exit 0
fi
if [[ $* == '--filter @tracking-harness/desktop pack:windows' ]]; then
  if [[ ${MODE:-} != missing ]]; then
    mkdir -p apps/desktop/src-tauri/target/release/bundle/nsis
    printf 'fake Windows installer\n' > apps/desktop/src-tauri/target/release/bundle/nsis/test.exe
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
  printf 'bad\n' >> "$dir/tracking-harness-windows.exe"
  tar -cf - -C "$dir" -- SHA256SUMS tracking-harness-windows.exe | bash -c "$3"
else
  exec bash -c "$3"
fi
EOF
: > "$work/pnpm.log"
export PNPM_LOG="$work/pnpm.log"
chmod +x "$work/pnpm" "$work/ssh"
mkdir "$DESKTOP_RELEASE_DIR"
bash "$publisher" fake-test
manifest=$(<"$DESKTOP_RELEASE_DIR/latest/latest.json")
source_revision=$(printf '%s' "$manifest" | sed -n 's/.*"sourceRevision":"\([0-9a-f]*\)".*/\1/p')
[[ $manifest == *'"windows":{'* && $manifest != *'"macos":{'* && $source_revision =~ ^[0-9a-f]{40}$ ]]
grep -Fx -- '--filter @tracking-harness/protocol... build' "$work/pnpm.log"
grep -Fx -- '--filter @tracking-harness/desktop pack:windows' "$work/pnpm.log"
rm -- "$DESKTOP_RELEASE_DIR/connected"
if MODE=missing bash "$publisher" fake-test; then exit 1; fi
[[ ! -e $DESKTOP_RELEASE_DIR/connected ]]
if MODE=corrupt bash "$publisher" fake-test; then exit 1; fi
[[ $(<"$DESKTOP_RELEASE_DIR/latest/latest.json") == "$manifest" ]]
shopt -s nullglob
staging=("$DESKTOP_RELEASE_DIR"/.upload.*)
[[ ${#staging[@]} -eq 0 ]]
printf '桌面安装包发布回归检查通过。\n'
