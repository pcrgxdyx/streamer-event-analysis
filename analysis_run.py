"""本地事件分析，Python 3.10+"""
from bisect import bisect_left
import gzip,base64
import csv,math,re,json,argparse,statistics,html
from datetime import datetime,timedelta
from collections import Counter,defaultdict
from pathlib import Path
D=timedelta(days=1)
SOURCES={'1.csv':('主播账号',['直播流水']),'2.csv':('uid',['场观','有效开播时长(小时)','新增粉丝','音浪','进直播间转化率','ACU','直播-游戏流水(分成前)','直播-主播游戏收入(分成后)','人均观看时长(分钟)','曝光人数(数值)','曝光次数(数值)','进直播间人数(数值)','进直播间次数(数值)','打赏人数(数值)','打赏次数(数值)'])}
def rows(path,fields):
 with path.open(encoding='utf-8-sig',newline='') as f:
  reader=csv.DictReader(f)
  if set(fields)-set(reader.fieldnames or []):raise ValueError(f'{path} 缺列 {set(fields)-set(reader.fieldnames or [])}')
  for n,x in enumerate(reader,2):
   if any(x.values()):yield n,{k:(v or '').strip() for k,v in x.items() if k}
def ident(x):
 x=re.sub(r'\.0+$','',x)
 return x if re.fullmatch('[0-9]+',x) and int(x)>0 else ''
def num(x):
 if not re.fullmatch(r'(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?',x):return None
 v=float(x.replace(',',''))
 return v if math.isfinite(v) else None
def parse(m,x):
 x=x.strip()
 if '游戏' in m:x=x.removesuffix('元')
 factor=1
 if m=='进直播间转化率' and x.endswith('%'):factor=.01;x=x[:-1]
 if m=='音浪' or '游戏' in m:
  if x.endswith('万'):factor=10000;x=x[:-1]
  elif x.endswith('亿'):factor=1e8;x=x[:-1]
 v=num(x)
 if v==None:return None
 v=round(v*factor,10)
 if m=='进直播间转化率' and v>1:return None
 return v
def compare(pre,post,threshold=.5):
 a=[x for x in pre if x is not None and x>0][-7:];b=[x for x in post if x is not None]
 base=statistics.mean(a) if a else None
 val=statistics.mean(b) if b else None
 change=None
 if len(a)<7:state='基线不足'
 elif len(b)<len(post):state='观察不足'
 elif not base:state='零基线新增' if val else '持平'
 else:
  change=val/base-1
  state='异动增长' if val>base*(1+threshold) else '增长' if val>base else '下降' if val<base else '持平'
 return [len(a),base,len(b),val,change,state]
def save(p,header,data):
 with p.open('w',encoding='utf-8-sig',newline='') as f:
  w=csv.writer(f);w.writerow(header)
  for row in data:w.writerow([("'"+v if isinstance(v,str) and v.startswith(('=','+','-','@')) else v) for v in row])
