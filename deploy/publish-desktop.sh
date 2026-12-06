#!/usr/bin/env bash
# 本地递增版本、签名构建 Windows 桌面安装包并独立发布，不触发服务部署。
# 作者: ding.shichen
set -euo pipefail

fail() { printf '%s\n' "$*" >&2; exit 1; }

# 仅在测试机执行：校验完整性后，用同一个指针原子切换安装包和发布清单。
publish_on_server() (
  set -euo pipefail
  umask 022
  local root="$1" revision="$2" version="$3"
  local fixed_file="tracking-harness-windows.exe"
  local versioned_file="tracking-harness-windows-${version}-setup.exe"
  local sig_file="${versioned_file}.sig"
  local staging release pub_date digest size sig_raw notes_raw latest_link

  json_escape() {
    local s="$1"
    s=${s//\\/\\\\}
    s=${s//\"/\\\"}
    s=${s//$'\r'/}
    s=${s//$'\t'/\\t}
    s=${s//$'\n'/\\n}
    printf '%s' "$s"
  }

  mkdir -p -- "$root/releases"
  staging=$(mktemp -d "$root/.upload.XXXXXXXX")
  trap 'rm -rf -- "$staging"' EXIT
  mkdir -- "$staging/files"
  tar -xf - -C "$staging/files" -- "$versioned_file" "$sig_file" NOTES.txt SHA256SUMS
  (
    cd "$staging/files"
    sha256sum -c SHA256SUMS
    rm -- SHA256SUMS
    chmod 644 -- "$versioned_file" "$sig_file" NOTES.txt
  )

  # 保留固定文件名入口，确保 Admin 网页下载路径持续兼容
  ln -- "$staging/files/$versioned_file" "$staging/files/$fixed_file" 2>/dev/null \
    || cp -- "$staging/files/$versioned_file" "$staging/files/$fixed_file"
  chmod 644 -- "$staging/files/$fixed_file"

  pub_date=$(date -u '+%Y-%m-%dT%H:%M:%SZ')
  release="v${version}-$(date -u '+%Y%m%d-%H%M%S')-${revision:0:12}-${staging##*.}"
  digest=$(sha256sum -- "$staging/files/$versioned_file")
  size=$(stat -c '%s' -- "$staging/files/$versioned_file")
  sig_raw=$(tr -d '\r\n' < "$staging/files/$sig_file")
  notes_raw=$(cat -- "$staging/files/NOTES.txt")
  rm -- "$staging/files/NOTES.txt"

  local esc_release esc_revision esc_version esc_pub_date esc_notes esc_sig esc_vfile
  esc_release=$(json_escape "$release")
  esc_revision=$(json_escape "$revision")
  esc_version=$(json_escape "$version")
  esc_pub_date=$(json_escape "$pub_date")
  esc_notes=$(json_escape "$notes_raw")
  esc_sig=$(json_escape "$sig_raw")
  esc_vfile=$(json_escape "$versioned_file")

  printf '{"version":"%s","pubDate":"%s","notes":"%s","releaseId":"%s","sourceRevision":"%s","artifacts":{"windows":{"version":"%s","fileName":"%s","versionedFileName":"%s","url":"/downloads/desktop/latest/%s","sha256":"%s","size":%s,"signature":"%s"}},"platforms":{"windows-x86_64":{"fileName":"%s","signature":"%s","sha256":"%s","size":%s}}}\n' \
    "$esc_version" "$esc_pub_date" "$esc_notes" "$esc_release" "$esc_revision" \
    "$esc_version" "$fixed_file" "$esc_vfile" "$fixed_file" "${digest%% *}" "$size" "$esc_sig" \
    "$esc_vfile" "$esc_sig" "${digest%% *}" "$size" \
    > "$staging/files/latest.json"

  mv -T -- "$staging/files" "$root/releases/$release"
  latest_link="$root/.latest.${staging##*.}"
  ln -s -- "releases/$release" "$latest_link"
  mv -Tf -- "$latest_link" "$root/latest"
  printf '桌面安装包已发布：%s（v%s）\n' "$release" "$version"
)

usage() {
  cat <<'EOF'
用法：bash deploy/publish-desktop.sh <测试机 SSH 目标> [选项]

选项：
  --bump <patch|minor|major>   发版前自动递增语义化版本号（默认 patch）
  --version <X.Y.Z>            显式设置本次发版的目标语义化版本号
  --no-bump                    使用当前仓库版本号，不递增
  --notes <文本>               本次版本更新说明（客户端提醒中展示）
  --notes-file <文件路径>       从文件读取本次版本更新说明
  -h, --help                   显示帮助信息

环境变量：
  DESKTOP_RELEASE_DIR                  远端发布目录（默认 /data/tracking-harness/desktop-releases）
  TAURI_SIGNING_PRIVATE_KEY            Tauri updater minisign 私钥内容或文件路径
  TAURI_SIGNING_PRIVATE_KEY_PATH       私钥文件路径（默认读取 ~/.tauri/tracking-harness.key）
  TAURI_SIGNING_PRIVATE_KEY_PASSWORD   私钥密码（无密码私钥默认留空）
EOF
}

if [[ $# -eq 0 ]]; then
  usage
  exit 1
fi

target=""
bump_mode="patch"
explicit_version=""
no_bump=0
notes_text=""
notes_file=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    -h|--help)
      usage
      exit 0
      ;;
    --bump)
      [[ $# -ge 2 ]] || fail '--bump 需要传入 patch、minor 或 major。'
      bump_mode="$2"
      no_bump=0
      explicit_version=""
      shift 2
      ;;
    --bump=*)
      bump_mode="${1#--bump=}"
      no_bump=0
      explicit_version=""
      shift
      ;;
    --version)
      [[ $# -ge 2 ]] || fail '--version 需要传入 X.Y.Z 格式的版本号。'
      explicit_version="$2"
      no_bump=0
      shift 2
      ;;
    --version=*)
      explicit_version="${1#--version=}"
      no_bump=0
      shift
      ;;
    --no-bump)
      no_bump=1
      explicit_version=""
      shift
      ;;
    --notes)
      [[ $# -ge 2 ]] || fail '--notes 需要传入更新说明文本。'
      notes_text="$2"
      shift 2
      ;;
    --notes=*)
      notes_text="${1#--notes=}"
      shift
      ;;
    --notes-file)
      [[ $# -ge 2 ]] || fail '--notes-file 需要传入文件路径。'
      notes_file="$2"
      shift 2
      ;;
    --notes-file=*)
      notes_file="${1#--notes-file=}"
      shift
      ;;
    -*)
      fail "未知选项：$1"
      ;;
    *)
      [[ -z $target ]] || fail "只能指定一个 SSH 目标，收到多余参数：$1"
      target="$1"
      shift
      ;;
  esac
done

[[ -n $target && $target =~ ^([a-zA-Z0-9._-]+@)?[a-zA-Z0-9][a-zA-Z0-9._-]*$ ]] || fail '请提供 SSH 主机别名或 用户@主机。'
root=${DESKTOP_RELEASE_DIR:-/data/tracking-harness/desktop-releases}
[[ $root =~ ^(/[a-zA-Z0-9._-]+)+$ && ! $root =~ (^|/)\.{1,2}(/|$) ]] || fail 'DESKTOP_RELEASE_DIR 必须是无空格的绝对路径，不能包含 . 或 .. 路径段。'

if [[ -n $notes_file ]]; then
  [[ -f $notes_file ]] || fail "更新说明文件不存在：$notes_file"
  notes_text=$(cat -- "$notes_file")
fi

# 解析并导出 Tauri updater 签名私钥（私钥绝不入库）
if [[ -z ${TAURI_SIGNING_PRIVATE_KEY:-} ]]; then
  key_path="${TAURI_SIGNING_PRIVATE_KEY_PATH:-${HOME}/.tauri/tracking-harness.key}"
  [[ -f $key_path ]] || fail "未找到 Tauri 签名私钥：${key_path}。请先生成私钥或设置 TAURI_SIGNING_PRIVATE_KEY / TAURI_SIGNING_PRIVATE_KEY_PATH。"
  TAURI_SIGNING_PRIVATE_KEY=$(cat -- "$key_path")
  export TAURI_SIGNING_PRIVATE_KEY
elif [[ -f ${TAURI_SIGNING_PRIVATE_KEY} ]]; then
  TAURI_SIGNING_PRIVATE_KEY=$(cat -- "${TAURI_SIGNING_PRIVATE_KEY}")
  export TAURI_SIGNING_PRIVATE_KEY
fi
export TAURI_SIGNING_PRIVATE_KEY_PASSWORD="${TAURI_SIGNING_PRIVATE_KEY_PASSWORD:-}"

cd "$(dirname -- "${BASH_SOURCE[0]}")/.."

# 递增或读取桌面端语义化版本号（同步 package.json / tauri.conf.json / Cargo.toml）
if [[ $no_bump -eq 1 ]]; then
  version=$(node scripts/bump-desktop-version.mjs --current)
elif [[ -n $explicit_version ]]; then
  version=$(node scripts/bump-desktop-version.mjs --version "$explicit_version")
else
  version=$(node scripts/bump-desktop-version.mjs --bump "$bump_mode")
fi
version=${version//$'\r'/}
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "解析桌面端版本号失败：${version}"
printf '准备构建并发布桌面端版本：v%s\n' "$version"

work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
bundle_dir=apps/desktop/src-tauri/target/release/bundle/nsis
rm -rf -- "$bundle_dir"
pnpm --filter @tracking-harness/desktop pack:windows
shopt -s nullglob
matches=("$bundle_dir"/*.exe)
[[ ${#matches[@]} -eq 1 && -f ${matches[0]} && ! -L ${matches[0]} && -s ${matches[0]} ]] || fail 'Windows 构建必须生成且只能有一个非空 .exe 安装包。'
sig_source="${matches[0]}.sig"
[[ -f $sig_source && ! -L $sig_source && -s $sig_source ]] || fail "缺少对应的更新签名文件：${sig_source}（请确认已启用 bundle.createUpdaterArtifacts 并配置签名私钥）。"

versioned_file="tracking-harness-windows-${version}-setup.exe"
sig_file="${versioned_file}.sig"
mkdir -- "$work/upload"
cp -- "${matches[0]}" "$work/upload/$versioned_file"
cp -- "$sig_source" "$work/upload/$sig_file"
printf '%s' "$notes_text" > "$work/upload/NOTES.txt"

revision=$(git rev-parse HEAD)
[[ $revision =~ ^[0-9a-f]{40}$ ]] || fail '无法读取当前 Git 提交版本。'

remote_code="$(declare -f publish_on_server); publish_on_server \"\$@\""
# SSH 远端登录 Shell 接收一条命令，用单引号保留要交给 Bash 的脚本。
remote_code=${remote_code//\'/\'\\\'\'}
(
  cd "$work/upload"
  sha256sum -- "$versioned_file" "$sig_file" NOTES.txt > SHA256SUMS
  tar -cf - -- "$versioned_file" "$sig_file" NOTES.txt SHA256SUMS
) | ssh -- "$target" "bash -c '$remote_code' bash '$root' '$revision' '$version'"
