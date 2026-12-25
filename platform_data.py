"""Use the same event dates as the calendar and keep the original August report."""
from pathlib import Path
from analysis_run import compare,ident
from collections import Counter
from datetime import date,timedelta
from combined import build
import json,sys,gzip,base64
root=Path(sys.argv[1])
data=json.loads((root/'calendar.json').read_text(encoding='utf8'))
metrics=data['metrics']
operators={}
for roster in sorted(root.glob('roster*.ndjson')):
 for line in roster.read_text(encoding='utf8').splitlines():
  r=json.loads(line);key=ident(str(r['主播编号']))
  op=r.get('运营')
  if key and op:operators[key]='、'.join(op) if isinstance(op,list) else op
chart={'days':{},'profiles':{},'events':{}}
counts=Counter();dates=[]
def records():
 for host,p in data['people'].items():
  if not p['events']:continue
  days=p['days'];history=sorted(days)
  events=[]
  for e in p['events']:
   stamp=e['date']+' '+(e['time'] or '时间未登记')
   events.append([stamp,e['kind'],e.get('serial') or e['id'],e['style']])
   chart['profiles'][e['kind']+'|'+events[-1][2]]=[p.get('nickname',''),operators.get(host,''),e['person'] if e['kind']=='化妆' else '',e['site'] if 'site' in e else sites.get(e['id'],'')]
   counts[e['kind']]+=1;dates.append(e['date'])
  chart['events'][host]=events
  for day,v in days.items():chart['days'][host+'|'+day]=v
  for event in events:
   stamp,kind,key,desc=event
   d=stamp[:10];week=[str(date.fromisoformat(d)+timedelta(days=i)) for i in range(8)]
   nxt=min((s+' #'+k for s,t,k,_ in events if t=='调试' and d<s[:10]<=week[-1]),default='') if kind=='化妆' else ''
   hist=[j for j in history if j<d]
   for i,m in enumerate(metrics):
    prev=[j for j in hist if (days[j][i] or 0)>0][-7:]
    actual=[days[j][i] for j in prev]
    after=[days[j][i] if j in days else None for j in week]
    for h in (1,3,7):
     mixed=sum((prev[0] if prev else d)<=x[0][:10]<=week[h] and x!=event for x in events)
     yield [kind,key,host,stamp,desc,nxt,m,h,*compare(actual,after[1:h+1]),after[0],mixed]
sites={}
for n in range(0,14000,2000):
 f=root/(('r' if n<4000 else 'm')+str(n)+'.ndjson')
 if f.exists():
  for line in f.read_text(encoding='utf8').splitlines():
   x=json.loads(line);sites[x['record_id']]='、'.join(x.get('场地') or [])
rows=list(records())
assert len(rows)==len(chart['profiles'])*len(metrics)*3
report=dict(指标=metrics,事件数=sum(counts.values()),主播数=len(chart['events']),事件范围=[min(dates),max(dates)],分类=counts,阈值=.5)
print(counts,len(rows))
blob=json.dumps([report,rows,chart],ensure_ascii=False,separators=(',',':')).encode()
build(root/'platform-private.html',base64.b64encode(gzip.compress(blob,2)).decode())
