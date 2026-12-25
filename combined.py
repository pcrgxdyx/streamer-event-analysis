"""Compose the two offline views with one shared event dataset."""
from pathlib import Path
import json

def build(target, packed):
    def read(name):
        return Path(__file__).with_name(name).read_text(encoding='utf-8-sig')
    def panel(name, start, end, replacement):
        text = read(name)
        text = text[:text.index(start)] + replacement + '\n' + text[text.index(end,text.index(start)):]
        return json.dumps(text,ensure_ascii=False).replace('<',r'\u003c')
    ops=panel('view.html','const bytes=','window.shiftPage=', 'const [a,R,chart]=await parent.shared')
    artist=panel('artist.html','const [metrics,E]=','const $=',"""const [metrics,E]=await parent.artistData()
const anonymous=(await parent.shared)[2].peers
if(!E.length){document.querySelector('main').textContent='筛选范围内暂无化妆事件';return}""")
    text=read('combined.html').replace('OPS_PANEL',ops).replace('ARTIST_PANEL',artist).replace('SHARED_PAYLOAD',packed)
    target.write_text(text,encoding='utf8')

if __name__=='__main__':
    import sys,re
    folder=Path(sys.argv[1])
    packed=re.search(r'atob\("([A-Za-z0-9+/=]+)"',(folder/'查看.html').read_text(encoding='utf8'))[1]
    build(folder/'综合看板.html',packed)
