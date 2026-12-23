import json,sys
# usage: lat.py out/<run>   (concurrency 1 runs): report -> next start, start -> first call, step gaps, fetch -> report for N=1
def q(xs):
    if not xs: return '-'
    xs=sorted(xs); return f"med {xs[len(xs)//2]} p90 {xs[int(len(xs)*.9)]} min {xs[0]} max {xs[-1]} (n={len(xs)})"
lg=json.load(open(sys.argv[1]+'.log.json'))['ev']
reports=[e[0] for e in lg if e[1]=='report']
starts=[e[0] for e in lg if e[1]=='start']
fetches=[e[0] for e in lg if e[1]=='fetch']
r2s=[]
for r in reports:
    nxt=[s for s in starts if s>=r]
    if nxt: r2s.append(nxt[0]-r)
firstcall=[];stepgap=[];byex={}
for e in lg:
    byex.setdefault(e[2],[]).append(e)
for ex,es in byex.items():
    st=[e[0] for e in es if e[1]=='start']; calls=[e[0] for e in es if e[1]=='call']
    if st and calls: firstcall.append(calls[0]-st[0])
    stepgap+= [calls[i+1]-calls[i] for i in range(len(calls)-1)]
rep=[e for e in lg if e[1]=='report']
print(sys.argv[1].split('/')[-1])
print('  report -> next start', q(r2s))
print('  start -> first call', q(firstcall))
print('  call -> next call (same delivery)', q(stepgap))
if fetches and rep: print('  first fetch -> last report', rep[-1][0]-fetches[0], ' first fetch -> first start', starts[0]-fetches[0] if starts else None)
