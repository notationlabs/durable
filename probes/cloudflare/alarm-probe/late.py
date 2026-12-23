import json,glob,sys
# wake->fire: from the later of (the wake's setAlarm(+1)) and (the end of the previous alarm handler) to alarmBegin
allL=[];inH=0;tot=0;big=[]
for f in sorted(glob.glob(sys.argv[1])):
    lg=json.load(open(f))['ev']
    last=None;prevEnd=0;inside=False
    for e in lg:
        if e[1]=='alarmEnd': prevEnd=e[0]; inside=False
        if e[1]=='setAlarm': last=(e[0],e[2],inside)
        if e[1]=='alarmBegin':
            inside=True
            if last and last[1]<=1:
                d=e[0]-max(last[0],prevEnd); allL.append(d); tot+=1; inH+=last[2]
                if d>300: big.append((f.split('/')[-1], e[0]-lg[0][0], d, last[2]))
allL.sort(); n=len(allL)
print('n',n,'set during a handler',inH,'med',allL[n//2],'p90',allL[int(n*.9)],'p99',allL[int(n*.99)],'max',allL[-1])
for b in big: print(' >300ms',b)
