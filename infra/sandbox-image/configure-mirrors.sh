#!/usr/bin/env bash
# 云端沙箱国内包管理镜像源统一配置脚本（npm/pnpm/yarn、pip/uv、Maven）。
# - --system：镜像构建期由 root 调用，写入系统级与预置用户级配置；
# - --user：容器启动期由 entrypoint.sh 调用，仅在运行时传入 SANDBOX_* 覆盖变量时写入当前用户目录。
# 将对应变量设为 none 或 off 时：构建期跳过覆盖（保持官方源），运行期写入官方源以覆盖镜像内置默认源。
# 作者: ding.shichen
set -euo pipefail

MODE="${1:---system}"
ROOT_PREFIX="${MIRROR_ROOT_PREFIX:-}"
HOME_OVERRIDE="${MIRROR_HOME_DIR:-}"

DEFAULT_NPM_REGISTRY="https://registry.npmmirror.com"
DEFAULT_PIP_INDEX_URL="https://pypi.tuna.tsinghua.edu.cn/simple"
DEFAULT_MAVEN_MIRROR_URL="https://maven.aliyun.com/repository/public"

OFFICIAL_NPM_REGISTRY="https://registry.npmjs.org/"
OFFICIAL_PIP_INDEX_URL="https://pypi.org/simple"
OFFICIAL_MAVEN_MIRROR_URL="https://repo.maven.apache.org/maven2"

is_disabled_value() {
  local val
  val="$(printf '%s' "${1:-}" | tr '[:upper:]' '[:lower:]')"
  [ "$val" = "none" ] || [ "$val" = "off" ] || [ "$val" = "false" ]
}

extract_url_host() {
  local raw="$1"
  local rest="${raw#*://}"
  rest="${rest%%/*}"
  rest="${rest##*@}"
  # 处理 IPv6 [::1]:8080 或 host:port
  if [[ "$rest" == \[*\]* ]]; then
    rest="${rest#\[}"
    printf '%s' "${rest%%\]*}"
  else
    printf '%s' "${rest%%:*}"
  fi
}

xml_escape() {
  local s="$1"
  s="${s//&/&amp;}"
  s="${s//</&lt;}"
  s="${s//>/&gt;}"
  s="${s//\"/&quot;}"
  s="${s//\'/&apos;}"
  printf '%s' "$s"
}

write_file_safe() {
  local target="$1"
  local content="$2"
  local dir
  dir="$(dirname "$target")"
  if ! mkdir -p "$dir" 2>/dev/null; then
    return 1
  fi
  if ! printf '%s' "$content" > "$target" 2>/dev/null; then
    return 1
  fi
  chmod 0644 "$target" 2>/dev/null || true
  return 0
}

write_npm_config() {
  local registry="$1"
  local npmrc_path="$2"
  local yarnrc_path="$3"
  write_file_safe "$npmrc_path" "registry=${registry}"$'\n' || true
  if [ -n "$yarnrc_path" ]; then
    write_file_safe "$yarnrc_path" "registry \"${registry}\""$'\n' || true
  fi
}

write_pip_config() {
  local index_url="$1"
  local pip_conf_path="$2"
  local uv_toml_path="$3"
  local host pip_content uv_content
  host="$(extract_url_host "$index_url")"
  pip_content="[global]"$'\n'"index-url = ${index_url}"$'\n'
  if [ -n "$host" ]; then
    pip_content="${pip_content}trusted-host = ${host}"$'\n'
  fi
  pip_content="${pip_content}timeout = 60"$'\n'
  write_file_safe "$pip_conf_path" "$pip_content" || true

  if [ -n "$uv_toml_path" ]; then
    local escaped_uv_url="${index_url//\\/\\\\}"
    escaped_uv_url="${escaped_uv_url//\"/\\\"}"
    uv_content="[[index]]"$'\n'"url = \"${escaped_uv_url}\""$'\n'"default = true"$'\n'
    write_file_safe "$uv_toml_path" "$uv_content" || true
  fi
}

