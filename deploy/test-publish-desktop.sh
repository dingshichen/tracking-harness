#!/usr/bin/env bash
# 在 Linux 上通过模拟 GitHub CLI 与 SSH 检验发布，不访问网络。
set -euo pipefail
publisher="$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/publish-desktop.sh"
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
export DESKTOP_RELEASE_DIR="$work/releases" PATH="$work:$PATH"
cat > "$work/gh" <<'EOF'
#!/usr/bin/env bash
set -eu
case "$2" in
  list) printf '123\n' ;;
  view) printf '%040d\n' 42 ;;
  download)
    [[ $3 == 123 ]]
    case "$5" in
      desktop-windows-*) ext=exe ;;
      desktop-macos-*) ext=dmg; [[ ${MODE:-} != missing ]] || exit 0 ;;
    esac
    printf '%s' "$5" > "$7/test.$ext" ;;
  *) exit 1 ;;
esac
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
  tar -cf - -C "$dir" -- SHA256SUMS tracking-harness-windows.exe tracking-harness-macos.dmg | bash -c "$3"
else
  exec bash -c "$3"
fi
EOF
chmod +x "$work/gh" "$work/ssh"
mkdir "$DESKTOP_RELEASE_DIR"
bash "$publisher" fake-test
old=$(readlink "$DESKTOP_RELEASE_DIR/latest")
manifest=$(<"$DESKTOP_RELEASE_DIR/latest/latest.json")
[[ $manifest == *'"windows":{'* && $manifest == *'"macos":{'* && $manifest != *'"linux":{'* ]]
rm -- "$DESKTOP_RELEASE_DIR/connected"
if MODE=missing bash "$publisher" fake-test 123; then exit 1; fi
[[ ! -e $DESKTOP_RELEASE_DIR/connected ]]
if MODE=corrupt bash "$publisher" fake-test 123; then exit 1; fi
[[ $(readlink "$DESKTOP_RELEASE_DIR/latest") == "$old" ]]
shopt -s nullglob
staging=("$DESKTOP_RELEASE_DIR"/.upload.*)
[[ ${#staging[@]} -eq 0 ]]
printf '桌面安装包发布回归检查通过。\n'
