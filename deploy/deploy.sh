#!/usr/bin/env bash
# Tracking Harness 单机蓝绿零中断平滑发布与回滚脚本
# 兼容 CentOS 7 (Bash 4.2 / Git 1.8) 与主流 Linux Docker 宿主机。
# 作者: ding.shichen

set -euo pipefail

DEPLOY_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT_DEFAULT="$(cd "${DEPLOY_DIR}/.." && pwd)"
SRC_DIR="${SRC_DIR:-$REPO_ROOT_DEFAULT}"
ENV_FILE="${ENV_FILE:-${DEPLOY_DIR}/.env}"
COMPOSE_FILE="${COMPOSE_FILE:-${DEPLOY_DIR}/docker-compose.bluegreen.yml}"
STATE_DIR="${STATE_DIR:-${DEPLOY_DIR}/state}"
UPSTREAMS_DIR="${UPSTREAMS_DIR:-${STATE_DIR}/upstreams}"
LOCK_FILE="${LOCK_FILE:-/var/lock/tracking-harness-deploy.lock}"
BRANCH="${BRANCH:-main}"

SKIP_PULL=false
NO_WAIT_DRAIN=false
DRAIN_WAIT_MAX_SEC="${DRAIN_WAIT_MAX_SEC:-600}"

log() {
  printf '%s [deploy] %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*"
}

err() {
  printf '%s [deploy] ERROR: %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" >&2
}

die() {
  err "$*"
  exit 1
}

detect_compose() {
  if docker compose version >/dev/null 2>&1; then
    COMPOSE_CMD=(docker compose)
  elif command -v docker-compose >/dev/null 2>&1; then
    COMPOSE_CMD=(docker-compose)
  else
    die "未找到 docker compose 或 docker-compose 命令。"
  fi
}

load_env() {
  if [ ! -f "$ENV_FILE" ]; then
    die "未找到配置文件 ${ENV_FILE}，请先参考 .env.deploy.example 创建并设置 chmod 600。"
  fi
  set -a
  # shellcheck disable=SC1090
  . "$ENV_FILE"
  set +a

  CONTROL_PLANE_PORT="${CONTROL_PLANE_PORT:-17721}"
  ADMIN_PORT="${ADMIN_PORT:-17722}"
  WEB_PORT="${WEB_PORT:-17723}"
  POSTGRES_PORT="${POSTGRES_PORT:-17720}"
  SANDBOX_IMAGE="${SANDBOX_IMAGE:-tracking-harness/sandbox:latest}"
  BROWSER_SLOT_IMAGE="${BROWSER_SLOT_IMAGE:-tracking-harness/browser-slot:latest}"
  CONTROL_PLANE_OPS_TOKEN="${CONTROL_PLANE_OPS_TOKEN:-}"
  CONTROL_CENTER_URL="${CONTROL_CENTER_URL:-http://127.0.0.1:${CONTROL_PLANE_PORT}}"
  CONTROL_PLANE_PORTAL_URL="${CONTROL_PLANE_PORTAL_URL:-http://127.0.0.1:${ADMIN_PORT}}"
  DESKTOP_RELEASE_DIR="${DESKTOP_RELEASE_DIR:-${DEPLOY_DIR}/data/desktop-releases}"
  export UPSTREAMS_DIR DESKTOP_RELEASE_DIR
}

acquire_lock() {
  mkdir -p "$(dirname "$LOCK_FILE")" 2>/dev/null || true
  exec 9>"$LOCK_FILE"
  if ! flock -n 9; then
    die "已有另一个发布任务正在运行（锁文件：${LOCK_FILE}）。"
  fi
}

ensure_state_dirs() {
  mkdir -p "$STATE_DIR" "$UPSTREAMS_DIR" "${DEPLOY_DIR}/logs"
  if [ ! -f "${UPSTREAMS_DIR}/control-plane.conf" ]; then
    cp "${DEPLOY_DIR}/nginx/upstreams/control-plane.conf" "${UPSTREAMS_DIR}/control-plane.conf"
  fi
  if [ ! -f "${UPSTREAMS_DIR}/admin.conf" ]; then
    cp "${DEPLOY_DIR}/nginx/upstreams/admin.conf" "${UPSTREAMS_DIR}/admin.conf"
  fi
  if [ ! -f "${UPSTREAMS_DIR}/web.conf" ]; then
    cp "${DEPLOY_DIR}/nginx/upstreams/web.conf" "${UPSTREAMS_DIR}/web.conf"
  fi
}

