import json,subprocess,re,sys,shutil,os
from pathlib import Path
def fetch(root,rec,idx):
 source=json.loads((root/'private.json').read_text(encoding='utf8'))
 row=next(x for x in source['rows'] if x['id']==rec)
 token=row['files'][idx]
 src='t' if row['kind']=='调试' else 'r0'
 m=json.loads((root/(src+'.manifest.json')).read_text(encoding='utf-8-sig'))
 args=[m['base_token'],m['table_id'],rec,token]
 if not all(re.fullmatch('[A-Za-z0-9_-]+',s) for s in args):raise ValueError()
 name=rec+'_'+str(idx)+'_'+token
 cache=root/'private-cache'
 cache.mkdir(exist_ok=True)
 dst=cache/name
 if not dst.exists():
  tmp=name+'.'+str(os.getpid())+'.tmp'
  cmd=[shutil.which('lark-cli.cmd') or 'lark-cli','base','+record-download-attachment','--as','user','--base-token',args[0],'--table-id',args[1],'--record-id',rec,'--file-token',token,'--output','./'+tmp]
  subprocess.run(cmd,cwd=cache,capture_output=True,check=True,timeout=45)
  (cache/tmp).replace(dst)
 return dst
if __name__=='__main__':
 file=fetch(Path(sys.argv[1]),sys.argv[2],int(sys.argv[3]))
 sys.stdout.buffer.write(file.read_bytes())
