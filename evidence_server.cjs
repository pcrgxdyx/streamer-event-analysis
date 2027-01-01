const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),{execFile,execFileSync}=require('node:child_process'),{promisify}=require('node:util')
const {endpoint}=require('./evidence.cjs')
function setup(root,local=false){
 const data=JSON.parse(fs.readFileSync(path.join(root,'private.json'),'utf8'))
 let active=0;const queue=[]
 function acquire(){if(active<2){active++;return Promise.resolve()}return new Promise(r=>queue.push(r))}
 function release(){active--;const n=queue.shift();if(n){active++;n()}}
 const runJs='C:\\Users\\su\\.workbuddy\\binaries\\node\\cli-connector-packages\\node_modules\\@larksuite\\cli\\scripts\\run.js'
 const makeMeta=JSON.parse(fs.readFileSync(path.join(root,'r0.manifest.json'),'utf8'))
 const tuneMeta=fs.existsSync(path.join(root,'t.manifest.json'))?JSON.parse(fs.readFileSync(path.join(root,'t.manifest.json'),'utf8')):makeMeta
 const cacheDir=path.join(root,'private-cache')
 fs.mkdirSync(cacheDir,{recursive:true})
 const inflight=new Map()
 async function downloadOnce(e,i,meta,dst){
  const token=e.files[i]
  const tmp='dl_'+process.pid+'_'+Math.random().toString(36).slice(2)+'.tmp'
  const tmpPath=path.join(cacheDir,tmp)
  try{
   await promisify(execFile)(process.execPath,[runJs,'base','+record-download-attachment','--as','user','--base-token',meta.base_token,'--table-id',meta.table_id,'--record-id',e.id,'--file-token',token,'--output','./'+tmp],{cwd:cacheDir,encoding:'utf8',windowsHide:true,timeout:60000,maxBuffer:4*1024*1024})
   if(!fs.existsSync(tmpPath)||fs.statSync(tmpPath).size===0)throw Error('下载文件为空')
   fs.renameSync(tmpPath,dst)
  }finally{
   try{if(fs.existsSync(tmpPath))fs.unlinkSync(tmpPath)}catch{}
  }
 }
 async function fetchUncached(e,i){
  const meta=e.kind==='调试'?tuneMeta:makeMeta
  const dst=path.join(cacheDir,e.id+'_'+i+'_'+e.files[i])
  for(let attempt=0;attempt<3;attempt++){
   try{
    await downloadOnce(e,i,meta,dst)
    return encode(fs.readFileSync(dst))
   }catch(err){
    console.error('photo download failed',e.id,'attempt',attempt+1,'status=',err.status,'code=',err.code,'signal=',err.signal,'killed=',err.killed,'msg=',String(err.message||err).slice(0,200),'stdout=',String(err.stdout||'').slice(0,1000),'stderr=',String(err.stderr||'').slice(0,1000))
    if(attempt===2)throw err
    await new Promise(r=>setTimeout(r,1200))
   }
  }
 }
 function read(e,i){
  const cached=path.join(root,'private-cache',e.id+'_'+i+'_'+e.files[i])
  if(fs.existsSync(cached))return Promise.resolve(encode(fs.readFileSync(cached)))
  if(!local)return Promise.reject(Error('图片未同步至缓存'))
  const key=e.id+'_'+i
  if(inflight.has(key))return inflight.get(key)
  const p=(async()=>{await acquire();try{return await fetchUncached(e,i)}finally{release()}})().finally(()=>inflight.delete(key))
  inflight.set(key,p)
  return p
 }
 function encode(stdout){
  const type=stdout[0]===255&&stdout[1]===216?'jpeg':stdout[0]===137?'png':stdout.toString('ascii',8,12)==='WEBP'?'webp':stdout.toString('ascii',0,3)==='GIF'?'gif':stdout.toString('ascii',0,2)==='BM'?'bmp':['avif','avis'].includes(stdout.toString('ascii',4,8))?'avif':null
  if(!type)throw Error('图片格式不支持')
  return {url:'data:image/'+type+';base64,'+stdout.toString('base64')}
 }
 const f=path.join(root,'verified-tuners.json')
 const tuners=new Map()
 if(!local&&fs.existsSync(f)){
  const mapping=JSON.parse(fs.readFileSync(f,'utf8'))
  for(const [uid,name] of Object.entries(mapping)){
   if(!uid||!name||name==='未登记'||[...tuners.values()].includes(name))throw Error('请核对调试师绑定')
   tuners.set(uid,name)
  }
 }
 return {data,tuners,request:(auth,b)=>endpoint(data,auth,b,read)}
}
module.exports=setup
if(require.main===module){
 const {data,request}=setup(path.resolve(process.argv[2]),true),host='127.0.0.1:18762'
 const html=fs.readFileSync(path.join(__dirname,'evidence.html'),'utf8').replace('localPreview=false','localPreview=true')
 const persons=kind=>[...new Set(data.rows.filter(e=>e.kind===kind&&e.person!=='未登记').map(e=>e.person))].sort((x,y)=>x.localeCompare(y,'zh'))
 http.createServer(async(req,res)=>{
  res.setHeader('X-Frame-Options','DENY');res.setHeader('Cache-Control','no-store');res.setHeader('Cross-Origin-Resource-Policy','same-origin')
  try{
   if(req.headers.host!==host)throw Error()
   if(req.method==='GET'&&req.url==='/'){res.writeHead(200,{'Content-Type':'text/html;charset=utf-8'});return res.end(html)}
   if(req.method!=='POST'||req.headers.origin!=='http://'+host||req.url!=='/api/analysis'||req.headers['x-booking']!=='1')throw Error()
   let body='';for await(const chunk of req){body+=chunk;if(body.length>4096)throw Error()}
   const b=JSON.parse(body)
   const result=b.action==='people'?{artist:persons('化妆'),tuner:persons('调试')}:await request({role:b.mode,name:b.person},b)
   res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify(result))
  }catch(e){res.writeHead(e.status||500);res.end('{}')}
 }).listen(18762,'127.0.0.1')
}
