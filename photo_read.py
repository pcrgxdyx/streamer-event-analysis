import json,subprocess,sys,shutil,os,re
from pathlib import Path

LARK_CMD = Path.home()/'.workbuddy/binaries/node/cli-connector-packages/lark-cli.cmd'
LARK_RUN = Path.home()/'.workbuddy/binaries/node/cli-connector-packages/node_modules/@larksuite/cli/scripts/run.js'

def lark_base():
    found = shutil.which('lark-cli.cmd') or (str(LARK_CMD) if LARK_CMD.exists() else None)
    if found:
        return [found]
    node = shutil.which('node') or 'node'
    if LARK_RUN.exists():
        return [node, str(LARK_RUN)]
    raise RuntimeError('lark-cli not found')

def fetch(root,rec,idx):
    source=json.loads((root/'private.json').read_text(encoding='utf8'))
    row=next(x for x in source['rows'] if x['id']==rec)
    token=row['files'][idx]
    cache=root/'private-cache'
    cache.mkdir(exist_ok=True)
    dst=cache/(rec+'_'+str(idx)+'_'+token)
    if dst.exists() and dst.stat().st_size>0:
        return dst
    # manifest 只用来取 base_token/table_id；调试用 t，其余优先 r0（不同分页 manifest 同源）
    src='t' if row['kind']=='调试' else 'r0'
    m=json.loads((root/(src+'.manifest.json')).read_text(encoding='utf-8-sig'))
    args=[m['base_token'],m['table_id'],rec,token]
    if not all(re.fullmatch(r'[A-Za-z0-9_-]+',s) for s in args):
        raise ValueError('invalid token chars')
    tmp=rec+'_'+str(idx)+'_'+token+'.'+str(os.getpid())+'.tmp'
    tmp_path=cache/tmp
    try:
        cmd=lark_base()+['base','+record-download-attachment','--as','user','--base-token',args[0],'--table-id',args[1],'--record-id',rec,'--file-token',token,'--output','./'+tmp]
        p=subprocess.run(cmd,cwd=cache,capture_output=True,text=True,timeout=60)
        if p.returncode!=0:
            raise RuntimeError('lark-cli download failed: '+(p.stderr or p.stdout or '')[-500:])
        if not tmp_path.exists() or tmp_path.stat().st_size==0:
            raise RuntimeError('downloaded file missing or empty')
        tmp_path.replace(dst)
    finally:
        if tmp_path.exists():
            try: tmp_path.unlink()
            except OSError: pass
    return dst

if __name__=='__main__':
    file=fetch(Path(sys.argv[1]),sys.argv[2],int(sys.argv[3]))
    if len(sys.argv)<5 or sys.argv[4]!='quiet':
        sys.stdout.buffer.write(file.read_bytes())
