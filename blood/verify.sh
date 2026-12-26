#!/usr/bin/env bash
# Run local release checks from any directory. See README.md for prerequisites.
set -euo pipefail
cd "$(dirname "$0")"
export BLOOD_JOBS="${BLOOD_JOBS:-1}"
export GOMAXPROCS="${GOMAXPROCS:-1}"
export RAYON_NUM_THREADS="${RAYON_NUM_THREADS:-1}"
export UV_THREADPOOL_SIZE="${UV_THREADPOOL_SIZE:-2}"
export WRANGLER_SEND_METRICS=false

suite=${1:-all}
case "$suite" in
  all|core|package|interop|cloudflare|recovery) ;;
  *) echo "Usage: bash verify.sh [all|core|package|interop|cloudflare|recovery]" >&2; exit 2 ;;
esac
out=$(mktemp -d "${TMPDIR:-/tmp}/durable-checks.XXXXXXXX")
trap 'rm -r -- "$out"' EXIT

if [[ "$suite" = all || "$suite" = core ]]; then
  blood check
  blood lint
  blood test
  bun docs/check.ts refused quickstart
fi

if [[ "$suite" = all || "$suite" = package ]]; then
  node probes/package.mjs
fi

if [[ "$suite" = all || "$suite" = interop ]]; then
  blood build moving_from_typescript.main -o "$out/moving"
  bun docs/code/moving_from_typescript/move.ts "$out/moving"
  blood build interop.main -o "$out/workflows"
  bun probes/interop/interop.ts "$out/workflows"
  blood build interop.state.main -o "$out/state"
  bun probes/interop/state.ts "$out/state"
  blood build http_probe.server.main -o "$out/server"
  blood build http_probe.client.main -o "$out/client"
  node ../node_modules/tsx/dist/cli.mjs probes/http/interop.ts "$out/server" "$out/client"
fi

if [[ "$suite" = all || "$suite" = cloudflare ]]; then
  (cd examples/signup && npm run typecheck)
  node ../node_modules/typescript/bin/tsc -p probes --noEmit
  (cd probes/cloudflare && npm test)
  (cd examples/signup && npm run build)
fi

if [[ "$suite" = all || "$suite" = recovery ]]; then
  blood build sqlite_probe.main -o "$out/sqlite"
  THREADS="${GROUP_THREADS:-2}" WRITES=1000 bash probes/sqlite/stress.sh "$out/sqlite" 4
  THREADS="${GROUP_THREADS:-2}" WRITES=1000 FRESH=1 bash probes/sqlite/stress.sh "$out/sqlite" 4
  THREADS=1 WRITES=1000 FRESH=1 bash probes/sqlite/stress.sh "$out/sqlite" 3
  blood build worker.main -o "$out/worker"
  bash examples/worker/stop.sh "$out/worker"
  bash examples/worker/kill.sh "$out/worker" 20
  blood build isolated.main -o "$out/isolated"
  node examples/isolated/check.mjs "$out/isolated"
fi
