import json,sys
# usage: tl.py out/<run> [from_ms] [to_ms] : prints alarm/start/report timeline relative to first fetch
lg=json.load(open(sys.argv[1]+'.log.json'))['ev']
t0=lg[0][0]
lo=int(sys.argv[2]) if len(sys.argv)>2 else 0; hi=int(sys.argv[3]) if len(sys.argv)>3 else 10**9
buf=[]
def flush():
    if buf: print('   ', ' '.join(buf)); buf.clear()
for e in lg:
    t=e[0]-t0
    if not lo<=t<=hi: continue
    k=e[1]
    if k in('setAlarm','delAlarm'): buf.append(f"{t}:SET{'+' if e[3] else 'd'}{e[2]}")
    elif k=='alarmBegin': flush(); print(f"{t} ALARM late={e[2]} pumping={e[3]}")
    elif k=='alarmEnd': flush(); print(f"{t} ALARM-END")
    elif k=='start': buf.append(f"{t}:S")
    elif k=='startErr': buf.append(f"{t}:ERR")
    elif k=='report': buf.append(f"{t}:R")
    elif k=='ended' and e[3]!='settled': buf.append(f"{t}:END-{e[3]}")
    elif k=='fetch': pass
flush()
