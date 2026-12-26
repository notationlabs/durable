#!/bin/bash
# Usage: stop.sh SHIP_BINARY
# Stops the example worker with SIGTERM while it packs a box. It has to exit with 0, after
# it recorded the box, and to leave no lease. Then another process ships the order, without
# waiting for a lease and without packing a box twice.
set -u
ship=$1
dir=$(mktemp -d)
db=$dir/orders.db
"$ship" "$db" order-1 2>"$dir/first" & pid=$!
for _ in $(seq 200); do grep -q '^packing box 2' "$dir/first" && break; sleep 0.05; done
jobs -pr >"$dir/running"
sent=0
if grep -qx "$pid" "$dir/running" && kill -TERM "$pid"; then sent=1; fi
wait "$pid"
stopped=$?
recorded=$(sqlite3 "$db" "SELECT count(*) FROM step_responses WHERE step_kind = 'run' AND step_done = 1")
begun=$(grep -c '^packing' "$dir/first")
left=$(sqlite3 "$db" "SELECT status FROM executions WHERE lease_expires_at IS NULL")
"$ship" "$db" order-1 2>"$dir/second"; ended=$?
packed=$(cat "$dir/first" "$dir/second" | grep -c '^packing')
echo "signalled=$sent exit=$stopped begun=$begun recorded=$recorded status=$left then exit=$ended packed=$packed"
[ "$sent" = 1 ] && [ "$stopped" = 0 ] && [ "$begun" -ge 2 ] && [ "$begun" = "$recorded" ] && [ "$left" = suspended ] && [ $ended = 0 ] && [ "$packed" = 5 ] && rm -rf "$dir" && exit 0
echo "kept $dir"
exit 1
