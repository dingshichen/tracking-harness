#!/usr/bin/env bash
set -euo pipefail

mkdir -p /workspace /data/memories /data/skills /data/browser-profile /var/log/supervisor

if [ ! -f /data/memories/AGENTS.md ]; then
  cat <<'EOF' > /data/memories/AGENTS.md
# Persistent Cloud Bot Memory
- Workspace volume: `/workspace`
- Persistent browser profile: `/data/browser-profile`
- Escalate CAPTCHA, MFA, or interactive logins to Human Takeover (`browser_request_takeover`).
EOF
fi

exec /usr/bin/supervisord -c /etc/supervisor/conf.d/tracking-harness.conf