write_maven_settings() {
  local mirror_url="$1"
  local settings_path="$2"
  local escaped_url xml_content
  escaped_url="$(xml_escape "$mirror_url")"
  xml_content="<?xml version=\"1.0\" encoding=\"UTF-8\"?>
<settings xmlns=\"http://maven.apache.org/SETTINGS/1.0.0\"
          xmlns:xsi=\"http://www.w3.org/2001/XMLSchema-instance\"
          xsi:schemaLocation=\"http://maven.apache.org/SETTINGS/1.0.0 https://maven.apache.org/xsd/settings-1.0.0.xsd\">
  <mirrors>
    <mirror>
      <id>th-mirror</id>
      <name>Tracking Harness Maven Mirror</name>
      <url>${escaped_url}</url>
      <mirrorOf>central</mirrorOf>
    </mirror>
  </mirrors>
</settings>
"
  write_file_safe "$settings_path" "$xml_content" || true
}

apply_system() {
  local npm_reg="${NPM_REGISTRY-$DEFAULT_NPM_REGISTRY}"
  local pip_url="${PIP_INDEX_URL-$DEFAULT_PIP_INDEX_URL}"
  local mvn_url="${MAVEN_MIRROR_URL-$DEFAULT_MAVEN_MIRROR_URL}"

  if [ -n "$npm_reg" ] && ! is_disabled_value "$npm_reg"; then
    write_npm_config "$npm_reg" "${ROOT_PREFIX}/usr/local/etc/npmrc" "${ROOT_PREFIX}/etc/yarnrc"
    write_npm_config "$npm_reg" "${ROOT_PREFIX}/etc/npmrc" ""
  fi

  if [ -n "$pip_url" ] && ! is_disabled_value "$pip_url"; then
    write_pip_config "$pip_url" "${ROOT_PREFIX}/etc/pip.conf" "${ROOT_PREFIX}/etc/uv/uv.toml"
  fi

  if [ -n "$mvn_url" ] && ! is_disabled_value "$mvn_url"; then
    write_maven_settings "$mvn_url" "${ROOT_PREFIX}/etc/maven/settings.xml"
    write_maven_settings "$mvn_url" "${ROOT_PREFIX}/root/.m2/settings.xml"
    if [ -d "${ROOT_PREFIX}/home/harness" ]; then
      write_maven_settings "$mvn_url" "${ROOT_PREFIX}/home/harness/.m2/settings.xml"
      if [ -z "$ROOT_PREFIX" ] && id harness >/dev/null 2>&1; then
        chown -R harness:harness /home/harness/.m2 2>/dev/null || true
      fi
    fi
  fi
}

apply_user() {
  local user_home="${HOME_OVERRIDE:-${HOME:-}}"
  if [ -z "$user_home" ] || [ ! -d "$user_home" ] || [ ! -w "$user_home" ]; then
    return 0
  fi

  local npm_reg="${SANDBOX_NPM_REGISTRY:-}"
  local pip_url="${SANDBOX_PIP_INDEX_URL:-}"
  local mvn_url="${SANDBOX_MAVEN_MIRROR_URL:-}"

  if [ -n "$npm_reg" ]; then
    if is_disabled_value "$npm_reg"; then
      npm_reg="$OFFICIAL_NPM_REGISTRY"
    fi
    write_npm_config "$npm_reg" "${user_home}/.npmrc" "${user_home}/.yarnrc"
  fi

  if [ -n "$pip_url" ]; then
    if is_disabled_value "$pip_url"; then
      pip_url="$OFFICIAL_PIP_INDEX_URL"
    fi
    write_pip_config "$pip_url" "${user_home}/.config/pip/pip.conf" "${user_home}/.config/uv/uv.toml"
  fi

  if [ -n "$mvn_url" ]; then
    if is_disabled_value "$mvn_url"; then
      mvn_url="$OFFICIAL_MAVEN_MIRROR_URL"
    fi
    write_maven_settings "$mvn_url" "${user_home}/.m2/settings.xml"
  fi
}

case "$MODE" in
  --system)
    apply_system
    ;;
  --user)
    apply_user
    ;;
  *)
    echo "Usage: $0 [--system|--user]" >&2
    exit 1
    ;;
esac
