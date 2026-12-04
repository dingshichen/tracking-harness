#!/usr/bin/env bash
# 独立发布 CI 桌面安装包，不触发服务部署。
set -euo pipefail

fail() { printf '%s\n' "$*" >&2; exit 1; }

# 仅在测试机执行：校验全部文件后，用同一个指针切换安装包和发布清单。
publish_on_server() (
  set -euo pipefail
  umask 022
  local root="$1" revision="$2" staging release file platform digest size first=true
  local -a files=(tracking-harness-linux.AppImage tracking-harness-windows.exe tracking-harness-macos.dmg)
  mkdir -p -- "$root/releases"
  staging=$(mktemp -d "$root/.upload.XXXXXXXX")
  trap 'rm -rf -- "$staging"' EXIT
  mkdir -- "$staging/files"
  tar -xf - -C "$staging/files" -- "${files[@]}" SHA256SUMS
  (
    cd "$staging/files"
    sha256sum -c SHA256SUMS
    rm -- SHA256SUMS
    chmod 644 -- "${files[@]}"
  )
  release="$(date -u '+%Y%m%d-%H%M%S')-${revision:0:12}-${staging##*.}"
  {
    printf '{"releaseId":"%s","sourceRevision":"%s","artifacts":{' "$release" "$revision"
    for file in "${files[@]}"; do
      platform=${file#tracking-harness-}
      platform=${platform%.*}
      digest=$(sha256sum -- "$staging/files/$file")
      size=$(stat -c '%s' -- "$staging/files/$file")
      [ "$first" = true ] || printf ','
      first=false
      printf '"%s":{"fileName":"%s","url":"/downloads/desktop/latest/%s","sha256":"%s","size":%s}' \
        "$platform" "$file" "$file" "${digest%% *}" "$size"
    done
    printf '}}\n'
  } > "$staging/files/latest.json"
  mv -T -- "$staging/files" "$root/releases/$release"
  ln -s -- "releases/$release" "$staging/latest"
  mv -Tf -- "$staging/latest" "$root/latest"
  printf '桌面安装包已发布：%s\n' "$release"
)

if [[ ${1:-} == --help || $# -eq 0 ]]; then
  printf '用法：bash deploy/publish-desktop.sh <测试机 SSH 目标> [CI 运行 ID]\n'
  printf '默认选取 main 最近一次成功的推送 CI；DESKTOP_RELEASE_DIR 可覆盖远端目录。\n'
  if [[ $# -eq 0 ]]; then exit 1; fi
  exit 0
fi
[[ $# -le 2 && $1 =~ ^([a-zA-Z0-9._-]+@)?[a-zA-Z0-9][a-zA-Z0-9._-]*$ ]] || fail '请提供 SSH 主机别名或 用户@主机。'
target=$1
run_id=${2:-}
root=${DESKTOP_RELEASE_DIR:-/data/tracking-harness/desktop-releases}
[[ $root =~ ^(/[a-zA-Z0-9._-]+)+$ && ! $root =~ (^|/)\.{1,2}(/|$) ]] || fail 'DESKTOP_RELEASE_DIR 必须是无空格的绝对路径，不能包含 . 或 .. 路径段。'

cd "$(dirname -- "${BASH_SOURCE[0]}")/.."
if [[ -z $run_id ]]; then
  run_id=$(gh run list --workflow ci.yml --branch main --event push --status success --limit 1 --json databaseId --jq '.[0].databaseId // empty')
fi
[[ $run_id =~ ^[0-9]+$ ]] || fail '未找到成功的 main CI，或运行 ID 不正确。'
revision=$(gh run view "$run_id" --json headSha,headBranch,event,conclusion,workflowName \
  --jq 'select(.conclusion == "success" and .headBranch == "main" and .event == "push" and .workflowName == "CI") | .headSha')
[[ $revision =~ ^[0-9a-f]{40}$ ]] || fail '只能发布 main 分支推送触发且已成功的 CI 产物。'

work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
mkdir -- "$work/upload"
shopt -s nullglob
files=()
for platform in linux windows macos; do
  case "$platform" in
    linux) ext=AppImage ;;
    windows) ext=exe ;;
    macos) ext=dmg ;;
  esac
  folder="$work/$platform"
  mkdir -- "$folder"
  gh run download "$run_id" --name "desktop-$platform-$revision" --dir "$folder"
  matches=("$folder"/*."$ext")
  [[ ${#matches[@]} -eq 1 && -f ${matches[0]} && ! -L ${matches[0]} && -s ${matches[0]} ]] || fail "$platform 需要且只能有一个非空 .$ext 安装包。"
  file="tracking-harness-$platform.$ext"
  cp -- "${matches[0]}" "$work/upload/$file"
  files+=("$file")
done
remote_code="$(declare -f publish_on_server); publish_on_server \"\$@\""
# SSH 远端登录 Shell 接收一条命令，用单引号保留要交给 Bash 的脚本。
remote_code=${remote_code//\'/\'\\\'\'}
(
  cd "$work/upload"
  sha256sum -- "${files[@]}" > SHA256SUMS
  tar -cf - -- "${files[@]}" SHA256SUMS
) | ssh -- "$target" "bash -c '$remote_code' bash '$root' '$revision'"
