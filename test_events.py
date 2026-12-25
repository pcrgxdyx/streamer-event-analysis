from analysis_run import *
import unittest,tempfile,contextlib,io
class Tests(unittest.TestCase):
 def test_threshold(self):
  for x,state in [(150,'增长'),(151,'异动增长'),(0,'下降'),(None,'观察不足')]:
   self.assertEqual(compare([100]*7,[x])[-1],state)
 def test_missing(self):
  self.assertEqual(compare([1]*4+[None]*3,[8])[-1],'基线不足')
  self.assertEqual(compare([1]*7+[None]*2,[8,2,None])[-1],'观察不足')
  self.assertEqual(compare([0]*7,[8])[-1],'基线不足')
 def test_positive_history(self):
  self.assertEqual(compare([999,100,0,100,None,100,100,0,100,100,100],[150])[:2],[7,100])
  self.assertEqual(compare([10]*6+[0],[100])[-1],'基线不足')
  self.assertEqual(compare([10]*7,[0])[4],-1)
 def test_dirty(self):
  for x in ['-1','NaN','1,2','']:self.assertIsNone(num(x))
  self.assertEqual(ident('001.0'),'001')
 def test_units(self):
  self.assertEqual(parse('音浪','2.12万'),21200)
  self.assertEqual(parse('进直播间转化率','25%'),.25)
  self.assertIsNone(parse('进直播间转化率','25'))
  self.assertEqual(parse('直播-游戏流水(分成前)','1.2万元'),12000)
 def test_flow(self):
  with tempfile.TemporaryDirectory() as tmp:
   p=Path(tmp);demo(p)
   with contextlib.redirect_stdout(io.StringIO()):a=run(p,p)
   self.assertEqual(a['事件数'],2)
   z=[r for n,r in rows(p/'事件对比.csv',[])];self.assertEqual(len(z),96)
   self.assertEqual(z[0]['判断'],'异动增长')
   self.assertEqual(z[0]['前7次均值'],'100.0')
   self.assertEqual(z[0]['当天'],'999.0')
   self.assertTrue(z[0]['后续首次调试(7天内)'].endswith('#T1'))
   self.assertEqual(z[1]['窗口其他事件数'],'1')
   self.assertEqual(z[3]['判断'],'观察不足')
   self.assertEqual(z[48]['判断'],'异动增长')
def demo(p):
 p.mkdir(exist_ok=True)
 e=['M1','线下主播','001','现代妆','2026-01-31 23:45',30]
 save(p/'0.csv',['序号','是否主播','主播编号','化妆类型','化妆开始时间','化妆时长'],[e,e])
 save(p/'调试.csv',['调试编号','主播编号','完成时间','调试类型'],[['T1','001','2026-02-03 14:30','灯光']])
 dates=[(datetime(2026,2,1)+i*D).date() for i in range(-7,10)]
 save(p/'1.csv',['日期','主播编号','平台','主播账号','直播流水'],[[d,'001','抖音','A',v] for d,v in zip(dates,[100]*7+[999,160,120,500]+[100]*6)])
 save(p/'2.csv',['日期','主播编号','uid','场观','新增粉丝','有效开播时长(小时)',*SOURCES['2.csv'][1][3:]],[[d,'001','A',100,2,6,'1万',.22,120,'0元','0元',2,455,632,100,210,3,7] for d in dates]+[[dates[8],'001','B',300,3,5]])
if __name__=='__main__':unittest.main()