def run(src,out,start='',end='',threshold=.5):
 out.mkdir(exist_ok=True,parents=True)
 issues=[];counts=Counter();events=defaultdict(list);seen=defaultdict(set)
 def bad(file,n,msg):
  issues.append((file,n,msg));counts[file+' '+msg]+=1
 profiles={}
 for file,kind in [('0.csv','化妆'),('调试.csv','调试')]:
  if not (src/file).exists() and kind=='调试':continue
  makeup=kind=='化妆'
  for n,r in rows(src/file,['主播编号']+(['序号','是否主播','化妆开始时间','化妆时长','化妆类型'] if makeup else ['调试编号','完成时间','调试类型'])):
   if makeup and r['是否主播']=='其他人员':bad(file,n,'其他人员');continue
   uid=ident(r['主播编号'])
   if not uid:bad(file,n,'编号无效');continue
   try:
    raw=r['化妆开始时间' if makeup else '完成时间']
    if len(raw)<16:raise ValueError
    t=datetime.fromisoformat(raw)
    if t.tzinfo:raise ValueError
    if makeup:
     minutes=num(r['化妆时长'])
     if not minutes or minutes>240:raise ValueError
     t+=timedelta(minutes=minutes)
   except ValueError:bad(file,n,'时间或时长异常');continue
   key=r['序号' if makeup else '调试编号'] or f'行{n}'
   profiles[kind+'|'+key]=[r.get('主播昵称',''),r.get('运营',''),r.get('化妆师','') or r.get('化妆师（引用）',''),r.get('场地','')]
   desc=r['化妆类型' if makeup else '调试类型']
   seen[kind,key].add((uid,t,desc,n,file))
 unique=set()
 for (kind,key),vs in seen.items():
  if len({v[:3] for v in vs})>1:
   for *_,n,file in vs:bad(file,n,'事件编号冲突')
   continue
  for uid,t,desc,n,file in sorted(vs):
   sig=(uid,t,kind,desc)
   if sig in unique:bad(file,n,'重复事件');continue
   unique.add(sig);events[uid].append((t,kind,key,desc))
 selected=[(u,e) for u,L in events.items() for e in sorted(L) if start<=str(e[0].date())<=(end or '9999')]
 if not selected:raise ValueError('没有有效事件')
 dates=[e[0].date() for u,e in selected];lo=min(dates)-7*D;hi=max(dates)+7*D
 daily=defaultdict(dict);ranges={}
 for file,(account,metrics) in SOURCES.items():
  data={};span=[]
  for n,r in rows(src/file,['日期','主播编号',account,*metrics]+(['平台'] if file=='1.csv' else [])):
   if file=='1.csv' and r['平台']!='抖音':continue
   try:d=datetime.fromisoformat(r['日期']).date()
   except ValueError:bad(file,n,'日期异常');continue
   span.append(d)
   if d>hi:continue
   u=ident(r['主播编号'])
   if not u:bad(file,n,'编号无效');continue
   if u not in events:continue
   values=[]
   for m in metrics:
    v=parse(m,r[m])
    if v is None or ('小时' in m and v>24):bad(file,n,m+'异常');v=None
    values.append(v)
   a=r[account]
   if a in ('','0','#N/A'):bad(file,n,'账号异常');data[u,d]=None;continue
   z=(a,values)
   if (u,d) in data:
    if data[u,d]==z:bad(file,n,'重复日记录');continue
    bad(file,n,'多账号或数值冲突');z=None
   data[u,d]=z
  ranges[file]=[str(min(span)),str(max(span))] if span else []
  for k,z in data.items():
   if z:daily[k].update(zip(metrics,z[1]))
 metrics=sum([x[1] for x in SOURCES.values()],[])
 save(out/'关联日表.csv',['主播编号','日期',*metrics],([u,d,*[v.get(m) for m in metrics]] for (u,d),v in sorted(daily.items())))
 history=defaultdict(list)
 for (u,d),values in sorted(daily.items()):
  for m,v in values.items():
   if v and v>0:history[u,m].append(d)
 head=['事件','记录号','主播编号','完成时间','类型','后续首次调试(7天内)','指标','后天数','前有效天','前7次均值','后有效天','后均值','增幅(小数)','判断','当天','窗口其他事件数','前7至后7日序列(null缺失)','基线日期和值']
 result=[];summary=Counter()
 for u,(t,kind,key,desc) in selected:
  d=t.date()
  others=[(s,k,i) for s,k,i,_ in events[u] if (s.date()-d).days<=7 and (k,i)!=(kind,key)]
  nxt=min(((s,i) for s,k,i in others if k=='调试' and s>t),default=None) if kind=='化妆' else None
  for m in metrics:
   seq=[daily.get((u,d+j*D),{}).get(m) for j in range(-7,8)]
   days=history[u,m];stop=bisect_left(days,d)
   baseline=[(str(j),daily[u,j][m]) for j in days[max(0,stop-7):stop]]
   raw=json.dumps(baseline,separators=(',',':'))
   lower=days[max(0,stop-7)] if stop else d
   for h in (1,3,7):
    stats=compare([b for _,b in baseline],seq[8:8+h],threshold)
    mixed=sum(lower<=s.date()<=d+h*D for s,k,i in others)
    result.append([kind,key,u,t,desc,f'{nxt[0]} #{nxt[1]}' if nxt else '',m,h,*stats,seq[7],mixed,json.dumps(seq),raw])
    if h==1:summary[m+' '+stats[-1]]+=1
 assert len(result)==len(selected)*len(metrics)*3
 save(out/'事件对比.csv',head,result);save(out/'清洗异常.csv',['来源','原行号','原因'],issues)
 report=dict(基线='事件前最近7次正值，必须满7次',指标=metrics,事件数=len(selected),主播数=len(set(u for u,e in selected)),分类=dict(Counter(e[1] for u,e in selected)),事件范围=[str(min(dates)),str(max(dates))],后台覆盖=ranges,阈值=threshold,次日统计=summary,异常=counts)
 (out/'校验.json').write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding='utf8')
 print(report)
 template=Path(__file__).with_name('view.html').read_text(encoding='utf-8-sig')
 chart={'profiles':profiles,'days':{u+'|'+str(d):[v.get(m) for m in metrics] for (u,d),v in daily.items()},'events':{u:[[str(t),kind,key,desc] for t,kind,key,desc in L] for u,L in events.items()}}
 blob=json.dumps([report,[r[:16] for r in result],chart],ensure_ascii=False,default=str,separators=(',',':')).encode()
 packed=base64.b64encode(gzip.compress(blob,compresslevel=2)).decode()
 (out/'查看.html').write_text(template.replace('DATA_HERE',packed),encoding='utf8')
 from combined import build
 build(out/'综合看板.html',packed)
 return report
if __name__=='__main__':
 p=argparse.ArgumentParser()
 for k,v in [('src','.'),('out','结果'),('start',''),('end',''),('threshold',.5)]:p.add_argument('--'+k,default=v,type=type(v))
 a=p.parse_args()
 for s in (a.start,a.end):
  if s:datetime.strptime(s,'%Y-%m-%d')
 if not 0<=a.threshold<=100:raise ValueError('阈值异常')
 run(Path(a.src),Path(a.out),a.start,a.end,a.threshold)
