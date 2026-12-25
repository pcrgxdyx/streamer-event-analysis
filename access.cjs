'use strict'
const {gzipSync,gunzipSync}=require('node:zlib')
const fs=require('node:fs')
const rolesForEvidence={1:'operator',2:'artist',4:'admin',5:'viewer'}
const roles={1:'运营',2:'化妆师',4:'管理员',5:'管理层只读'}
function check(ok,msg='未开通分析权限',status=403){
 if(!ok)throw Object.assign(new Error(msg),{status})
}
const key=r=>r[0]+'|'+r[1]
function identity(u,s){
 check(u?.enabled===1 && [1,2,4,5].includes(u.role))
 if(u.role===1||u.role===2){
  const person=(u.role===1?s.accounts:s.people)[u.ref]
  check(person&&person.active!==false&&u.code&&person.code===u.code)
 }
 return JSON.stringify([u.uid,u.id,u.role,u.code,u.link])
}
function project([a,rows,chart],u,s,alias){
 identity(u,s)
 if([4,5].includes(u.role))return [a,rows,chart]
 const artist=u.role===2,allowed=new Set(),peers={},days={},events={},profiles={},ids=new Set(),byHost=new Map(),dates=new Set(),counts={}
 if(artist)check(alias&&alias!=='未登记')
 else{
  const blocked=new Set()
  for(const host of s.hosts){
   const code=String(host.code)
   if(host.op===u.ref&&!host.historyOnly&&host.active!==false)allowed.add(code)
   else blocked.add(code)
  }
  for(const code of blocked)allowed.delete(code)
 }
 const visible=[]
 for(const r of rows){
  const id=key(r),p=chart.profiles[id],host=r[2]
  if(artist?!(r[0]==='化妆'&&p?.[2]===alias):!allowed.has(host))continue
  if(!ids.has(id)){
   ids.add(id);profiles[id]=[p?.[0]||'',artist?'':s.accounts[u.ref].name,p?.[2]||'',p?.[3]||'']
   counts[r[0]]=(counts[r[0]]||0)+1
   const date=r[3].slice(0,10);dates.add(date)
   if(!byHost.has(host))byHost.set(host,new Set())
   byHost.get(host).add(date)
  }
  const record=r.slice();if(artist)record[5]=''
  visible.push(record)
 }
 for(const [host,centers] of byHost){
  events[host]=(chart.events[host]||[]).filter(x=>ids.has(x[1]+'|'+x[2]))
 }
 // Retain only chart days and the seven positive observations used by each metric.
 const keys=new Map()
 for(const k of Object.keys(chart.days)){
  const host=k.split('|')[0]
  if(!byHost.has(host))continue
  if(!keys.has(host))keys.set(host,[])
  keys.get(host).push(k)
 }
 for(const [host,L] of keys){
  L.sort()
  for(const center of byHost.get(host)){
   const stamp=Date.parse(center),lower=host+'|'+center
   for(let j=-7;j<=7;j++){
    const k=host+'|'+new Date(stamp+j*86400000).toISOString().slice(0,10)
    if(chart.days[k])days[k]=chart.days[k]
   }
   const n=a.指标.map(()=>0)
   for(let i=L.length-1;i>=0&&n.some(v=>v<7);i--){
    const k=L[i];if(k>=lower)continue
    chart.days[k].forEach((v,j)=>{
     if(v>0&&n[j]<7){n[j]++;(days[k]??=a.指标.map(()=>null))[j]=v}
    })
   }
  }
 }
 if(artist){
  const groups=new Map()
  for(const r of rows){
   if(r[0]!=='化妆'||!byHost.has(r[2])||r[12]==null)continue
   const p=chart.profiles[key(r)]
   if(!p?.[2]||p[2]===alias||p[2]==='未登记')continue
   for(const site of ['',p[3]||'未登记'])for(const style of ['',r[4]||'未登记'])for(const isolated of r[15]?[false]:[false,true]){
    const k=JSON.stringify([r[2],site,style,r[6],String(r[7]),isolated])
    if(!groups.has(k))groups.set(k,{values:[],people:new Set()})
    const g=groups.get(k);g.values.push(r[12]);g.people.add(p[2])
   }
  }
  for(const [k,g] of groups){
   const v=g.values,n=v.length
   if(n<3||g.people.size<2)continue
   v.sort((a,b)=>a-b);peers[k]={n,mid:(v[n>>1]+v[(n-1)>>1])/2}
  }
 }
 const d=[...dates].sort()
 return [{指标:a.指标,阈值:a.阈值,事件数:ids.size,主播数:byHost.size,分类:counts,事件范围:[d[0],d.at(-1)]},visible,{profiles,days,events,currentBinding:!artist,peers:artist?peers:null}]
}
function load(file){
 const html=fs.readFileSync(file,'utf8')
 const m=html.match(/atob\("([A-Za-z0-9+/=]+)"\)/)
 check(m,'请先生成综合看板',500)
 return {data:JSON.parse(gunzipSync(Buffer.from(m[1],'base64'))),template:html.replace(m[1],'SHARED_PAYLOAD')}
}
function setup({data,template,db,listUsers,evidence}){
 db.exec(`CREATE TABLE IF NOT EXISTS analysis_grants(principal TEXT PRIMARY KEY,alias TEXT UNIQUE);
 CREATE TABLE IF NOT EXISTS analysis_history(id INTEGER PRIMARY KEY,at TEXT DEFAULT CURRENT_TIMESTAMP,actor TEXT,target TEXT,action TEXT,alias TEXT);`)
 const grant=db.prepare('SELECT alias FROM analysis_grants WHERE principal=?')
 const aliases=[...new Set(Object.entries(data[2].profiles).filter(([k,p])=>k.startsWith('化妆|')&&p[2]&&p[2]!=='未登记').map(([,p])=>p[2]))].sort()
 const revision=()=>db.prepare('SELECT MAX(id) id FROM analysis_history').get().id
 return (u,s,b,version)=>{
  if(b.action==='records'||b.action==='photo'){
   check(evidence,'服务档案尚未配置',503)
   check(u?.enabled===1)
   const tuner=evidence.tuners?.get(u.uid)
   if(tuner)return evidence.request({role:'tuner',name:tuner},b)
   const record=grant.get(identity(u,s))
   check(record||u.role===4)
   const hosts=new Set()
   if(u.role===1){
    for(const x of s.hosts)if(x.op===u.ref&&!x.historyOnly&&x.active!==false)hosts.add(String(x.code))
    for(const x of s.hosts)if(x.op!==u.ref||x.historyOnly||x.active===false)hosts.delete(String(x.code))
   }
   return evidence.request({role:rolesForEvidence[u.role],hosts,name:record?.alias},b)
  }
  const id=identity(u,s),admin=u.role===4,access=grant.get(id)
  check(admin||access)
  const stamp=JSON.stringify([u.id,version,revision()])
  if(b.action==='status')return {stamp}
  if(b.action==='list'||b.action==='set'){
   check(admin)
   const candidates=[]
   for(const row of listUsers(u)){
    if(![1,2,5].includes(row.role)||!row.valid||!row.enabled)continue
    const rec=db.prepare('SELECT * FROM fs_access WHERE id=? AND enabled=1').get(row.id)
    if(!rec)continue
    const principal=identity(rec,s),current=grant.get(principal)
    candidates.push({id:row.id,name:row.name,role:roles[row.role],code:row.code||'',artist:row.role===2,active:!!current,alias:current?.alias||'',principal})
   }
   if(b.action==='list')return {stamp,aliases,users:candidates.map(({principal,...row})=>row),history:db.prepare('SELECT at,actor,target,action,alias FROM analysis_history ORDER BY id DESC LIMIT 30').all()}
   const t=candidates.find(x=>x.id===b.id)
   check(t&&typeof b.enabled==='boolean','请选择有效身份',400)
   const alias=t.artist&&b.enabled?b.alias:null
   if(t.artist&&b.enabled)check(aliases.includes(alias),'需核对历史化妆师姓名',400)
   db.exec('BEGIN IMMEDIATE')
   try{
    if(alias)check(!db.prepare('SELECT 1 FROM analysis_grants WHERE alias=? AND principal<>?').get(alias,t.principal),'该姓名已绑定其他身份',409)
    if(b.enabled)db.prepare('INSERT OR REPLACE INTO analysis_grants VALUES(?,?)').run(t.principal,alias)
    else db.prepare('DELETE FROM analysis_grants WHERE principal=?').run(t.principal)
    db.prepare('INSERT INTO analysis_history(actor,target,action,alias) VALUES(?,?,?,?)').run(u.display||u.name,t.name+' · '+t.role+' #'+t.id,b.enabled?'开通':'关闭',alias||t.alias)
    db.exec('COMMIT')
   }catch(e){db.exec('ROLLBACK');throw e}
   return {ok:true}
  }
  check(b.action==='open','不支持的操作',400)
  const scoped=project(data,u,s,access?.alias)
  let html=''
  if(scoped[1].length){
   html=template.replace('SHARED_PAYLOAD',gzipSync(JSON.stringify(scoped),{level:1}).toString('base64'))
   if(u.role===1||u.role===2){
    html=html.replace('function select(i){','function select(i){i='+(u.role-1)+';').replace('<nav role=', '<style>#'+(u.role===1?'art':'op')+'{display:none}</style><nav role=')
   }
  }
  return {html,stamp,admin,hasEvidence:!!evidence,role:roles[u.role],name:u.display||u.name}
 }
}
module.exports={setup,project,load}
