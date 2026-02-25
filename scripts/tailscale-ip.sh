#!/usr/bin/env bash
set -euo pipefail

# Prints the primary Tailscale IPv4 address.

if command -v tailscale >/dev/null 2>&1; then
  TSIP=$(tailscale ip -4 2>/dev/null | head -n1 || true)
  if [[ -n "${TSIP}" ]]; then
    echo "${TSIP}"; exit 0
  fi
fi

# Fallback: read from interface
if ip -4 addr show dev tailscale0 >/dev/null 2>&1; then
  ip -4 addr show dev tailscale0 | awk '/inet /{print $2}' | cut -d/ -f1 | head -n1
  exit 0
fi

echo "ERROR: could not determine Tailscale IP (is tailscale running?)" >&2
exit 1
