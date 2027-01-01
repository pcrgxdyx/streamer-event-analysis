const fs=require('node:fs'),path=require('node:path')
module.exports=({root,media,people,metrics,unpack})=>{
 const file=n=>path.join(__dirname,n)
 const sample=file('demo-output/综合看板.html')
 const legacy=path.join(root,'..','综合版','综合看板.html')
 const archive=fs.existsSync(path.join(root,'archive.html'))?path.join(root,'archive.html'):
  (path.basename(root)!=='calendar-demo'&&fs.existsSync(legacy)?legacy:sample)
 const pages=new Map(Object.entries({'/':file('platform.html'),'/calendar':file('calendar.html'),'/overview':file('overview.html'),'/analytics':path.join(root,'platform-private.html'),'/archive':archive,'/services':file('evidence.html'),'/tuner':file('tuner.html'),'/permissions':file('access.html')}))
 let fixture,tunes
 function tuning(){
  return tunes??=media.data.rows.filter(e=>e.kind==='调试').map(({host,date,time,person,style,end,reason,days,photos})=>{
   const p=people[host],before=Object.entries(p?.days||{}).filter(([d])=>d<date).sort(([a],[b])=>b.localeCompare(a))
   const pre=metrics.map((_,i)=>{
    const a=before.map(([,v])=>v[i]).filter(v=>v>0).slice(0,7)
    return a.length===7?a.reduce((s,v)=>s+v,0)/7:null
   })
   return {host,date,time,person,style,end,reason,days:days||[],photos,pre,name:p?.nickname}
  })
 }
 return async(req,res,host)=>{
  const u=new URL(req.url,'http://'+host),k=u.pathname
  if(req.method==='GET'&&pages.has(k)){
   const packed=unpack&&({'/analytics':'analytics','/archive':'archive'})[k]
   let page=packed?unpack(packed).toString('utf8'):fs.readFileSync(pages.get(k),'utf8')
   if(k==='/services')page=page.replace("fetch('/api/analysis'","fetch('/media-api'")
   if(k==='/permissions')page=page.replace('demo=false','demo=true')
   res.writeHead(200,{'Content-Type':'text/html;charset=utf-8'});res.end(page);return true
  }
  if(!['/media-api','/api/analysis','/tuner-data'].includes(k))return false
  res.setHeader('Content-Type','application/json')
  try{
   if(req.method!=='POST'||(!unpack&&req.headers.origin!=='http://'+host)||req.headers['x-booking']!=='1')throw Error()
   let body='';req.setEncoding('utf8')
   for await(const chunk of req){body+=chunk;if(body.length>4096)throw Error()}
   const b=JSON.parse(body)
   let value
   if(k==='/api/analysis'){
    fixture??=require('./access_demo.cjs')(file('demo-output/综合看板.html'))
    value=fixture.call(Number(u.searchParams.get('demo')||4),b)
   }else if(k==='/tuner-data')value={metrics,rows:tuning()}
   else value=await media.request({role:'admin'},b)
   res.end(JSON.stringify(value))
  }catch(e){res.statusCode=e.status||400;res.end(JSON.stringify({error:'请求未完成，请检查数据或重试'}))}
  return true
 }
}