get_active_slot() {
  local svc="$1"
  local file="${STATE_DIR}/active-slot.${svc}"
  if [ -f "$file" ]; then
    local val
    val="$(tr -d '[:space:]' < "$file")"
    if [ "$val" = "blue" ] || [ "$val" = "green" ]; then
      printf '%s' "$val"
      return
    fi
  fi
  # 从当前 nginx upstream 配置推断活跃槽位
  local conf="${UPSTREAMS_DIR}/${svc}.conf"
  if [ -f "$conf" ] && grep -q -- "-green:" "$conf"; then
    printf 'green'
  else
    printf 'blue'
  fi
}

other_slot() {
  if [ "$1" = "blue" ]; then
    printf 'green'
  else
    printf 'blue'
  fi
}

set_env_var() {
  local key="$1"
  local val="$2"
  local tmp="${ENV_FILE}.tmp.$$"
  if grep -q "^${key}=" "$ENV_FILE"; then
    sed "s|^${key}=.*|${key}=${val}|" "$ENV_FILE" > "$tmp"
  else
    cat "$ENV_FILE" > "$tmp"
    printf '\n%s=%s\n' "$key" "$val" >> "$tmp"
  fi
  mv "$tmp" "$ENV_FILE"
  chmod 600 "$ENV_FILE" 2>/dev/null || true
}

run_compose() {
  "${COMPOSE_CMD[@]}" --env-file "$ENV_FILE" -f "$COMPOSE_FILE" "$@"
}

ensure_base_services() {
  ensure_state_dirs
  local net_name="${SANDBOX_DOCKER_NETWORK:-th_sandbox_internal}"
  if container_is_running th-postgres; then
    log "检测到 th-postgres 已在运行，直接复用现有数据库容器并确保平滑反代 th-edge 运行..."
    run_compose up -d --no-deps edge
    docker network connect "$net_name" th-postgres >/dev/null 2>&1 || true
  else
    log "确保基础服务 postgres 与平滑反代 edge 正在运行..."
    run_compose up -d postgres edge
  fi
}

atomic_switch_upstream() {
  local svc="$1"
  local target_slot="$2"
  local var_name container_name port
  case "$svc" in
    control-plane)
      var_name="cp_backend"
      container_name="th-control-plane-${target_slot}"
      port="17721"
      ;;
    admin)
      var_name="admin_backend"
      container_name="th-admin-${target_slot}"
      port="80"
      ;;
    web)
      var_name="web_backend"
      container_name="th-web-${target_slot}"
      port="80"
      ;;
    *)
      die "不支持的服务名：${svc}"
      ;;
  esac

  local conf="${UPSTREAMS_DIR}/${svc}.conf"
  local backup="${conf}.bak.$$"
  local tmp="${conf}.tmp.$$"
  cp "$conf" "$backup"
  printf 'set $%s "http://%s:%s";\n' "$var_name" "$container_name" "$port" > "$tmp"
  mv "$tmp" "$conf"

  if ! docker exec th-edge nginx -t >/dev/null 2>&1; then
    mv "$backup" "$conf"
    die "Nginx 配置校验失败，已自动回退 ${svc} upstream 配置。"
  fi
  if ! docker exec th-edge nginx -s reload >/dev/null 2>&1; then
    mv "$backup" "$conf"
    docker exec th-edge nginx -s reload >/dev/null 2>&1 || true
    die "Nginx 平滑重载失败，已自动回退 ${svc} upstream 配置。"
  fi
  rm -f "$backup"

  local prev_slot
  prev_slot="$(get_active_slot "$svc")"
  printf '%s\n' "$prev_slot" > "${STATE_DIR}/prev-slot.${svc}"
  printf '%s\n' "$target_slot" > "${STATE_DIR}/active-slot.${svc}"
  log "已平滑切换 ${svc} 流量：${prev_slot} -> ${target_slot}（Nginx 零丢包重载完成）"
}

container_is_running() {
  local name="$1"
  [ "$(docker inspect -f '{{.State.Running}}' "$name" 2>/dev/null || echo false)" = "true" ]
}

# 借助目标中控容器内的 curl 在 Docker 内网直接访问指定槽位的运维端点
ops_request() {
  local slot_container="$1"
  local method="$2"
  local path="$3"
  local body="${4:-}"
  local url="http://127.0.0.1:17721${path}"
  local args=(-fsS -X "$method")
  if [ -n "$CONTROL_PLANE_OPS_TOKEN" ]; then
    args+=(-H "X-Control-Plane-Ops-Token: ${CONTROL_PLANE_OPS_TOKEN}")
  fi
  if [ -n "$body" ]; then
    args+=(-H "Content-Type: application/json" -d "$body")
  fi
  docker exec "$slot_container" curl "${args[@]}" "$url"
}

