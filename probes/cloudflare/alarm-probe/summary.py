import json,glob,collections,sys
N=int(sys.argv[1])
rows=collections.defaultdict(list)
for f in sorted(glob.glob('out/*.log.json')):
    g=f.split('/')[-1].split('-')[0]
    if g.startswith(('P1','S1','Q1')): continue
    rd=json.load(open(f.replace('.log','.read')))
    if 't0' not in rd: continue
    lg=json.load(open(f))['ev']
    n=sum(1 for e in lg if e[1]=='fetch')
    if rd['done']+0==0: continue
    if n not in (N,0) and not (g.endswith('base') and n<N): pass
    # use marks count to decide the run size
    if len(rd['marks'])!=N: continue
    exp=sum(1 for e in lg if e[1]=='ended' and e[3]=='expired'); se=sum(1 for e in lg if e[1]=='startErr')
    rows[g].append((round(rd['marks'][-1]/1000,1),exp,se))
for g,v in sorted(rows.items()):
    print(f"{g:14} runs {len(v)}  last mark s {[x[0] for x in v]}  expired {[x[1] for x in v]}  startErr {[x[2] for x in v]}")
