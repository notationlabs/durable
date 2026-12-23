import json,subprocess,sys,time,collections
# usage: tq.py service minutes needle
svc,mins,needle=sys.argv[1],int(sys.argv[2]),sys.argv[3]
now=int(time.time()*1000)
body={"queryId":"adhoc","timeframe":{"from":now-mins*60000,"to":now},"view":"events","limit":2000,
 "parameters":{"needle":{"value":needle},"filters":[{"key":"$metadata.service","operation":"eq","type":"string","value":svc}]}}
out=subprocess.run(["cf","observability","telemetry","query","--body",json.dumps(body)],capture_output=True,text=True).stdout
d=json.loads(out); r=d.get('result',d); ev=r['events']['events']
c=collections.Counter()
for e in ev:
    m=e['source'].get('message') if isinstance(e['source'],dict) else str(e['source'])
    m=str(m)
    key=(e['$workers'].get('entrypoint'), e['$workers'].get('eventType'), m.split(' ')[0:6].__str__(), 'depth' in m)
    c[key]+=1
print('events',len(ev))
for k,v in c.most_common(): print(v,k)