wait_control_plane_ready() {
  local container="$1"
  local timeout_sec="${2:-90}"
  local deadline=$(( $(date +%s) + timeout_sec ))
  log "等待 ${container} 就绪探针 /health/ready ..."
  while [ "$(date +%s)" -lt "$deadline" ]; do
    if container_is_running "$container"; then
      if docker exec "$container" curl -fsS http://127.0.0.1:17721/health/ready >/dev/null 2>&1; then
        log "${container} 已就绪。"
        return 0
      fi
    fi
    sleep 2
  done
  err "${container} 就绪探针超时（${timeout_sec}s）。最近日志："
  docker logs --tail 50 "$container" >&2 || true
  return 1
}

wait_frontend_ready() {
  local container="$1"
  local timeout_sec="${2:-30}"
  local deadline=$(( $(date +%s) + timeout_sec ))
  while [ "$(date +%s)" -lt "$deadline" ]; do
    if container_is_running "$container"; then
      if docker exec "$container" wget -qO- http://127.0.0.1:80/ >/dev/null 2>&1; then
        return 0
      fi
    fi
    sleep 1
  done
  return 1
}

drain_and_stop_old_control_plane() {
  local old_slot="$1"
  local old_container="th-control-plane-${old_slot}"
  if ! container_is_running "$old_container"; then
    return 0
  fi

  log "通知旧槽位 ${old_container} 进入优雅排空模式（释放调度租约、等待在途 LLM 与 Bot 任务自然完成）..."
  if [ -n "$CONTROL_PLANE_OPS_TOKEN" ]; then
    ops_request "$old_container" POST "/internal/ops/drain" "{\"wait\":false,\"timeoutMs\":$((DRAIN_WAIT_MAX_SEC * 1000))}" >/dev/null 2>&1 || true
  else
    log "提示：未设置 CONTROL_PLANE_OPS_TOKEN，将直接通过 SIGTERM 触发旧槽位优雅排空。"
  fi

  if [ "$NO_WAIT_DRAIN" = "true" ]; then
    log "已指定 --no-wait-drain：跳过前台等待，旧槽位 ${old_container} 正在后台排空；稍后请执行 ./deploy.sh status 检查并停止。"
    return 0
  fi

  if [ -n "$CONTROL_PLANE_OPS_TOKEN" ]; then
    local deadline=$(( $(date +%s) + DRAIN_WAIT_MAX_SEC ))
    while [ "$(date +%s)" -lt "$deadline" ]; do
      local status_json
      status_json="$(ops_request "$old_container" GET "/internal/ops/status" 2>/dev/null || echo '')"
      if [ -z "$status_json" ]; then
        break
      fi
      local can_stop llm_cnt bot_cnt ws_cnt
      can_stop="$(printf '%s' "$status_json" | sed -n 's/.*"canStopSafely":\([a-z]*\).*/\1/p')"
      llm_cnt="$(printf '%s' "$status_json" | sed -n 's/.*"inFlightLlmStreams":\([0-9]*\).*/\1/p')"
      bot_cnt="$(printf '%s' "$status_json" | sed -n 's/.*"inFlightBotTasks":\([0-9]*\).*/\1/p')"
      ws_cnt="$(printf '%s' "$status_json" | sed -n 's/.*"activeWsConnections":\([0-9]*\).*/\1/p')"
      if [ "$can_stop" = "true" ]; then
        log "旧槽位 ${old_container} 关键在途任务已全部排空（llm=${llm_cnt:-0}, bot=${bot_cnt:-0}, ws=${ws_cnt:-0}）。"
        break
      fi
      log "等待旧槽位 ${old_container} 排空中：在途 LLM=${llm_cnt:-?}，在途 Bot=${bot_cnt:-?}，WS=${ws_cnt:-?} ..."
      sleep 3
    done
  fi

  log "优雅停止旧槽位 ${old_container}（向残留 WS 发送 1012 快速重连码，绝不停止任何沙箱容器）..."
  docker stop -t "$((DRAIN_WAIT_MAX_SEC + 30))" "$old_container" >/dev/null 2>&1 || true
  log "旧槽位 ${old_container} 已安全停止。"
}

