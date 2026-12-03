#!/bin/bash
# usage: run.sh set [timeoutSeconds]   env: N (default 100), RELAY (default 1)
U=https://alarmprobe.<subdomain>.workers.dev; K=<key>
set=$1; secs=${2:-100}; n=${N:-100}; relay=${RELAY:-1}
run="$set-$(date +%s)-$RANDOM"
r=""; [ "$relay" = "1" ] && r="&relay=1"
curl -s "$U/burst?k=$K&set=$set&run=$run&n=$n$r" > /dev/null
start=$(date +%s)
while :; do
  sleep 2
  d=$(curl -s "$U/read?k=$K&set=$set&run=$run" | python3 -c "import json,sys;print(json.load(sys.stdin)['done'])")
  el=$(( $(date +%s) - start ))
  if [ "$d" = "$n" ] || [ $el -ge $secs ]; then break; fi
done
sleep 1
curl -s "$U/read?k=$K&set=$set&run=$run" > out/$run.read.json
curl -s "$U/log?k=$K&set=$set&run=$run" > out/$run.log.json
python3 analyze.py out/$run
