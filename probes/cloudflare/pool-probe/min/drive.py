import subprocess, json, sys, time, random, urllib.request, urllib.parse
U="https://poolprobe-min.<subdomain>.workers.dev"; K="<key>"
def get(path, **q):
    q['k']=K
    out=subprocess.run(['curl','-s','--max-time','60',U+path+'?'+urllib.parse.urlencode(q)],capture_output=True,text=True).stdout
    return json.loads(out)
def burst(label, cfg, wait=15, inspect=True):
    run=f"{label}-{int(time.time())}-{random.randint(0,9999)}"
    cfg=dict(cfg, runId=run)
    get("/burst", disp=run, cfg=json.dumps(cfg))
    time.sleep(wait)
    st=get("/status", disp=run)
    st['inspect']={}
    if inspect:
        for o in st['open'][:3]:
            st['inspect'][o['name']]=get("/inspect", name=o['name'])
    json.dump(st, open(f"out/{run}.json","w"), indent=1)
    sm=sorted(st['startMs'])
    print(run, 'started',st['started'],'done',st['done'],'open',len(st['open']),'lastDone',st['lastDone'],'startMs med',sm[len(sm)//2] if sm else None, flush=True)
    return st
if __name__=="__main__":
    label=sys.argv[1]; cfg=json.loads(sys.argv[2]); wait=float(sys.argv[3]) if len(sys.argv)>3 else 15
    st=burst(label,cfg,wait)
    for o in st['open'][:4]: print('  open',o)
    for k,v in st['inspect'].items(): print('  inspect',k,json.dumps(v)[:600])
