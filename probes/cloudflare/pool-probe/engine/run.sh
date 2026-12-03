#!/bin/bash
# usage: run.sh mode seconds
U=https://poolprobe-engine.<subdomain>.workers.dev; K=<key>
mode=$1; secs=${2:-75}
run="$mode-$(date +%s)-$RANDOM"
curl -s "$U/burst?k=$K&mode=$mode&run=$run&n=${N:-100}${EXTRA}"; echo " $run"
start=$(date +%s)
while :; do
  sleep 3
  r=$(curl -s "$U/read?k=$K&run=$run")
  done_=$(echo "$r" | python3 -c "import json,sys;print(json.load(sys.stdin)['done'])")
  el=$(( $(date +%s) - start ))
  if [ "$done_" = "${N:-100}" ] || [ $el -ge $secs ]; then break; fi
done
echo "$r" > out/$run.json
echo "$r" | python3 -c "
import json,sys;d=json.load(sys.stdin);m=d['marks']
gaps=[(m[i+1]-m[i],m[i]) for i in range(len(m)-1)]
big=max(gaps) if gaps else None
print('$run','done',d['done'],'dups',d['dups'],'last ms',m[-1] if m else None,'biggest gap ms (gap, at)',big)"
