import json,glob,sys,collections
def q(xs):
    if not xs: return '-'
    xs=sorted(xs); return f"med {xs[len(xs)//2]} p90 {xs[int(len(xs)*.9)]} min {xs[0]} max {xs[-1]} n={len(xs)}"
pat=sys.argv[1]; N=int(sys.argv[2])
groups=collections.defaultdict(lambda: collections.defaultdict(list))
for f in sorted(glob.glob(f'out/{pat}*.log.json')):
    rd=json.load(open(f.replace('.log','.read')))
    if len(json.load(open(f))['ev'])==0 or rd['done']!=N and N!=0: pass
    lg=json.load(open(f))['ev']
    if not lg: continue
    g=f.split('/')[-1].split('-')[0]
    if N==1 and sum(1 for e in lg if e[1]=='fetch')!=1: continue
    if N>1 and sum(1 for e in lg if e[1]=='fetch')!=N: continue
    starts=[e[0] for e in lg if e[1]=='start']; reps=[e[0] for e in lg if e[1]=='report']
    fetch=[e[0] for e in lg if e[1]=='fetch']
    for r in reps:
        nx=[s for s in starts if s>=r]
        if nx: groups[g]['report->next start'].append(nx[0]-r)
    byex=collections.defaultdict(list)
    for e in lg: byex[e[2]].append(e)
    for ex,es in byex.items():
        st=[e[0] for e in es if e[1]=='start']; calls=[e[0] for e in es if e[1] in('call','begin')]; rp=[e[0] for e in es if e[1]=='report']
        if st and calls: groups[g]['start->first call'].append(calls[0]-st[0])
        groups[g]['call->next call'] += [calls[i+1]-calls[i] for i in range(len(calls)-1)]
    if N==1 and reps: groups[g]['fetch->report (end to end)'].append(reps[-1]-fetch[0]); groups[g]['fetch->start'].append(starts[0]-fetch[0])
    if N>1 and reps: groups[g]['first fetch->last report'].append(reps[-1]-fetch[0])
    groups[g]['errors/expired'].append(sum(1 for e in lg if e[1]=='startErr' or (e[1]=='ended' and e[3]=='expired')))
for g,d in sorted(groups.items()):
    print(g)
    for k,v in d.items(): print('  ',k, q(v) if k!='errors/expired' else sum(v))
