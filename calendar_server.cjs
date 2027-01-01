const fs=require('node:fs'),http=require('node:http'),path=require('node:path')
const root=path.resolve(process.argv[2]),port=Number(process.argv[3]||18763),host='127.0.0.1:'+port
const media=require('./evidence_server.cjs')(root,true)
const {metrics,people,order,info}=JSON.parse(fs.readFileSync(path.join(root,'calendar.json')))
const list=order.map(id=>[id,people[id].nickname||''])
let supplement=null;try{supplement=JSON.parse(require('fs').readFileSync(path.resolve(root,'..','backend','supplement_info.json'),'utf8'))}catch{}
const end=order.reduce((m,u)=>Object.keys(people[u].days).reduce((a,b)=>b>a?b:a,m),'')
let overviewApi=null
const panorama=require('./panorama.cjs')({people,end,root,dayRevAll:d=>overviewApi?overviewApi.dayRevAll(d):[]})
overviewApi=require('./overview.cjs')({people,end,root,pano:panorama})
const overview=overviewApi
const db=new(require('node:sqlite').DatabaseSync)(path.join(root,'notes.sqlite'))
db.exec('CREATE TABLE IF NOT EXISTS notes(host TEXT,day TEXT,stamp TEXT,entry TEXT)')
function notes(id){
 const result={}
 for(const row of db.prepare('SELECT day,entry FROM notes WHERE host=? ORDER BY rowid').all(id))result[row.day]=JSON.parse(row.entry)
 return result
}
const route=fs.existsSync(path.join(root,'platform-private.html'))?require('./platform.cjs')({root,media,people,metrics}):null
http.createServer(async(req,res)=>{
 res.setHeader('Cache-Control','no-store');res.setHeader('X-Frame-Options','SAMEORIGIN');res.setHeader('Cross-Origin-Resource-Policy','same-origin')
 try{
 if(req.headers.host!==host)throw Error()
 if(route&&await route(req,res,host))return
 if(req.method==='GET'&&req.url==='/'){res.writeHead(200,{'Content-Type':'text/html;charset=utf-8'});return res.end(fs.readFileSync(path.join(__dirname,'calendar.html')))}
 if(req.method!=='POST'||req.headers.origin!=='http://'+host||req.url!=='/data'||req.headers['x-booking']!=='1')throw Error()
 let raw='';for await(const part of req){raw+=part;if(raw.length>20000)throw Error()}
 const b=JSON.parse(raw),p=people[b.host]
 let result
 if(b.action==='list')result={metrics,list,info,end,supplement}
 else if(b.action==='overview')result=overview(b)
 else if(!Object.hasOwn(people,b.host))throw Error()
 else if(b.action==='load')result={...p,notes:notes(b.host)}
 else if(b.action==='pano')result=panorama(b.host,b.month)
 else if(b.action==='photo')result=await media.request({role:'operator',hosts:new Set([b.host])},b)
 else if(b.action==='save'){
  if(!/^\d{4}-\d\d-\d\d$/.test(b.day)||typeof b.note!=='string'||b.note.length>1000)throw Error()
  const entry={mark:b.mark===true,primary:b.primary===true&&b.mark===true,note:b.note,photos:b.photos,template:b.template,time:new Date().toISOString(),by:'本机预览'}
  const insert=db.prepare('INSERT INTO notes VALUES(?,?,?,?)')
  db.exec('BEGIN IMMEDIATE')
  try{
   if(entry.primary)for(const [d,r] of Object.entries(notes(b.host)))if(d!==b.day&&r.primary)insert.run(b.host,d,entry.time,JSON.stringify({...r,primary:false}))
   insert.run(b.host,b.day,entry.time,JSON.stringify(entry));db.exec('COMMIT')
  }catch(e){db.exec('ROLLBACK');throw e}
  result=notes(b.host)
 }else throw Error()
 res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify(result))
 }catch(e){if(req.url==='/data')console.error(new Date().toISOString(),e&&(e.message+'\n'+(e.stderr||'')+'\n'+(e.stdout||''))||e);res.writeHead(400);res.end('{}')}
}).listen(port,'127.0.0.1')
