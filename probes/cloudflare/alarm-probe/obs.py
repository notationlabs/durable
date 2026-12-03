import json,subprocess,sys,collections
# usage: obs.py from_ms to_ms needle  -> prints counts of messages containing needle in service alarmprobe
f,t,needle=int(sys.argv[1]),int(sys.argv[2]),sys.argv[3]
body={"queryId":"adhoc","timeframe":{"from":f,"to":t},"view":"events","limit":2000,
 "parameters":{"needle":{"value":needle},"filters":[{"key":"$metadata.service","operation":"eq","type":"string","value":"alarmprobe"}]}}
out=subprocess.run(["cf","observability","telemetry","query","--body",json.dumps(body)],capture_output=True,text=True)
try: d=json.loads(out.stdout)
except Exception: print(out.stdout[:500],out.stderr[:500]); sys.exit(1)
r=d.get('result',d); ev=r['events']['events']
c=collections.Counter()
for e in ev:
    m=e['source'].get('message') if isinstance(e['source'],dict) else str(e['source'])
    m=str(m)
    c[(e['$workers'].get('entrypoint'), ' '.join(m.split(' ')[:5]), 'depth' in m)]+=1
print('events',len(ev))
for k,v in c.most_common(): print(v,k)
if len(sys.argv)>4:
    for e in ev[:int(sys.argv[4])]: print(json.dumps(e)[:1500])
