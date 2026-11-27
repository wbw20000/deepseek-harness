#!/bin/bash
set -euo pipefail
cd /opt/dsh-remote-codex
compose=(docker compose -f compose.yaml -f bridge.compose.yaml -f codex.compose.yaml)
"${compose[@]}" up -d codex-proxy relay codex >&2
if [ -t 0 ] && [ -t 1 ]; then
  exec "${compose[@]}" exec codex /opt/codex/bin/codex "$@"
fi
exec "${compose[@]}" exec -T codex /opt/codex/bin/codex "$@"
