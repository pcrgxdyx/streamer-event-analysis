// Synthetic localhost demo only. Never accepts external data or booking sessions.
const {DatabaseSync}=require('node:sqlite'),fs=require('node:fs'),http=require('node:http')
const {load,setup}=require('./access.cjs')
function fixture(file){
 const db=new DatabaseSync(':memory:')
 db.exec('CREATE TABLE fs_access(id INTEGER,uid TEXT,role INTEGER,code TEXT,ref INTEGER,enabled INTEGER,name TEXT)')
 const names=['','小林','小夏','访客','管理员','业务负责人','小陈','小溪','小青']
 for(const id of [1,2,3,4,5,6,7,8]){
  db.prepare('INSERT INTO fs_access VALUES(?,?,?,?,?,1,?)').run(id,'test-'+id,id===6?1:id>6?2:id,'code'+id,id===6||id===7?1:id===8?2:0,names[id])
 }
 const users=()=>db.prepare('SELECT *,1 AS valid FROM fs_access').all()
 const user=id=>users().find(x=>x.id===id)
 const s={accounts:[user(1),user(6)],people:[user(2),user(7),user(8)],hosts:[{op:0,code:'001'},{op:1,code:'002'}]}
 const {data,template}=load(file),[a,orig,chart]=data
 const rows=[],events={},profiles={},days={}
 for(const host of ['001','002']){
  events[host]=[]
  for(const [k,v] of Object.entries(chart.days))days[host+k.slice(3)]=v
  for(let i=0;i<7;i++){
   const name=host==='002'?'小溪':i<3?'小夏':i<5?'小溪':'小青',key=host+'-'+i
   profiles['化妆|'+key]=['演示主播'+host,host==='001'?'小林':'小陈',name,'松江']
   for(const r of orig.filter(x=>x[0]==='化妆')){
    let v=[...r];v[1]=key;v[2]=host;v[3]=v[3].slice(0,11)+(10+i)+':00:00';v[5]='';v[15]=6
    rows.push(v)
   }
   events[host].push([rows.at(-1)[3],'化妆',key,rows.at(-1)[4]])
  }
 }
 Object.assign(a,{事件数:14,主播数:2,分类:{化妆:14},事件范围:['2026-02-01','2026-02-01']})
 const source=[a,rows,{profiles,days,events}]
 const api=setup({data:source,template,db,listUsers:users})
 const call=(id,b)=>api(user(id),s,b,1)
 for(const id of [1,2,5])call(4,{action:'set',id,enabled:true,alias:'小夏'})
 return {call,s,user,source}
}
module.exports=fixture
if(require.main===module){
 const {call}=fixture(require('path').join(__dirname,'demo-output','综合看板.html'))
 const page=fs.readFileSync(__dirname+'/access.html','utf8').replace('demo=false','demo=true')
 const host='127.0.0.1:18761'
 http.createServer(async(req,res)=>{
  res.setHeader('Cache-Control','no-store')
  try{
   if(req.headers.host!==host)throw Error()
   const url=new URL(req.url,'http://'+host)
   if(req.method==='GET'&&url.pathname==='/'){res.writeHead(200,{'Content-Type':'text/html;charset=utf-8'});return res.end(page)}
   if(req.method!=='POST'||req.headers.origin!=='http://'+host||url.pathname!=='/api/analysis'||req.headers['x-booking']!=='1')throw Error()
   let body='';for await(const chunk of req){body+=chunk;if(body.length>4096)throw Error()}
   const answer=call(Number(url.searchParams.get('demo')||4),JSON.parse(body))
   res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify(answer))
  }catch(e){res.writeHead(e.status||400);res.end(JSON.stringify({error:e.message}))}
 }).listen(18761,'127.0.0.1')
}
