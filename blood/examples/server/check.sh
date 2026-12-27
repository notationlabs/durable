#!/bin/bash
# Usage: check.sh SERVER_BINARY [PORT]
# Starts a workflow over HTTP, kills the server while the workflow waits, approves the
# expense from another process, and gets the result over HTTP from a new server. Then it
# cancels another expense over HTTP while it waits, and stops the server with SIGTERM.
set -u
server=$1
port=${2:-18473}
dir=$(mktemp -d)
db=$dir/app.db
call() { curl -s --max-time 20 "localhost:$port/durable/$1" -H 'content-type: application/json' -d "$2"; }
start() {
  "$server" "$db" serve "$port" 2>>"$dir/log" & pid=$!
  for _ in $(seq 100); do call poll '{"executionId":"7"}' >/dev/null && return; sleep 0.2; done
  echo "the server didn't start"; cat "$dir/log"; exit 1
}
start
call trigger '{"executionId":"7","workflowId":"expense","params":{"id":"7","email":"ada@example.com"}}'; echo
for _ in $(seq 100); do call poll '{"executionId":"7"}' | grep -q suspended && break; sleep 0.2; done
call poll '{"executionId":"7"}'; echo
kill -9 $pid; wait $pid 2>/dev/null
"$server" "$db" approve 7 || exit 1
start
for _ in $(seq 10); do
  ended=$(call wait '{"executionId":"7"}')
  echo "$ended" | grep -q timed-out || break
done
echo "$ended"
call trigger '{"executionId":"8","workflowId":"expense","params":{"id":"8","email":"bo@example.com"}}' >/dev/null
for _ in $(seq 100); do call poll '{"executionId":"8"}' | grep -q suspended && break; sleep 0.2; done
call cancel '{"executionId":"8","reason":"a mistake"}'; echo
for _ in $(seq 10); do
  cancelled=$(call wait '{"executionId":"8"}')
  echo "$cancelled" | grep -q timed-out || break
done
echo "$cancelled"
kill -TERM $pid; wait $pid; stopped=$?
echo "stopped with $stopped"
grep '^email' "$dir/log"
[ $stopped = 0 ] && echo "$ended" | grep -q '"completed"' && echo "$cancelled" | grep -q '"cancelled"' && [ "$(grep -c '^email' "$dir/log")" = 1 ] && rm -rf "$dir" && exit 0
echo "kept $dir"
exit 1
