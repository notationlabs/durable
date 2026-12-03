import json,sys,collections
txt=open(sys.argv[1]).read()
dec=json.JSONDecoder(); i=0; c=collections.Counter(); msgs=collections.Counter(); n=0
while i<len(txt):
    while i<len(txt) and txt[i].isspace(): i+=1
    if i>=len(txt): break
    try: o,j=dec.raw_decode(txt,i)
    except Exception: break
    i=j; n+=1
    ev=o.get('event') or {}
    c[(o.get('entrypoint'), ev.get('rpcMethod') if isinstance(ev,dict) else None, o.get('outcome'))]+=1
    for l in o.get('logs',[]): msgs[(l.get('level'), json.dumps(l.get('message'))[:200])]+=1
    for x in o.get('exceptions',[]): msgs[('EXC', x.get('message','')[:200])]+=1
print('events',n)
for k,v in c.most_common(): print(v,k)
for k,v in msgs.most_common(15): print(v,k)
