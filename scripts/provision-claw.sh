#!/usr/bin/env bash
set -euo pipefail

# provision-claw.sh <id> <port> <tailscale_ip>
# Creates dirs + env/config placeholders for a HostedClaw.

ID="${1:-}"
PORT="${2:-}"
TS_IP="${3:-}"

if [[ -z "$ID" || -z "$PORT" || -z "$TS_IP" ]]; then
  echo "usage: $0 <id> <port> <tailscale_ip>" >&2
  exit 2
fi

BASE="/srv/hostedclaws/claws/${ID}"

mkdir -p "${BASE}/workspace"
chown -R openclaw:openclaw "/srv/hostedclaws" || true

cat > "${BASE}/env" <<EOF
# HostedClaws env for ${ID}
CLAW_ID=${ID}
CLAW_PORT=${PORT}
CLAW_BIND_IP=${TS_IP}
EOF

# Optional: config placeholder if you decide to use --config
cat > "${BASE}/config.json" <<EOF
{
  "clawId": "${ID}",
  "bindIp": "${TS_IP}",
  "port": ${PORT},
  "workspace": "${BASE}/workspace"
}
EOF

echo "Provisioned ${BASE}"
