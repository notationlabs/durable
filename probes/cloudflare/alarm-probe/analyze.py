import json,sys,collections,statistics as st
b=sys.argv[1]
rd=json.load(open(b+'.read.json')); lg=json.load(open(b+'.log.json'))
ev=lg['ev']; t0=rd['t0']
m=rd['marks']
gaps=sorted(((m[i+1]-m[i]),m[i]) for i in range(len(m)-1))
c=collections.Counter(e[1] for e in ev)
ended=collections.Counter(e[3] for e in ev if e[1]=='ended')
errs=collections.Counter(('depth' if 'depth' in (e[3] or '') else (e[3] or '')[:60]) for e in ev if e[1]=='startErr')
setA=[e for e in ev if e[1]=='setAlarm']
fromDel=sum(1 for e in setA if e[3]==0)
late=[e[2] for e in ev if e[1]=='alarmBegin' and e[2] is not None]
# alarm handler durations
dur=[];open_=None
for e in ev:
    if e[1]=='alarmBegin': open_=e[0]
    if e[1]=='alarmEnd' and open_ is not None: dur.append(e[0]-open_); open_=None
def q(xs):
    if not xs: return '-'
    xs=sorted(xs); return f"med {xs[len(xs)//2]} p90 {xs[int(len(xs)*.9)]} max {xs[-1]}"
starts=c['start']
print(f"{b.split('/')[-1]}: done {rd['done']} dups {rd['dups']} last {m[-1] if m else None} ms, biggest gap {gaps[-1] if gaps else None}")
print(f"  starts {starts} startOk {c['startOk']} startErr {dict(errs)} reports {c['report']} ended {dict(ended)} calls {c['call']} begins {c['begin']}")
print(f"  setAlarm {len(setA)} (in delivery calls {fromDel}) delAlarm {c['delAlarm']} alarms {c['alarmBegin']} per-start {len(setA)/max(starts,1):.2f}")
print(f"  alarm lateness ms {q(late)}; handler ms {q(dur)}")
