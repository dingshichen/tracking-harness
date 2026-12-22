#!/usr/bin/env bash
# 云端沙箱启动入口：
# - 轻量模式或 SANDBOX_ENABLE_DESKTOP=false 时直接以 exec 拉起 Node 守护进程（零 X11/VNC 常驻开销，PID 1 直收 SIGTERM 优雅排空）；
# - 若因旧编排以 root 启动且非桌面模式，自动修复 /workspace 与 /data 属主并降权为非特权用户 harness (10001:10001)；
# - 仅在兼容桌面模式且镜像内置 supervisord/Xvfb 时启动完整图形栈。
# 作者: ding.shichen
set -euo pipefail

ENABLE_DESKTOP="${SANDBOX_ENABLE_DESKTOP:-false}"
HARNESS_HOST="${HARNESS_SERVER_HOST:-0.0.0.0}"
HARNESS_PORT="${HARNESS_SERVER_PORT:-14310}"
WORKSPACE_DIR="${SANDBOX_WORKSPACE_DIR:-/workspace}"
DATA_DIR="${SANDBOX_DATA_DIR:-/data}"
DB_PATH="${SANDBOX_DB_PATH:-${DATA_DIR}/harness.db}"

# 兜底兼容：若以 root 身份拉起非桌面镜像，先修正存量卷（含子目录与 SQLite WAL）属主再降权到 harness (10001:10001)
if [ "$(id -u)" = "0" ] && [ "$ENABLE_DESKTOP" != "true" ] && id harness >/dev/null 2>&1 && command -v setpriv >/dev/null 2>&1; then
  mkdir -p "$WORKSPACE_DIR" "$(dirname "$DB_PATH")" "$DATA_DIR/memories" "$DATA_DIR/skills"
  need_chown=0
  for p in "$WORKSPACE_DIR" "$DATA_DIR" "$DB_PATH" "${DB_PATH}-wal" "${DB_PATH}-shm" "$DATA_DIR/memories" "$DATA_DIR/skills" "$DATA_DIR/memories/AGENTS.md"; do
    if [ -e "$p" ] && [ "$(stat -c %u "$p" 2>/dev/null || echo 0)" != "10001" ]; then
      need_chown=1
      break
    fi
  done
  if [ "$need_chown" = "0" ] && [ -n "$(find "$WORKSPACE_DIR" "$DATA_DIR" ! -user 10001 -print -quit 2>/dev/null)" ]; then
    need_chown=1
  fi
  if [ "$need_chown" = "1" ]; then
    chown -hR 10001:10001 "$WORKSPACE_DIR" "$DATA_DIR"
  fi
  exec setpriv --reuid=10001 --regid=10001 --init-groups -- /entrypoint.sh
fi

if [ ! -w "$WORKSPACE_DIR" ] || [ ! -w "$DATA_DIR" ]; then
  echo "[sandbox-entrypoint] 致命错误：当前用户 $(id -u):$(id -g) 对 $WORKSPACE_DIR 或 $DATA_DIR 无写权限，请先完成存量卷属主迁移（10001:10001）。" >&2
  exit 1
fi

# 按需应用运行态包管理镜像源覆盖（SANDBOX_NPM_REGISTRY / SANDBOX_PIP_INDEX_URL / SANDBOX_MAVEN_MIRROR_URL）
if [ -x /usr/local/bin/configure-mirrors.sh ] \
  && { [ -n "${SANDBOX_NPM_REGISTRY:-}" ] || [ -n "${SANDBOX_PIP_INDEX_URL:-}" ] || [ -n "${SANDBOX_MAVEN_MIRROR_URL:-}" ]; }; then
  /usr/local/bin/configure-mirrors.sh --user || true
fi

mkdir -p "$WORKSPACE_DIR" "$(dirname "$DB_PATH")" "$DATA_DIR/memories" "$DATA_DIR/skills"

if [ ! -f "$DATA_DIR/memories/AGENTS.md" ]; then
  cat <<'EOF' > "$DATA_DIR/memories/AGENTS.md"
# Persistent Cloud Agent Memory
- Workspace volume: `/workspace`
- Escalate CAPTCHA, MFA, or interactive logins to Human Takeover (`browser_request_takeover`).
EOF
fi

if [ "$ENABLE_DESKTOP" = "true" ] && command -v supervisord >/dev/null 2>&1 && command -v Xvfb >/dev/null 2>&1 && [ -f /etc/supervisor/conf.d/tracking-harness.conf ]; then
  mkdir -p /var/log/supervisor "$DATA_DIR/browser-profile"
  exec /usr/bin/supervisord -c /etc/supervisor/conf.d/tracking-harness.conf
fi

cd "$WORKSPACE_DIR"
exec node /app/packages/harness-server/dist/bin/daemon.js \
  --mode sandbox \
  --host "$HARNESS_HOST" \
  --port "$HARNESS_PORT" \
  --workspace "$WORKSPACE_DIR" \
  --db "$DB_PATH"
