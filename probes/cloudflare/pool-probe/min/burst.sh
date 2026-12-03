#!/bin/bash
# usage: burst.sh <label> '<cfg json without runId>' [waitSeconds]
U=https://poolprobe-min.<subdomain>.workers.dev; K=<key>
label=$1; cfg=$2; wait=${3:-20}
run="$label-$(date +%s)-$RANDOM"
full=$(echo "$cfg" | python3 -c "import json,sys;c=json.load(sys.stdin);c['runId']='$run';print(json.dumps(c))")
curl -s -G "$U/burst" --data-urlencode "k=$K" --data-urlencode "disp=$run" --data-urlencode "cfg=$full"; echo
sleep $wait
curl -s -G "$U/status" --data-urlencode "k=$K" --data-urlencode "disp=$run" > out/$run.json
python3 - out/$run.json <<'PY'
import json,sys,statistics as s
d=json.load(open(sys.argv[1]))
sm=sorted(x for x in d['startMs'] if x is not None)
print(sys.argv[1].split('/')[-1], 'started',d['started'],'done',d['done'],'left',d['left'],'lastDone',d['lastDone'],'open',len(d['open']),
  'startMs med',sm[len(sm)//2] if sm else None)
for o in d['open'][:12]: print('  open',o)
PY
