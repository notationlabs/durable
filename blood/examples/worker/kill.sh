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
bad=0
killed=0
for _ in $(seq "$kills"); do
  sleep 0.$((RANDOM % 9 + 1))
  o=$((RANDOM % 4))
  jobs -pr >"$dir/running"
  victim=${pids[$o]}
  if grep -qx "$victim" "$dir/running" && kill -KILL "$victim" 2>/dev/null; then
    status=0
    wait "$victim" 2>/dev/null || status=$?
    case "$status" in
      137) killed=$((killed + 1)) ;;
      0) ;;
      *) bad=1 ;;
    esac
    start "$o"
  fi
done
for o in 0 1 2 3; do wait "${pids[$o]}" || bad=1; done
ended=$(sqlite3 "$db" "SELECT count(*) FROM executions WHERE status = 'completed' AND lease_expires_at IS NULL")
labels=$(sqlite3 "$db" "
  WITH boxes(n) AS (VALUES (1), (2), (3), (4), (5))
  SELECT count(*) FROM executions e CROSS JOIN boxes b
  JOIN step_responses s ON s.execution_id = e.execution_id AND s.step_key = 'pack:' || b.n
  WHERE s.step_done = 1 AND s.step_kind = 'run' AND s.step_attempt = 0
  AND json_extract(s.step_response, '$.result') = e.execution_id || '/' || b.n")
calls=$(sqlite3 "$db" "SELECT count(*) FROM step_responses WHERE step_kind = 'run' AND step_done = 1")
claims=$(sqlite3 "$db" "SELECT sum(lease_token) FROM executions")
packed=$(cat "$dir"/*.err | grep -c '^packing')
integrity=$(sqlite3 "$db" "PRAGMA integrity_check")
echo "killed=$killed completed=$ended labels=$labels recorded_calls=$calls made_calls=$packed claims=$claims integrity=$integrity"
cat "$dir"/*.err | grep -vE '^(packing|shipped)'
[ "$bad" = 0 ] && [ "$killed" -gt 0 ] && [ "$labels" = 20 ] && [ "$ended" = 4 ] && [ "$calls" = 20 ] && [ "$integrity" = ok ] && rm -rf "$dir" && exit 0
echo "kept $dir"
exit 1
