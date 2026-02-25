#!/usr/bin/env bash
set -euo pipefail

# allocate-port.sh <start> <end>
# Finds the first free TCP port on localhost in the given range.

START="${1:-41000}"
END="${2:-41999}"

for ((p=START; p<=END; p++)); do
  if ss -ltn "sport = :$p" | tail -n +2 | grep -q .; then
    continue
  fi
  echo "$p"
  exit 0
done

echo "ERROR: no free ports in range ${START}-${END}" >&2
exit 1
