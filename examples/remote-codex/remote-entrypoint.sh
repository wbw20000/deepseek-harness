#!/bin/bash
set -euo pipefail
umask 077
socat TCP4-LISTEN:3128,bind=127.0.0.1,reuseaddr,fork UNIX-CONNECT:/run/egress/proxy.sock &
egress_pid=$!
socat TCP4-LISTEN:7677,bind=127.0.0.1,reuseaddr,fork UNIX-CONNECT:/run/project-sockets/files.sock &
project_pid=$!
sleep infinity &
idle_pid=$!
cleanup() {
  kill "$egress_pid" "$project_pid" "$idle_pid" 2>/dev/null || true
  wait "$egress_pid" "$project_pid" "$idle_pid" 2>/dev/null || true
}
trap cleanup EXIT
trap 'exit 0' TERM INT
wait -n "$egress_pid" "$project_pid" "$idle_pid"
