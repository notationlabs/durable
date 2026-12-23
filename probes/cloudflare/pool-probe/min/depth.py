import json,glob,collections,sys
for f in sorted(glob.glob('out/*-1796*.json')):
    d=json.load(open(f))
    if 'cfg' not in d or not d.get('open'): continue
    # deliveries per slot reported before the failed one
    per=collections.Counter()
    # need all recs: done ones are not in status; infer from file? status has only open
