from pathlib import Path
from analysis_run import *
import sys
root,back=map(Path,sys.argv[1:])
source=json.loads((root/'private.json').read_text(encoding='utf8'))
people=defaultdict(lambda:dict(days={},events=[],lessons=[]))
for e in source['rows']:
 people[e['host']]['events'].append({k:v for k,v in e.items() if k not in ('days','files')})
def clean(x):
 return '、'.join(map(str,x)) if isinstance(x,list) else str(x or '')
seen=set();counts=Counter()
def stream(prefix):
 files=sorted(root.glob(prefix+'*.manifest.json'),key=lambda f:int(f.name.split('.')[0][len(prefix):]))
 offset=0;ids=set();revs=set()
 for f in files:
  m=json.loads(f.read_text(encoding='utf8'));revs.add(m['rev'])
  assert f.name==prefix+str(offset)+'.manifest.json'
  for line in (root/f.name.replace('.manifest.json','.ndjson')).read_text(encoding='utf8').splitlines():
   x=json.loads(line);assert x['record_id'] not in ids;ids.add(x['record_id']);yield x
  offset+=m['records_count']
 assert not m['has_more'] and len(revs)==1 and len(ids)==offset
 print(prefix,offset)
names={}
for x in stream('roster'):
 u=ident(str(x['主播编号']))
 if u:names[u]=clean(x['主播昵称'])
sign=defaultdict(list)
for x in stream('check'):
 u=ident(str(x['主播编号']));d=(x['日期'] or '')[:10]
 if u and x['本节课程信息'] and d and (x['签到时间'] or '')[:10]==d:
  sign[u,d,clean(x['本节课程信息'])].append(x)
  if not names.get(u):names[u]=clean(x['主播昵称'])
def collect():
 for r in stream('lessons'):
  d=(r['课程日期'] or '')[:10];u=ident(str(r['主播编号']))
  if not d:counts['缺课程日期']+=1;continue
  seen.add(r['record_id'])
  if not u:counts['缺编号']+=1;continue
  attended=str(r['学员签到'])=='1' and bool(r['学员签到时间'])
  status='已到课' if attended and r['是否签到']=='是' else '待核对' if r['是否签到']=='是' or attended else '未确认到课'
  hits=sign.pop((u,d,clean(r['课程详细信息'])),[])
  stamp=hits[0]['签到时间'][11:16] if len(hits)==1 else ''
  flag=any(x['签到状态']=='异常' for x in hits)
  counts[status]+=1
  people[u]['lessons'].append(dict(date=d,stamp=stamp,flag=flag,name=clean(r['课程详细信息']),kind=clean(r['课程类型']),teacher=clean(r['讲师']),site=clean(r['场地']),status=status,no=r['报名编号']))
collect()
for (u,d,name),L in sign.items():
 if d<'2026-10-01' and len(L)==1:
  x=L[0]
  people[u]['lessons'].append(dict(date=d,name=name,kind=clean(x['课程类型']),teacher='',site='',status='仅签到表',no=x['签到编号'],flag=x['签到状态']=='异常',stamp=x['签到时间'][11:16]))
  counts['仅签到表']+=1
metrics=source['metrics']
for f,(acct,fields) in SOURCES.items():
 data={};end=''
 for n,r in rows(back/f,['主播编号','日期']):
  d=r['日期'][:10];u=ident(r['主播编号'])
  if r.get('平台','抖音')!='抖音' or not re.fullmatch('2026-..-..',d) or not u:continue
  if u not in people:continue
  end=max(end,d)
  vals=[parse(m,r[m]) for m in fields]
  vals=[None if '小时' in m and v!=None and v>24 else v for m,v in zip(fields,vals)]
  z=(r[acct],vals)
  if r[acct] in ('','0','#N/A') or data.get((u,d),z)!=z:z=None
  data[u,d]=z
 for (u,d),z in data.items():
  if z:
   row=people[u]['days'].setdefault(d,[None]*len(metrics))
   for m,v in zip(fields,z[1]):row[metrics.index(m)]=v
 print(f,end)
def score(p):
 ev=p['events'];l={x['date'] for x in p['lessons'] if x['status']=='已到课'}
 pic={x['id'] for x in ev if x['photos']}
 return sum(1 for x in ev if x['date'] in l and x['link'] in pic and x['photos'] and (p['days'].get(x['date'],[0]*3)[2] or 0)>0)
for u,p in people.items():
 p["nickname"]=names.get(u,"")
 p["lessons"].sort(key=lambda x:x["date"],reverse=True)
order=sorted(people,key=lambda u:(score(people[u]),len(people[u]['events'])),reverse=True)
print(counts,len(order),score(people[order[0]]))
(root/'calendar.json').write_text(json.dumps(dict(info=counts,metrics=metrics,order=order,people=people),ensure_ascii=False,separators=(',',':')),encoding='utf8')
