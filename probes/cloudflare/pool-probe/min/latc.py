import json, subprocess, time, sys
U="https://poolprobe-min.<subdomain>.workers.dev"; K="<key>"
def lat(name, wait="waitUntil"):
    out=subprocess.run(['curl','-s','--max-time','30',f"{U}/lat?k={K}&disp=latd&name={name}&wait={wait}"],capture_output=True,text=True).stdout
    return json.loads(out)
N=30; gap=float(sys.argv[1]); label=sys.argv[2]; wait=sys.argv[3] if len(sys.argv)>3 else "waitUntil"
tag=f"C{int(time.time())}"
names=[f"{tag}/o{i}" for i in range(N)]
lat(f"{tag}/warm", wait)
last={}
first=[]
for n in names: first.append(lat(n, wait)); last[n]=time.time()
time.sleep(gap)
res=[]
for n in names:
    idle=time.time()-last[n]; r=lat(n, wait); r['idle']=round(idle,1); res.append(r)
json.dump({"first":first,"again":res}, open(f"out/latc-{label}-{tag}.json","w"), indent=1)
def q(xs,p): xs=sorted(xs); return xs[min(len(xs)-1,int(round(p*(len(xs)-1))))]
for nm,v in (("new",first),(label,res)):
    for f in ("startMs","firstMs","entryMs"):
        xs=[r[f] for r in v if r.get(f) is not None]
        print(nm,f,'median',q(xs,0.5),'p90',q(xs,0.9),'n',len(xs))
    print(nm,'constructed',sum(1 for r in v if r.get('constructed')),'idle range',min(r.get('idle',0) for r in v),max(r.get('idle',0) for r in v))
