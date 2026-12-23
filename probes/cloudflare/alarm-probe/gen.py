import json
sets=[]
for kind in "PSQ":
    for mode in ["base","alarm","alarmfetch","once"]:
        sets.append(dict(name=f"{kind}_{mode}",kind=kind,mode=mode,conc=10))
        sets.append(dict(name=f"{kind}1_{mode}",kind=kind,mode=mode,conc=1))
lines=['import { dispatcherClass, deliveryObjectClass, entrypointClass, consumeQueue, handler } from "./core.js";',
       'export { Marks, Relay } from "./core.js";']
dos=[];svcs=[];classes=[]
for s in sets:
    n=s['name']
    lines.append(f'export const D_{n} = dispatcherClass({json.dumps(s)});')
    dos.append(f"D_{n}"); classes.append(f"D_{n}")
    if s['kind']=="P":
        lines.append(f'export const W_{n} = deliveryObjectClass({json.dumps(s)});')
        dos.append(f"W_{n}"); classes.append(f"W_{n}")
    if s['kind']=="S":
        lines.append(f'export const E_{n} = entrypointClass({json.dumps(s)});')
        svcs.append(f"E_{n}")
lines.append('export default { fetch: handler.fetch, queue: consumeQueue };')
open('w/worker.js','w').write("\n".join(lines)+"\n")
cfg={"name":"alarmprobe","main":"worker.js","compatibility_date":"2026-10-15","compatibility_flags":["nodejs_compat"],
 "workers_dev":True,"observability":{"enabled":True},"vars":{"KEY":"<key>"},
 "durable_objects":{"bindings":[{"name":c,"class_name":c} for c in dos]+[{"name":"MARKS","class_name":"Marks"},{"name":"RELAY","class_name":"Relay"}]},
 "services":[{"binding":e,"service":"alarmprobe","entrypoint":e} for e in svcs],
 "queues":{"producers":[{"binding":"QUEUE","queue":"alarmprobe-deliveries"}],
           "consumers":[{"queue":"alarmprobe-deliveries","max_batch_size":10,"max_batch_timeout":0}]},
 "migrations":[{"tag":"v1","new_sqlite_classes":[c for c in classes if "once" not in c]+["Marks","Relay"]},{"tag":"v2","new_sqlite_classes":[c for c in classes if "once" in c]}]}
open('w/wrangler.jsonc','w').write(json.dumps(cfg,indent=1))
