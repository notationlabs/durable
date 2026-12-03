#!/bin/bash
U=https://alarmprobe-min.<subdomain>.workers.dev; K=<key>
for i in $(seq 1 ${1:-8}); do
run="poolAlarm-$(date +%s)-$RANDOM"
cfg="{\"n\":100,\"conc\":10,\"mode\":\"pool\",\"steps\":4,\"startFrom\":\"alarm\",\"runId\":\"$run\"}"
curl -s -G "$U/burst" --data-urlencode "k=$K" --data-urlencode "disp=$run" --data-urlencode "cfg=$cfg" >/dev/null
sleep 22
curl -s -G "$U/status" --data-urlencode "k=$K" --data-urlencode "disp=$run" > out/$run.json
python3 - out/$run.json <<'PY'
import json,sys
d=json.load(open(sys.argv[1])); a=d.get('alog',[])
al=[x for x in a if x[0]=='alarm']; th=[x for x in a if x[0]=='throw']
r=d['reportAts']; gaps=sorted((r[i+1]-r[i],r[i]) for i in range(len(r)-1))
print(sys.argv[1].split('/')[-1],'done',d['done'],'lastDone',d['lastDone'],'alarms',len(al),'retries',sum(1 for x in al if x[2]>0),'throws',len(th),'biggest gap',gaps[-1] if gaps else None,'bornAt',d.get('bornAt'))
PY
done
