#!/bin/bash
# Usage: stress.sh PROBE_BINARY [ROUNDS]
# In each round, several workers open a new file at the same moment and write to
# it. Some are killed with SIGKILL and replaced. Then sqlite3 checks the file.
set -u
probe=$1
rounds=${2:-5}
writes=${WRITES:-300}
bad=0
for round in $(seq "$rounds"); do
  dir=$(mktemp -d)
  db=$dir/test.db
  # FRESH=1 leaves the creation of the file to the workers.
  [ -n "${FRESH:-}" ] || "$probe" "$db" first 1 >"$dir/first.out"
  pids=()
  for w in 1 2 3 4; do
    "$probe" "$db" "w$w" "$writes" >"$dir/w$w.out" 2>"$dir/w$w.err" &
    pids+=($!)
  done
  killed=0
  for k in 1 2 3 4 5 6; do
    sleep 0.$((RANDOM % 4 + 1))
    victim=${pids[$((RANDOM % 2))]}
    if kill -9 "$victim" 2>/dev/null; then
      killed=$((killed + 1))
      "$probe" "$db" "k$k" 50 >"$dir/k$k.out" 2>"$dir/k$k.err" &
      pids+=($!)
    fi
  done
  wait 2>/dev/null
  integrity=$(sqlite3 "$db" "PRAGMA integrity_check")
  n=$(sqlite3 "$db" "SELECT n FROM counter")
  rows=$(sqlite3 "$db" "SELECT count(*) FROM log")
  max=$(sqlite3 "$db" "SELECT max(n) FROM log")
  # Every write that a worker saw commit has to be in the file.
  acked=$(cat "$dir"/*.out | grep -cE '^[0-9]+$')
  distinct=$(cat "$dir"/*.out | grep -E '^[0-9]+$' | sort -n | uniq | wc -l | tr -d ' ')
  missing=$(comm -23 <(cat "$dir"/*.out | grep -E '^[0-9]+$' | sort -u) <(sqlite3 "$db" "SELECT n FROM log" | sort -u) | wc -l | tr -d ' ')
  errors=$(cat "$dir"/*.err | sort | uniq -c | tr '\n' ';')
  verdict=ok
  # Without rows, every worker failed.
  if [ -z "$n" ] || [ "$integrity" != ok ] || [ "$n" != "$rows" ] || [ "$n" != "$max" ] || [ "$acked" != "$distinct" ] || [ "$missing" != 0 ]; then
    verdict=BROKEN
    bad=1
  fi
  echo "round $round: $verdict integrity=$integrity counter=$n rows=$rows acked=$acked missing=$missing killed=$killed errors=[$errors]"
  [ "$verdict" = ok ] && rm -rf "$dir" || echo "  kept $dir"
done
exit $bad
