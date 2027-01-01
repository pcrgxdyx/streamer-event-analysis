'use strict'
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),z=require('node:zlib'),http=require('node:http')
const root=__dirname,read=name=>fs.readFileSync(path.join(root,name))
let route,hub,media,credential
const digest=value=>crypto.createHash('sha256').update(value).digest('hex')
function start(key){
 const buf=Buffer.from(key,'base64url')
 function unpack(name){
  const data=read(name+'.bin')
  const d=crypto.createDecipheriv('aes-256-gcm',buf,data.subarray(0,12))
  d.setAuthTag(data.subarray(12,28))
  return z.gunzipSync(Buffer.concat([d.update(data.subarray(28)),d.final()]))
 }
 const parse=name=>JSON.parse(unpack(name))
 const {metrics,people,order,info}=parse('calendar')
 const data=parse('media')
 media={data,request:(auth,b)=>require('./evidence.cjs').endpoint(data,auth,b,(e,i)=>({url:'data:image/webp;base64,'+unpack('img'+e.files[i]).toString('base64')}))}
 hub={people,metrics,info,list:order.map(id=>[id,people[id].nickname||''])}
 route=require('./platform.cjs')({root,media,people,metrics,unpack})
 credential=digest(key)
}
const {createWorkspaceHandler}=require('./insights_workspace.cjs')
// 心光 V2 接口：默认关闭（需服务端配置 YAOXU_WORKSPACE_ENABLED=1 且指定经批准的非个人汇总文件 YAOXU_AGGREGATE_FILE）
// 不读取本进程 people/calendar 解密数据，也不接受浏览器身份、角色或旧 review cookie 作为授权依据。
// 旧整包预览服务端不再承载心光 V2 接口；正式 V2 与飞书 SSO 仅由 official_server.cjs 提供。此处恒为 503 关闭态。
const workspaceHandler=createWorkspaceHandler({enabled:false})
http.createServer(async(req,res)=>{
 res.setHeader('Cache-Control','no-store');res.setHeader('Referrer-Policy','no-referrer')
 res.setHeader('X-Frame-Options','SAMEORIGIN');res.setHeader('X-Content-Type-Options','nosniff')
 try{
 const u=new URL(req.url,'http://localhost'),k=u.pathname
 if(k==='/health'){res.end('live-review-v1');return}
 if(k==='/api/yaoxu/workspace'&&req.method==='POST'){
  await workspaceHandler(req,res)
  return
 }
 const session=(req.headers.cookie||'').split(/; */).find(s=>s.startsWith('review='))?.slice(7)
 const ok=session&&credential===digest(session)
 if(req.method==='POST'&&req.headers['x-booking']!=='1')throw Error()
 async function body(){let s='';req.setEncoding('utf8');for await(const part of req){s+=part;if(s.length>4096)throw Error()}return s}
 if(k==='/enter'&&req.method==='POST'){
  const key=await body()
  if(!/^[\w-]{43}$/.test(key)||digest(key)!==read('fingerprint.txt').toString().trim())throw Error()
  if(!route)start(key)
  res.setHeader('Set-Cookie','review='+key+'; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=2592000')
  res.end('ready');return
 }
 if(!ok){
  if(k==='/'&&req.method==='GET'){
   res.setHeader('Content-Type','text/html;charset=utf-8')
   res.end(`<!doctype html><meta charset=utf-8><title>主播经营分析</title><body style="background:#102d3c;color:white;text-align:center;padding:16vh 5%;font:16px Microsoft YaHei"><h1>主播经营分析</h1><p>请从专属预览链接进入</p><script>
const key=location.hash.slice(1),p=document.querySelector('p')
if(key.length===43){p.textContent='正在加载工作台…';fetch('/enter',{method:'POST',headers:{'X-Booking':'1'},body:key}).then(r=>{if(!r.ok)throw Error();location.replace(location.pathname+location.search+'#home');location.reload()}).catch(()=>p.textContent='链接不可用，请重新打开完整预览链接')}</script>`);return
  }
  throw Error()
 }
 if(await route(req,res,'localhost'))return
 if(k!=='/data'||req.method!=='POST')throw Error()
 const b=JSON.parse(await body()),{people,list,metrics,info}=hub
 let result
 if(b.action==='list')result={list,metrics,info}
 else if(!Object.hasOwn(people,b.host))throw Error()
 else if(b.action==='load')result={...people[b.host],notes:{}}
 else if(b.action==='photo')result=await media.request({role:'operator',hosts:new Set([b.host])},b)
 else throw Error()
 res.setHeader('Content-Type','application/json');res.end(JSON.stringify(result))
 }catch{res.writeHead(403);res.end('Denied')}
}).listen(Number(process.env.PORT||3000),process.env.LOCAL_TEST?'127.0.0.1':'0.0.0.0')
