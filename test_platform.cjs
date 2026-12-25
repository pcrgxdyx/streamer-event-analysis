// Run after building the synthetic calendar-demo and demo-output fixtures.
const assert=require('node:assert/strict')
const http=require('node:http'),path=require('node:path')
const root=path.resolve('calendar-demo')
const {people,metrics}=require(path.join(root,'calendar.json'))
const media=require('./evidence_server.cjs')(root,false)
const route=require('./platform.cjs')({root,media,people,metrics})
const server=http.createServer(async(req,res)=>{
 try{if(!await route(req,res,req.headers.host))res.writeHead(404).end()}
 catch(e){console.error(e);res.writeHead(500).end()}
})
server.listen(0,'127.0.0.1',async()=>{
 try{
  const origin='http://127.0.0.1:'+server.address().port
  for(const [url,tag] of Object.entries({'/':'调试师端','/calendar':'我的收藏','/analytics':'运营分析','/archive':'化妆师分析','/services':'进入当日复盘','/permissions':'demo=true','/tuner':'调试效果与归属'})){
   const page=await fetch(origin+url)
   assert.equal(page.status,200,url)
   assert.ok((await page.text()).includes(tag),url)
  }
  const post=(url,body={})=>fetch(origin+url,{method:'POST',headers:{origin,'X-Booking':'1'},body:JSON.stringify(body)}).then(r=>r.json())
  const {rows}=await post('/tuner-data')
  assert.equal(rows.length,2)
  const first=rows.find(r=>r.date==='2026-12-01'),last=rows.find(r=>r.date==='2026-12-20')
  assert.equal(first.pre[0],null)
  assert.equal(first.end,'2026-12-19')
  assert.ok(Math.abs(last.pre[0]-800/7)<1e-9)
  assert.ok(last.days.every(([day])=>day>=last.date))
  const records=await post('/media-api',{action:'records'})
  assert.equal(records.rows.length,3)
  assert.ok(records.rows.every(row=>!Object.hasOwn(row,'files')))
  const demo=await post('/api/analysis?demo=4',{action:'list'})
  assert.ok(!demo.error)
  console.log('Four views and synthetic data checks passed')
 }finally{server.close()}
})
