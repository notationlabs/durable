import json, subprocess, time, random, sys
U="https://poolprobe-min.<subdomain>.workers.dev"; K="<key>"
def lat(name):
    out=subprocess.run(['curl','-s','--max-time','30',f"{U}/lat?k={K}&disp=latd&name={name}"],capture_output=True,text=True).stdout
    return json.loads(out)
N=int(sys.argv[1]) if len(sys.argv)>1 else 30
tag=f"L{int(time.time())}"
names=[f"{tag}/o{i}" for i in range(N)]
res={"a":[], "b":[], "c":[], "d":[]}
lat(f"{tag}/warm")
last={}
for n in names:
    r=lat(n); res["a"].append(r)
    time.sleep(0.8)
    r=lat(n); res["b"].append(r); last[n]=time.time()
    print('a/b', res["a"][-1], r, flush=True)
time.sleep(20)
for n in names:
    idle=time.time()-last[n]
    r=lat(n); r['idle']=round(idle,1); res["c"].append(r); last[n]=time.time()
    print('c', r, flush=True)
time.sleep(180)
for n in names:
    idle=time.time()-last[n]
    r=lat(n); r['idle']=round(idle,1); res["d"].append(r)
    print('d', r, flush=True)
json.dump(res, open(f"out/lat-{tag}.json","w"), indent=1)
def q(xs,p): xs=sorted(xs); return xs[min(len(xs)-1,int(round(p*(len(xs)-1))))]
for k,v in res.items():
    for f in ("startMs","firstMs","entryMs"):
        xs=[r[f] for r in v if r.get(f) is not None]
        print(k,f,'median',q(xs,0.5),'p90',q(xs,0.9),'n',len(xs))
    print(k,'constructed',sum(1 for r in v if r.get('constructed')),'of',len(v))