git_short_rev() {
  (cd "$SRC_DIR" && git rev-parse --short HEAD 2>/dev/null) || echo "dev"
}

cmd_import_bundle() {
  local bundle_path="${1:-}"
  [ -n "$bundle_path" ] && [ -f "$bundle_path" ] || die "请指定存在的 git bundle 文件路径。"
  [ -d "${SRC_DIR}/.git" ] || die "源码目录 ${SRC_DIR} 不是有效的 git 仓库。"
  log "从 ${bundle_path} 导入分支 ${BRANCH} ..."
  (
    cd "$SRC_DIR"
    git fetch "$bundle_path" "refs/heads/${BRANCH}:refs/remotes/bundle/${BRANCH}"
    git checkout "$BRANCH"
    git reset --hard "refs/remotes/bundle/${BRANCH}"
    # 仓库以 100644 记录脚本；reset --hard 会清掉可执行位，包装脚本会 Permission denied。
    chmod +x deploy/deploy.sh deploy/*.sh 2>/dev/null || chmod +x deploy/deploy.sh
    log "源码已更新至：$(git rev-parse --short HEAD) - $(git log -1 --pretty='%s')"
  )
}

deploy_control_plane() {
  local ts rev cur_slot next_slot tag env_key next_container
  ts="$(date '+%Y%m%d-%H%M%S')"
  rev="$(git_short_rev)"
  tag="${ts}-${rev}"
  cur_slot="$(get_active_slot control-plane)"
  next_slot="$(other_slot "$cur_slot")"
  next_container="th-control-plane-${next_slot}"
  env_key="CONTROL_PLANE_$(echo "$next_slot" | tr 'a-z' 'A-Z')_TAG"

  log "======== 开始蓝绿发布 control-plane（${cur_slot} -> ${next_slot}，镜像标签 ${tag}）========"
  local build_args=(
    --build-arg "BUILD_VERSION=${tag}"
  )
  [ -n "${APT_MIRROR:-}" ] && build_args+=(--build-arg "APT_MIRROR=${APT_MIRROR}")
  [ -n "${NPM_REGISTRY:-}" ] && build_args+=(--build-arg "NPM_REGISTRY=${NPM_REGISTRY}")

  docker build -f "${DEPLOY_DIR}/docker/control-plane.Dockerfile" \
    "${build_args[@]}" \
    -t "tracking-harness/control-plane:${tag}" \
    -t "tracking-harness/control-plane:latest" \
    "$SRC_DIR"

  set_env_var "$env_key" "$tag"
  load_env

  log "启动新槽位 ${next_container} ..."
  run_compose --profile "$next_slot" up -d --no-deps --force-recreate "control-plane-${next_slot}"

  if ! wait_control_plane_ready "$next_container" 90; then
    err "新槽位 ${next_container} 启动未就绪，停止失败槽位并保持旧槽位 ${cur_slot} 流量不变！"
    docker stop "$next_container" >/dev/null 2>&1 || true
    exit 1
  fi

  atomic_switch_upstream "control-plane" "$next_slot"

  if ! curl -fsS "http://127.0.0.1:${CONTROL_PLANE_PORT}/health" | grep -q "tracking-harness-control-plane"; then
    err "外部健康检查失败，立即回滚切回旧槽位 ${cur_slot}！"
    atomic_switch_upstream "control-plane" "$cur_slot"
    exit 1
  fi

  drain_and_stop_old_control_plane "$cur_slot"
  log "======== control-plane 发布成功（当前活跃槽位：${next_slot}，标签：${tag}）========"
}

deploy_frontend() {
  local svc="$1"
  local ts rev cur_slot next_slot tag env_key next_container old_container port dockerfile
  ts="$(date '+%Y%m%d-%H%M%S')"
  rev="$(git_short_rev)"
  tag="${ts}-${rev}"
  cur_slot="$(get_active_slot "$svc")"
  next_slot="$(other_slot "$cur_slot")"
  next_container="th-${svc}-${next_slot}"
  old_container="th-${svc}-${cur_slot}"
  env_key="$(echo "$svc" | tr 'a-z' 'A-Z')_$(echo "$next_slot" | tr 'a-z' 'A-Z')_TAG"
  dockerfile="${DEPLOY_DIR}/docker/${svc}.Dockerfile"
  if [ "$svc" = "admin" ]; then
    port="$ADMIN_PORT"
  else
    port="$WEB_PORT"
  fi

  log "======== 开始蓝绿发布 ${svc}（${cur_slot} -> ${next_slot}，镜像标签 ${tag}）========"
  local build_args=(
    --build-arg "CONTROL_CENTER_URL=${CONTROL_CENTER_URL}"
    --build-arg "VITE_CONTROL_CENTER_URL=${CONTROL_CENTER_URL}"
  )
  if [ "$svc" = "web" ]; then
    build_args+=(
      --build-arg "CONTROL_CENTER_PORTAL_URL=${CONTROL_PLANE_PORTAL_URL}"
      --build-arg "VITE_CONTROL_CENTER_PORTAL_URL=${CONTROL_PLANE_PORTAL_URL}"
    )
  fi
  [ -n "${NPM_REGISTRY:-}" ] && build_args+=(--build-arg "NPM_REGISTRY=${NPM_REGISTRY}")

  docker build -f "$dockerfile" \
    "${build_args[@]}" \
    -t "tracking-harness/${svc}:${tag}" \
    -t "tracking-harness/${svc}:latest" \
    "$SRC_DIR"

  set_env_var "$env_key" "$tag"
  load_env

  log "启动新槽位 ${next_container} ..."
  run_compose --profile "$next_slot" up -d --no-deps --force-recreate "${svc}-${next_slot}"

  if ! wait_frontend_ready "$next_container" 30; then
    err "新槽位 ${next_container} 未通过探活，保持旧槽位 ${cur_slot} 不变。"
    docker stop "$next_container" >/dev/null 2>&1 || true
    exit 1
  fi

  atomic_switch_upstream "$svc" "$next_slot"

  local http_code
  http_code="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:${port}/")"
  if [ "$http_code" != "200" ]; then
    err "${svc} 对外验收返回 HTTP ${http_code}，自动回滚至 ${cur_slot}！"
    atomic_switch_upstream "$svc" "$cur_slot"
    exit 1
  fi

  if container_is_running "$old_container"; then
    sleep 3
    docker stop "$old_container" >/dev/null 2>&1 || true
  fi
  log "======== ${svc} 发布成功（当前活跃槽位：${next_slot}，标签：${tag}）========"
}

trigger_sandbox_rollout_api() {
  local active_slot active_container
  active_slot="$(get_active_slot control-plane)"
  active_container="th-control-plane-${active_slot}"
  if ! container_is_running "$active_container"; then
    log "警告：未发现运行中的中控容器 ${active_container}，跳过自动触发沙箱滚动升级（新会话仍将使用新镜像）。"
    return 0
  fi
  if [ -z "$CONTROL_PLANE_OPS_TOKEN" ]; then
    log "警告：未配置 CONTROL_PLANE_OPS_TOKEN，跳过自动调用 /internal/ops/sandbox-rollout；可在中控管理台手工点击「平滑滚动升级」。"
    return 0
  fi
  log "触发活跃中控 ${active_container} 执行云端沙箱全自动零打断滚动升级..."
  local resp
  if resp="$(ops_request "$active_container" POST "/internal/ops/sandbox-rollout" "{}" 2>&1)"; then
    log "沙箱滚动升级回报：${resp}"
  else
    log "警告：调用沙箱滚动升级接口失败（${resp}），不影响线上正在工作的 Agent，可稍后重试 ./deploy.sh rollout-sandboxes。"
  fi
}

ensure_sandbox_base() {
  local force_rebuild="${1:-false}"
  local base="${SANDBOX_BASE_IMAGE:-tracking-harness/sandbox-base:bookworm}"
  if [ "$force_rebuild" != "true" ] && docker image inspect "$base" >/dev/null 2>&1; then
    log "复用沙箱基础镜像 ${base}（系统包与 Chromium 已预装，跳过重复下载）。"
    return 0
  fi

  # 若宿主机已有现成沙箱镜像且已含 Xvfb 与 Chromium，直接原地提炼洁净基础镜像（零网络下载）
  if [ "$force_rebuild" != "true" ] && docker image inspect "$SANDBOX_IMAGE" >/dev/null 2>&1; then
    if docker run --rm --entrypoint sh "$SANDBOX_IMAGE" -c \
      'command -v Xvfb >/dev/null 2>&1 && (ls -d /ms-playwright/chromium-* >/dev/null 2>&1 || ls -d /root/.cache/ms-playwright/chromium-* >/dev/null 2>&1)' \
      >/dev/null 2>&1; then
      log "======== 从现有沙箱镜像 ${SANDBOX_IMAGE} 原地提炼基础镜像 ${base}（零下载复用系统包与 Chromium）========"
      local tmp_df
      tmp_df="$(mktemp)"
      cat >"$tmp_df" <<EOF
FROM ${SANDBOX_IMAGE}
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
RUN rm -rf /app /entrypoint.sh /etc/supervisor/conf.d/tracking-harness.conf \
 && if [ ! -d /ms-playwright ] && [ -d /root/.cache/ms-playwright ]; then \
      mv /root/.cache/ms-playwright /ms-playwright; \
    fi
EOF
      docker build -f "$tmp_df" -t "$base" "$SRC_DIR/deploy"
      rm -f "$tmp_df"
      return 0
    fi
  fi

  log "======== 首次构建沙箱基础镜像 ${base}（仅此一次慢，之后发版复用）========"
  local build_args=()
  [ -n "${APT_MIRROR:-}" ] && build_args+=(--build-arg "APT_MIRROR=${APT_MIRROR}")
  [ -n "${NPM_REGISTRY:-}" ] && build_args+=(--build-arg "NPM_REGISTRY=${NPM_REGISTRY}")
  [ -n "${PIP_INDEX_URL:-}" ] && build_args+=(--build-arg "PIP_INDEX_URL=${PIP_INDEX_URL}")
  [ -n "${MAVEN_MIRROR_URL:-}" ] && build_args+=(--build-arg "MAVEN_MIRROR_URL=${MAVEN_MIRROR_URL}")
  [ -n "${PLAYWRIGHT_DOWNLOAD_HOST:-}" ] && build_args+=(--build-arg "PLAYWRIGHT_DOWNLOAD_HOST=${PLAYWRIGHT_DOWNLOAD_HOST}")
  docker build -f "${SRC_DIR}/infra/sandbox-image/base.Dockerfile" \
    "${build_args[@]}" \
    -t "$base" \
    "$SRC_DIR"
}

deploy_browser_slot() {
  local ts rev tag base
  ts="$(date '+%Y%m%d-%H%M%S')"
  rev="$(git_short_rev)"
  tag="${ts}-${rev}"
  base="${SANDBOX_BASE_IMAGE:-tracking-harness/sandbox-base:bookworm}"
  ensure_sandbox_base
  log "======== 开始构建独立弹性浏览器槽位镜像（${BROWSER_SLOT_IMAGE} / ${tag}）========"
  local build_args=(--build-arg "BROWSER_SLOT_BUILD_VERSION=${tag}" --build-arg "BROWSER_BASE=${base}")
  [ -n "${APT_MIRROR:-}" ] && build_args+=(--build-arg "APT_MIRROR=${APT_MIRROR}")
  [ -n "${NPM_REGISTRY:-}" ] && build_args+=(--build-arg "NPM_REGISTRY=${NPM_REGISTRY}")
  [ -n "${PLAYWRIGHT_DOWNLOAD_HOST:-}" ] && build_args+=(--build-arg "PLAYWRIGHT_DOWNLOAD_HOST=${PLAYWRIGHT_DOWNLOAD_HOST}")
  docker build -f "${SRC_DIR}/infra/browser-image/Dockerfile" \
    "${build_args[@]}" \
    -t "tracking-harness/browser-slot:${tag}" \
    -t "$BROWSER_SLOT_IMAGE" \
    "$SRC_DIR"
  log "======== browser-slot 镜像构建成功（标签：${tag}，进行中接管会话零打断）========"
}

deploy_sandbox() {
  local ts rev tag
  ts="$(date '+%Y%m%d-%H%M%S')"
  rev="$(git_short_rev)"
  tag="${ts}-${rev}"
  local build_args=(--build-arg "SANDBOX_BUILD_VERSION=${tag}")
  [ -n "${APT_MIRROR:-}" ] && build_args+=(--build-arg "APT_MIRROR=${APT_MIRROR}")
  [ -n "${NPM_REGISTRY:-}" ] && build_args+=(--build-arg "NPM_REGISTRY=${NPM_REGISTRY}")
  [ -n "${PIP_INDEX_URL:-}" ] && build_args+=(--build-arg "PIP_INDEX_URL=${PIP_INDEX_URL}")
  [ -n "${MAVEN_MIRROR_URL:-}" ] && build_args+=(--build-arg "MAVEN_MIRROR_URL=${MAVEN_MIRROR_URL}")
  [ -n "${PLAYWRIGHT_DOWNLOAD_HOST:-}" ] && build_args+=(--build-arg "PLAYWRIGHT_DOWNLOAD_HOST=${PLAYWRIGHT_DOWNLOAD_HOST}")

  if [ "${BROWSER_POOL_ENABLED:-false}" = "true" ]; then
    # 必须先构建 browser-slot（在旧 $SANDBOX_IMAGE 被 sandbox-lite 覆盖前完成离线提炼 sandbox-base）
    deploy_browser_slot
    log "======== 开始构建新版轻量云端执行沙箱镜像（sandbox-lite：${SANDBOX_IMAGE} / ${tag}）========"
    docker build -f "${SRC_DIR}/infra/sandbox-image/Dockerfile" \
      "${build_args[@]}" \
      -t "tracking-harness/sandbox:${tag}" \
      -t "$SANDBOX_IMAGE" \
      "$SRC_DIR"
    log "新版轻量沙箱与浏览器槽位镜像构建完成，正在以零打断模式滚动升级空闲容器（工作中的 Agent 将在空闲后自动升级）..."
  else
    # 浏览器池默认关闭时构建完整桌面兼容镜像（runtime-desktop），保持本地 Chromium 与 noVNC 100% 向后兼容
    local base="${SANDBOX_BASE_IMAGE:-tracking-harness/sandbox-base:bookworm}"
    ensure_sandbox_base
    build_args+=(--target runtime-desktop --build-arg "RUNTIME_BASE=${base}")
    log "======== 开始构建完整桌面云端沙箱镜像（runtime-desktop：${SANDBOX_IMAGE} / ${tag}，BROWSER_POOL_ENABLED!=true）========"
    docker build -f "${SRC_DIR}/infra/sandbox-image/Dockerfile" \
      "${build_args[@]}" \
      -t "tracking-harness/sandbox:${tag}" \
      -t "$SANDBOX_IMAGE" \
      "$SRC_DIR"
    log "新版桌面沙箱镜像构建完成（BROWSER_POOL_ENABLED!=true，跳过 browser-slot 构建；需单独构建请执行 deploy.sh browser-slot），正在以零打断模式滚动升级空闲容器..."
  fi
  trigger_sandbox_rollout_api
  log "======== sandbox 发布成功（镜像标签：${tag}）========"
}

cmd_rollback() {
  local svc="${1:-}"
  case "$svc" in
    control-plane|admin|web) ;;
    *) die "用法：./deploy.sh rollback <control-plane|admin|web>" ;;
  esac
  local cur_slot target_slot target_container
  cur_slot="$(get_active_slot "$svc")"
  target_slot="$(other_slot "$cur_slot")"
  target_container="th-${svc}-${target_slot}"

  log "======== 回滚 ${svc}：${cur_slot} -> ${target_slot} ========"
  run_compose --profile "$target_slot" up -d --no-deps "${svc}-${target_slot}"
  if [ "$svc" = "control-plane" ]; then
    wait_control_plane_ready "$target_container" 90 || die "回滚槽位 ${target_container} 未就绪。"
    atomic_switch_upstream "control-plane" "$target_slot"
    drain_and_stop_old_control_plane "$cur_slot"
  else
    wait_frontend_ready "$target_container" 30 || die "回滚槽位 ${target_container} 未就绪。"
    atomic_switch_upstream "$svc" "$target_slot"
    docker stop "th-${svc}-${cur_slot}" >/dev/null 2>&1 || true
  fi
  log "======== ${svc} 回滚完成（当前活跃槽位：${target_slot}）========"
}

cmd_status() {
  load_env
  ensure_state_dirs
  echo "==== Tracking Harness 蓝绿状态 ===="
  for svc in control-plane admin web; do
    local slot
    slot="$(get_active_slot "$svc")"
    printf '  %-14s active=%-6s blue=%-8s green=%-8s\n' \
      "$svc" \
      "$slot" \
      "$(container_is_running "th-${svc}-blue" && echo running || echo stopped)" \
      "$(container_is_running "th-${svc}-green" && echo running || echo stopped)"
  done
  echo "  edge           $(container_is_running th-edge && echo running || echo stopped)"
  echo "  postgres       $(container_is_running th-postgres && echo running || echo stopped)"

  local cp_slot cp_container
  cp_slot="$(get_active_slot control-plane)"
  cp_container="th-control-plane-${cp_slot}"
  if container_is_running "$cp_container" && [ -n "$CONTROL_PLANE_OPS_TOKEN" ]; then
    echo "==== 活跃中控 (${cp_container}) 实时运行态与沙箱升级汇总 ===="
    ops_request "$cp_container" GET "/internal/ops/status" || true
    echo ""
  fi
}

cmd_prune() {
  log "安全清理悬空（dangling）镜像，保留数据库、持久化卷与当前/回滚镜像..."
  docker image prune -f
}

usage() {
  cat <<'EOF'
用法：
  ./deploy.sh init                                            初始化目录并启动基础服务（postgres + edge）
  ./deploy.sh import-bundle <bundle_path>                     导入离线 git bundle 更新源码
  ./deploy.sh [--skip-pull] [--no-wait-drain] [服务...]       零中断蓝绿发布（默认发布全部四个服务：sandbox control-plane admin web）
  ./deploy.sh rollout-sandboxes                               触发云端沙箱全自动零打断滚动升级
  ./deploy.sh status                                          查看蓝绿槽位、在途任务与沙箱升级进度
  ./deploy.sh rollback <control-plane|admin|web>              零中断切回上一蓝绿槽位
  ./deploy.sh prune                                           安全清理悬空镜像
  ./deploy.sh build-sandbox-base                              重建沙箱基础镜像（改系统包或 Playwright 版本时）
EOF
}

main() {
  detect_compose
  local subcmd="${1:-}"
  case "$subcmd" in
    -h|--help|help)
      usage
      exit 0
      ;;
    status)
      cmd_status
      exit 0
      ;;
    import-bundle)
      shift
      acquire_lock
      cmd_import_bundle "$@"
      exit 0
      ;;
    rollout-sandboxes)
      acquire_lock
      load_env
      trigger_sandbox_rollout_api
      exit 0
      ;;
    rollback)
      shift
      acquire_lock
      load_env
      ensure_base_services
      cmd_rollback "$@"
      exit 0
      ;;
    prune)
      acquire_lock
      cmd_prune
      exit 0
      ;;
    build-sandbox-base)
      acquire_lock
      load_env
      docker rmi "${SANDBOX_BASE_IMAGE:-tracking-harness/sandbox-base:bookworm}" >/dev/null 2>&1 || true
      ensure_sandbox_base true
      exit 0
      ;;
    init)
      acquire_lock
      load_env
      ensure_base_services
      log "基础服务初始化完成，接下来可执行 ./deploy.sh --skip-pull 发布服务。"
      exit 0
      ;;
  esac

  acquire_lock
  load_env

  local services=()
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --skip-pull)
        SKIP_PULL=true
        ;;
      --no-wait-drain)
        NO_WAIT_DRAIN=true
        ;;
      sandbox|browser-slot|control-plane|admin|web)
        services+=("$1")
        ;;
      *)
        die "未知参数或服务名：$1（支持：sandbox browser-slot control-plane admin web）"
        ;;
    esac
    shift
  done

  if [ "${#services[@]}" -eq 0 ]; then
    # 必须先发布 control-plane（确保新中控具备存量卷属主迁移与浏览器池能力），再构建并滚动升级 sandbox
    services=(control-plane sandbox admin web)
  else
    # 若同时显式指定了 sandbox 与 control-plane，自动将 control-plane 提前，避免旧中控拉起非 root 沙箱失败
    local has_cp=false has_sb=false
    for svc in "${services[@]}"; do
      [ "$svc" = "control-plane" ] && has_cp=true
      [ "$svc" = "sandbox" ] && has_sb=true
    done
    if [ "$has_cp" = "true" ] && [ "$has_sb" = "true" ]; then
      local ordered=(control-plane)
      for svc in "${services[@]}"; do
        [ "$svc" != "control-plane" ] && ordered+=("$svc")
      done
      services=("${ordered[@]}")
    fi
  fi

  if [ "$SKIP_PULL" != "true" ] && [ -d "${SRC_DIR}/.git" ]; then
    log "拉取源码分支 ${BRANCH} ..."
    (cd "$SRC_DIR" && git pull --ff-only origin "$BRANCH")
  fi

  ensure_base_services

  for svc in "${services[@]}"; do
    case "$svc" in
      control-plane) deploy_control_plane ;;
      admin)         deploy_frontend admin ;;
      web)           deploy_frontend web ;;
      sandbox)       deploy_sandbox ;;
      browser-slot)  deploy_browser_slot ;;
    esac
  done

  log "全部完成：$(printf '%s ' "${services[@]}")"
}

main "$@"
