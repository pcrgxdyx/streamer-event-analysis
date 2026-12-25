"""Generate only the changed files of a local staging overlay; no deployment."""
from pathlib import Path
import sys,shutil
source=Path(sys.argv[1]).resolve()
dest=Path(sys.argv[2]).resolve()
if dest==source or source in dest.parents or dest.exists():
    raise SystemExit('Choose a new staging directory outside the service')
code=(source/'shared/service.cjs').read_text(encoding='utf-8-sig')
def insert(marker,extra):
    global code
    if code.count(marker)!=1:raise ValueError('Gateway version does not match')
    code=code.replace(marker,extra+'\n'+marker)
insert('function route(endpoint,b,res,origin,t,checked=false){',"""let analysisService
function analysisRequest(u,snapshot,b){
 if(!analysisService){
  const lib=require('./access.cjs')
  const file=process.env.ANALYSIS_PRIVATE_FILE
  requireOk(!!file,'尚未配置分析数据',503)
  const evidence=process.env.EVIDENCE_PRIVATE_DIR?require('./evidence_server.cjs')(process.env.EVIDENCE_PRIVATE_DIR):null
  analysisService=lib.setup({...lib.load(file),db,evidence,listUsers:()=>sso.accounts({role:4},{action:'list'}).users})
 }
 return analysisService(u,snapshot.s,b,snapshot.version)
}""".replace("listUsers:()=>sso.accounts({role:4},{action:'list'})","listUsers:admin=>sso.accounts(admin,{action:'list'})"))
insert(' let sim,meta={}',""" if(endpoint==='analysis'){
  requireOk(!acting.has(crypto.createHash('sha256').update(t).digest('hex')),'请先退出代操作身份')
  return analysisRequest(u,snapshot,b)
 }""")
insert("  if(req.method==='GET'&&url.pathname==='/'){","""  if(req.method==='GET'&&url.pathname==='/evidence'){
   res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'})
   return res.end(fs.readFileSync(require('node:path').join(__dirname,'evidence.html')))
  }
  if(req.method==='GET'&&url.pathname==='/analysis'){
   res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'})
   return res.end(fs.readFileSync(require('node:path').join(__dirname,'access.html')))
  }""")
folder=dest/'shared'
folder.mkdir(parents=True)
(folder/'service.cjs').write_text(code,encoding='utf-8')
for name in ['access.cjs','access.html','evidence.cjs','evidence.html','evidence_server.cjs']:
    shutil.copyfile(Path(__file__).with_name(name),folder/name)
