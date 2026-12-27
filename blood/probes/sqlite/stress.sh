#!/bin/bash
# Usage: THREADS=4 stress.sh PROBE_BINARY [ROUNDS]
# Every process has one connection. Its threads can share an SQLite commit.
set -eu -o pipefail
export LC_ALL=C
probe=$1
rounds=${2:-5}
writes=${WRITES:-300}
threads=${THREADS:-1}
bad=0
total_killed=0
for round in $(seq "$rounds"); do
  dir=$(mktemp -d)
  db=$dir/test.db
  if [ -z "${FRESH:-}" ]; then
    "$probe" "$db" first 1 >"$dir/first.out"
  fi
  pids=()
  for w in 1 2 3 4; do
    "$probe" "$db" "w$w" "$writes" "$threads" >"$dir/w$w.out" 2>"$dir/w$w.err" &
    pids+=($!)
  done
  killed=0
  failed=0
  for k in 1 2 3 4 5 6; do
    sleep 0.$((RANDOM % 4 + 1))
    index=$((RANDOM % 2))
    victim=${pids[$index]}
    jobs -pr >"$dir/running"
    if grep -qx "$victim" "$dir/running" && kill -KILL "$victim" 2>/dev/null; then
      status=0
      wait "$victim" 2>/dev/null || status=$?
      if [ "$status" = 137 ]; then
        killed=$((killed + 1))
      elif [ "$status" != 0 ]; then
        failed=$((failed + 1))
      fi
      "$probe" "$db" "k$k" 50 "$threads" >"$dir/k$k.out" 2>"$dir/k$k.err" &
      pids[$index]=$!
    fi
  done
  for pid in "${pids[@]}"; do
    wait "$pid" || failed=$((failed + 1))
  done

  total_killed=$((total_killed + killed))
  integrity=$(sqlite3 "$db" "PRAGMA integrity_check")
  n=$(sqlite3 "$db" "SELECT n FROM counter")
  rows=$(sqlite3 "$db" "SELECT count(*) FROM log")
  max=$(sqlite3 "$db" "SELECT max(n) FROM log")
  cat "$dir"/*.out | sort >"$dir/acked"
  sqlite3 "$db" "SELECT n,worker,seq FROM log" | sort >"$dir/saved"
  acked=$(wc -l <"$dir/acked" | tr -d ' ')
  distinct=$(cut -d '|' -f1 "$dir/acked" | sort -u | wc -l | tr -d ' ')
  missing=$(comm -23 "$dir/acked" "$dir/saved" | wc -l | tr -d ' ')
  errors=$(cat "$dir"/*.err | sort | uniq -c | tr '\n' ';')
  verdict=ok
  # Uninterrupted writers must each acknowledge their own complete sequence.
  for worker in w3 w4; do
    if ! awk -F'|' -v count="$writes" -v id="$worker" '
      $2 == id { if ($3 < 0 || $3 >= count || seen[$3]++) exit 1; n++ }
      END { if (n != count) exit 1 }
    ' "$dir/acked"; then
      verdict=BROKEN
      bad=1
    fi
  done
  if [ "$failed" != 0 ] || [ -z "$n" ] || [ "$integrity" != ok ] || [ "$n" != "$rows" ] || [ "$n" != "$max" ] || [ "$acked" -lt "$((2 * writes))" ] || [ "$acked" != "$distinct" ] || [ "$missing" != 0 ]; then
    verdict=BROKEN
    bad=1
  fi
  echo "round $round: $verdict threads=$threads integrity=$integrity counter=$n rows=$rows acked=$acked missing=$missing killed=$killed failed=$failed errors=[$errors]"
  if [ "$verdict" = ok ]; then
    rm -rf "$dir"
  else
    echo "  kept $dir"
  fi
done
if [ "$total_killed" -eq 0 ]; then
  echo "No writer was killed. Increase WRITES for this machine." >&2
  exit 1
fi
exit "$bad"
