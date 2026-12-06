#!/usr/bin/env bash
# 本地构建 Windows 桌面安装包并独立发布，不触发服务部署。
set -euo pipefail

fail() { printf '%s\n' "$*" >&2; exit 1; }

# 仅在测试机执行：校验完整性后，用同一个指针切换安装包和发布清单。
publish_on_server() (
  set -euo pipefail
  umask 022
  local root="$1" revision="$2" staging release digest size
  local file=tracking-harness-windows.exe latest_link
  mkdir -p -- "$root/releases"
  staging=$(mktemp -d "$root/.upload.XXXXXXXX")
  trap 'rm -rf -- "$staging"' EXIT
  mkdir -- "$staging/files"
  tar -xf - -C "$staging/files" -- "$file" SHA256SUMS
  (
    cd "$staging/files"
    sha256sum -c SHA256SUMS
    rm -- SHA256SUMS
    chmod 644 -- "$file"
  )
  release="$(date -u '+%Y%m%d-%H%M%S')-${revision:0:12}-${staging##*.}"
  digest=$(sha256sum -- "$staging/files/$file")
  size=$(stat -c '%s' -- "$staging/files/$file")
  printf '{"releaseId":"%s","sourceRevision":"%s","artifacts":{"windows":{"fileName":"%s","url":"/downloads/desktop/latest/%s","sha256":"%s","size":%s}}}\n' \
    "$release" "$revision" "$file" "$file" "${digest%% *}" "$size" > "$staging/files/latest.json"
  mv -T -- "$staging/files" "$root/releases/$release"
  latest_link="$root/.latest.${staging##*.}"
  ln -s -- "releases/$release" "$latest_link"
  mv -Tf -- "$latest_link" "$root/latest"
  printf '桌面安装包已发布：%s\n' "$release"
)

if [[ ${1:-} == --help || $# -eq 0 ]]; then
  printf '用法：bash deploy/publish-desktop.sh <测试机 SSH 目标>\n'
  printf '先在本机构建 Windows 安装包，再上传到测试机；DESKTOP_RELEASE_DIR 可覆盖远端目录。\n'
  if [[ $# -eq 0 ]]; then exit 1; fi
  exit 0
fi
[[ $# -eq 1 && $1 =~ ^([a-zA-Z0-9._-]+@)?[a-zA-Z0-9][a-zA-Z0-9._-]*$ ]] || fail '请提供 SSH 主机别名或 用户@主机。'
target=$1
root=${DESKTOP_RELEASE_DIR:-/data/tracking-harness/desktop-releases}
[[ $root =~ ^(/[a-zA-Z0-9._-]+)+$ && ! $root =~ (^|/)\.{1,2}(/|$) ]] || fail 'DESKTOP_RELEASE_DIR 必须是无空格的绝对路径，不能包含 . 或 .. 路径段。'

cd "$(dirname -- "${BASH_SOURCE[0]}")/.."
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
bundle_dir=apps/desktop/src-tauri/target/release/bundle/nsis
rm -rf -- "$bundle_dir"
pnpm --filter @tracking-harness/protocol... build
pnpm --filter @tracking-harness/desktop pack:windows
shopt -s nullglob
matches=("$bundle_dir"/*.exe)
[[ ${#matches[@]} -eq 1 && -f ${matches[0]} && ! -L ${matches[0]} && -s ${matches[0]} ]] || fail 'Windows 构建必须生成且只能有一个非空 .exe 安装包。'
mkdir -- "$work/upload"
cp -- "${matches[0]}" "$work/upload/tracking-harness-windows.exe"
revision=$(git rev-parse HEAD)
[[ $revision =~ ^[0-9a-f]{40}$ ]] || fail '无法读取当前 Git 提交版本。'

remote_code="$(declare -f publish_on_server); publish_on_server \"\$@\""
# SSH 远端登录 Shell 接收一条命令，用单引号保留要交给 Bash 的脚本。
remote_code=${remote_code//\'/\'\\\'\'}
(
  cd "$work/upload"
  sha256sum -- tracking-harness-windows.exe > SHA256SUMS
  tar -cf - -- tracking-harness-windows.exe SHA256SUMS
) | ssh -- "$target" "bash -c '$remote_code' bash '$root' '$revision'"
