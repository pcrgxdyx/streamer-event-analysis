import csv,json,math,sys
from pathlib import Path
p=Path(sys.argv[1] if len(sys.argv)>1 else '结果')
a=json.loads((p/'校验.json').read_text(encoding='utf8'))
from collections import defaultdict
from bisect import bisect_left
hist=defaultdict(list)
with (p/'关联日表.csv').open(encoding='utf-8-sig') as file:
 for item in csv.DictReader(file):
  for m in a['指标']:
   if item[m] and float(item[m])>0:hist[item['主播编号'],m].append((item['日期'],float(item[m])))
n=0;ids=set()
with (p/'事件对比.csv').open(encoding='utf-8-sig') as f:
 for r in csv.DictReader(f):
  n+=1
  h=int(r['后天数']);v=json.loads(r['前7至后7日序列(null缺失)'])
  key=r['事件'],r['记录号'],r['指标'],h
  assert key not in ids,key
  ids.add(key)
  days=hist[r['主播编号'],r['指标']]
  pos=bisect_left(days,(r['完成时间'][:10],))
  pre=days[max(0,pos-7):pos]
  assert [list(z) for z in pre]==json.loads(r['基线日期和值'])
  b=[x for _,x in pre];t=[x for x in v[8:8+h] if x!=None]
  assert len(b)==int(r['前有效天']) and len(t)==int(r['后有效天'])
  for z,k in [(b,'前7次均值'),(t,'后均值')]:
   assert (math.isclose(sum(z)/len(z),float(r[k])) if z else not r[k]),key
  if len(b)==7 and sum(b)>0 and len(t)==h:
   ratio=sum(t)*len(b)/(sum(b)*h)
   assert math.isclose(float(r['增幅(小数)']),ratio-1,abs_tol=1e-10),key
   if abs(ratio-1-a['阈值'])>1e-10:assert (ratio>1+a['阈值'])==(r['判断']=='异动增长'),key
  else:assert not r['增幅(小数)'],key
assert n==3*len(a['指标'])*a['事件数']
print('OK',n)
