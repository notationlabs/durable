#!/bin/bash
# Usage: kill.sh SHIP_BINARY [KILLS]
# Ships four orders with four processes on the same file, and kills processes at
# random. A killed process is started again. Then sqlite3 checks what was recorded.
set -u
ship=$1
kills=${2:-12}
dir=$(mktemp -d)
db=$dir/orders.db
pids=()
start() { "$ship" "$db" "order-$1" 2>>"$dir/$1.err" & pids[$1]=$!; }
for o in 0 1 2 3; do start $o; done
for _ in $(seq "$kills"); do
  sleep 0.$((RANDOM % 9 + 1))
  o=$((RANDOM % 4))
  if kill -9 "${pids[$o]}" 2>/dev/null; then
    wait "${pids[$o]}" 2>/dev/null
    start $o
  fi
done
bad=0
for o in 0 1 2 3; do wait "${pids[$o]}" || bad=1; done
ended=$(sqlite3 "$db" "SELECT count(*) FROM executions WHERE status = 'completed'")
calls=$(sqlite3 "$db" "SELECT count(*) FROM step_responses WHERE step_kind = 'run' AND step_done = 1")
claims=$(sqlite3 "$db" "SELECT sum(lease_token) FROM executions")
packed=$(cat "$dir"/*.err | grep -c '^packing')
integrity=$(sqlite3 "$db" "PRAGMA integrity_check")
echo "completed=$ended recorded_calls=$calls made_calls=$packed claims=$claims integrity=$integrity"
cat "$dir"/*.err | grep -vE '^(packing|shipped)'
[ $bad = 0 ] && [ "$ended" = 4 ] && [ "$calls" = 20 ] && [ "$integrity" = ok ] && rm -rf "$dir" && exit 0
echo "kept $dir"
exit 1
