import openpyxl,sys,csv
from pathlib import Path
import os
root=Path(os.getenv('BACKEND_DIR','input'))
def export(k):
 p,s,idx=[(Path(os.getenv("MAKEUP_FILE","input/化妆记录.xlsx")),"化妆记录",[0,1,2,9,10,11,4,5,13,18,12]),(root/"2026年经纪人原始数据.xlsx","原始数据",[0,1,2,4,17]),(root/"线下主播场观原数据.xlsx","Sheet1",[0,11,15,17,21,23,1,7,12,13,14,24,25,26,27,28,29,30])][k]
 w=openpyxl.load_workbook(p,read_only=True,data_only=True)
 with open(str(k)+".csv","w",encoding="utf-8-sig",newline="") as f:
  wr=csv.writer(f)
  for i,row in enumerate(w[s].values):
   a=[row[j] for j in idx]
   if i<2:print(k,a,flush=True)
   wr.writerow(a)
 w.close()
if __name__=="__main__":
 from concurrent.futures import ProcessPoolExecutor
 with ProcessPoolExecutor(3) as pool:list(pool.map(export,range(3)))

