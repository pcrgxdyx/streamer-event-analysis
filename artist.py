"""Build an offline artist dashboard using calculated event rows."""
from pathlib import Path
import argparse,csv,json,gzip,base64,collections
def pack(book,folder):
 import openpyxl
 wb=openpyxl.load_workbook(book,read_only=True,data_only=True)
 stream=iter(wb['化妆记录'].values)
 cols=list(next(stream))
 ix=[cols.index(x) for x in ['序号','主播编号','化妆师','化妆师（引用）','主播昵称','场地','化妆类型']]
 lookup={}
 for row in stream:
  key,user,name,ref,nick,place,style=[str(row[j] or '').strip() for j in ix]
  if not key:continue
  if key in lookup:raise ValueError('重复序号 '+key)
  lookup[key]=(user,name,ref,nick,place,style)
 wb.close()
 metrics=json.loads((folder/'校验.json').read_text(encoding='utf8'))['指标']
 events={};fallback=0
 with (folder/'事件对比.csv').open(encoding='utf-8-sig') as f:
  reader=csv.reader(f);next(reader)
  for row in reader:
   if row[0]!='化妆':continue
   _,key,user,stamp,style,_,metric,h=row[:8]
   if key not in events:
    u,name,ref,nick,place,sty=lookup[key]
    if (user,style)!=(u,sty):raise ValueError('源表不符 '+key)
    if not name and ref:fallback+=1
    events[key]=[key,user,stamp,style or '未登记',name or ref or '未登记',nick if not nick.startswith('#') else '',place or '未登记',{},{}]
   e=events[key]
   e[7][metric+h]=int(row[15])
   if metric not in e[8]:e[8][metric]=[json.loads(row[16]),{},json.loads(row[17])]
   item=e[8][metric]
   if h in item[1]:raise ValueError('重复明细')
   item[1][h]=float(row[12]) if row[12] else None
 assert events and all(set(e[8])==set(metrics) and all(set(i[1])=={'1','3','7'} for i in e[8].values()) for e in events.values())
 print(len(events),len(set(e[4] for e in events.values())),fallback,sum(e[4]=='未登记' for e in events.values()))
 return [metrics,sorted(events.values(),key=lambda e:e[2],reverse=True)]
def write(data,out):
 blob=base64.b64encode(gzip.compress(json.dumps(data,ensure_ascii=False,separators=(',',':'),allow_nan=False).encode(),2)).decode()
 out.parent.mkdir(exist_ok=True,parents=True)
 out.write_text(Path(__file__).with_name('artist.html').read_text(encoding='utf-8-sig').replace('ARTIST_DATA',blob),encoding='utf8')
if __name__=='__main__':
 p=argparse.ArgumentParser()
 p.add_argument('book',type=Path);p.add_argument('folder',type=Path);p.add_argument('out',type=Path)
 args=p.parse_args()
 write(pack(args.book,args.folder),args.out)
