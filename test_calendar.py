"""Run with python test_calendar.py to build an isolated offline calendar sample."""
import csv
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from analysis_run import SOURCES
from service_history import build, last


def make_sample(folder):
    folder.mkdir(parents=True, exist_ok=False)

    def page(name, records):
        raw = ''.join(json.dumps(r, ensure_ascii=False) + '\n' for r in records)
        (folder / (name + '.ndjson')).write_text(raw, encoding='utf8')
        manifest = dict(rev=1, records_count=len(records), has_more=False)
        (folder / (name + '.manifest.json')).write_text(json.dumps(manifest), encoding='utf8')

    def tuning(n, day, who, state='已完成'):
        return dict(record_id=f'T{n}', 主播编号=101, 约调日期=f'2026-12-{day:02}', 时间段=['10:00-11:00'],
                    状态=state, 调试师=who, 调试后截图=[], 调试类型='精调')

    page('t', [tuning(1, 1, '示例甲'), tuning(2, 8, '示例乙', '已安排'), tuning(3, 20, '示例丙')])
    for n in range(0, 14000, 2000):
        page(('r' if n < 4000 else 'm') + str(n), [] if n else [
            dict(record_id='M1', 主播编号=101, 化妆师=['示例化妆师'], 场地=['演示场地'], 化妆开始时间='2026-12-18T12:00:00',
                 序号='1', 化妆类型=['现代妆'], **{'成状效果（化妆师上传）': []})])
    page('roster0', [dict(record_id='U1', 主播编号=101, 主播昵称=['示例主播'], 运营=['示例运营'])])
    page('lessons0', [
        dict(record_id=f'L{n}', 主播编号=101, 课程日期=f'2026-12-{18+n}', 课程详细信息=['示例课'],
             课程类型=['声乐课'], 讲师='示例讲师', 场地=['演示场地'], 报名编号=str(n),
             学员签到=1-n, 学员签到时间='10:00' if not n else '', 是否签到='是') for n in range(2)])
    page('check0', [dict(record_id='C1', 主播编号=101, 日期='2026-12-18',
                         本节课程信息=['示例课'], 签到时间='2026-12-18T10:00:00', 签到状态=None)])
    for name, (account, fields) in SOURCES.items():
        with (folder / name).open('w', newline='', encoding='utf-8-sig') as f:
            w = csv.writer(f)
            w.writerow(['主播编号', '日期', '平台', account, *fields])
            for d in range(1, 24):
                w.writerow([101, f'2026-12-{d:02}', '抖音', 'demo',
                            *[6 if '小时' in m else 0.2 if '转化率' in m else 200 if d == 18 else 100
                              for m in fields]])
    data = build(folder, folder)
    (folder / 'private.json').write_text(json.dumps(data), encoding='utf8')
    subprocess.run([sys.executable, str(Path(__file__).with_name('calendar_data.py')),
                    str(folder), str(folder)], check=True, stdout=subprocess.DEVNULL)
    return json.loads((folder / 'calendar.json').read_text(encoding='utf8'))


class CalendarTests(unittest.TestCase):
    def test_order(self):
        self.assertIsNone(last([{'time': ''}, {'time': '13:00'}]))
        self.assertEqual(last([{'time': '18:00'}, {'time': '10:00'}])['time'], '18:00')

    def test_daily(self):
        with tempfile.TemporaryDirectory() as tmp:
            host = make_sample(Path(tmp) / 'data')['people']['101']
            events = {x['id']: x for x in host['events']}
            self.assertNotIn('T2', events)
            self.assertEqual(events['M1']['link'], 'T1')
            self.assertEqual(events['T1']['end'], '2026-12-19')
            self.assertEqual(host['lessons'][0]['status'], '待核对')
            self.assertEqual(host['lessons'][1]['status'], '已到课')
            self.assertEqual(len(host['days']), 23)


if __name__ == '__main__':
    make_sample(Path('calendar-demo'))
