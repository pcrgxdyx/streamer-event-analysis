from pathlib import Path
import json,sys,csv,collections,re
from datetime import date,timedelta
from analysis_run import ident,parse,SOURCES
def last(rows):
 if len(rows)==1:return rows[0]
 if not all(x['time'] for x in rows):return None
 t=max(x['time'] for x in rows)
 latest=[x for x in rows if x['time']==t]
 return latest[0] if len(latest)==1 else None
def build(root,back):
 issues=collections.Counter()
 def read(prefix):
  with (root/(prefix+'.ndjson')).open(encoding='utf8') as f:
   for line in f:yield json.loads(line)
 def event(r,k,t,person,imgs,style):
  return dict(id=r['record_id'],host=ident(str(r['主播编号'] or '')),kind=k,date=t[:10],time='',person=person or '未登记',style=style or '未填类型',files=[x['file_token'] for x in imgs or []],photos=len(imgs or []),link='',end='',reason='')
 tunes=collections.defaultdict(list);make=[];allrows=[];seen=set()
 for x in read('t'):
  if x['状态']!='已完成':continue
  e=event(x,'调试',x['约调日期'] or '',x['调试师'],x['调试后截图'],x['调试类型'])
  t=re.findall(r'(\d{1,2}):(\d{2})',' '.join(x['时间段'] or []))
  if t:e['time']='%02d:%02d'%tuple(map(int,t[-1]))
  e['slot']=' '.join(x['时间段'] or [])
  if not e['host'] or not e['date']:issues['调试缺编号或日期']+=1;continue
  tunes[e['host'],e['date']].append(e);allrows.append(e)
 runs=collections.defaultdict(list)
 for (u,d),items in sorted(tunes.items()):
  win=last(items)
  if not win:issues['同日无法排序']+=1
  for e in items:
   e['reason']='同日顺序待核对' if not win else ('同日后续已替换' if e!=win else '')
  if runs[u]:
   old=runs[u][-1][1]
   if old:old['end']=str(date.fromisoformat(d)-timedelta(days=1))
  runs[u].append((d,win))
 def owner(u,d):
  return next((e for start,e in reversed(runs.get(u,[])) if start<=d),None)
 for f in sorted(root.glob('[rm][0-9]*.ndjson'),key=lambda f:int(f.stem[1:])):
  for x in read(f.stem):
   if x['record_id'] in seen:issues['重复化妆记录']+=1;continue
   seen.add(x['record_id'])
   raw=x['化妆开始时间'] or ''
   e=event(x,'化妆',raw,'、'.join(x['化妆师'] or []),x['成状效果（化妆师上传）'],'、'.join(x['化妆类型'] or []))
   if not e['host'] or not e['date']:issues['化妆缺编号或日期']+=1;continue
   e['time']=raw[11:16];e['slot']=e['time'];e['serial']=str(x['序号'])
   t=owner(e['host'],e['date'])
   if t:e['link']=t['id']
   make.append(e);allrows.append(e)
 metrics=sum([m for _,m in SOURCES.values()],[])
 daily={};start=min(x['date'] for x in allrows);stop=max(x['date'] for x in allrows)
 for file,(acc,fields) in SOURCES.items():
  data={}
  with (back/file).open(encoding='utf-8-sig') as f:
   for r in csv.DictReader(f):
    d=r['日期'][:10];u=ident(r['主播编号'])
    if not start<=d<=stop or u not in runs or r.get('平台','抖音')!='抖音':continue
    vals=[parse(m,r[m]) for m in fields]
    vals=[None if '小时' in m and v!=None and v>24 else v for m,v in zip(fields,vals)]
    z=(r[acc],vals)
    if not r[acc] or r[acc] in ('0','#N/A') or data.get((u,d),z)!=z:z=None
    data[u,d]=z
  for (u,d),z in data.items():
   if not z:continue
   e=owner(u,d)
   if e:daily.setdefault((u,d),{}).update(zip(fields,z[1]))
 for (u,d),v in sorted(daily.items()):
  owner(u,d).setdefault('days',[]).append([d]+[v.get(m) for m in metrics])
 print(issues,len(seen),len(allrows),len(daily),sum(bool(x['link']) for x in make),len(set(x['host'] for x in allrows)))
 print(max(d for u,d in daily))
 return dict(metrics=metrics,rows=sorted(allrows,key=lambda e:(e['date'],e['time']),reverse=True))
if __name__=='__main__':
 root=Path(sys.argv[1])
 (root/'private.json').write_text(json.dumps(build(root,Path(sys.argv[2])),ensure_ascii=False),encoding='utf8')
