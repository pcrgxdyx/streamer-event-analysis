const {scope,endpoint}=require('./evidence.cjs')
const assert=require('node:assert/strict')
const rows=[['t1','调试','甲','A',''],['t2','调试','乙','A',''],['m1','化妆','丙','A','t1'],['m2','化妆','丁','A','t2'],['m3','化妆','丁','B','']].map(([id,kind,person,host,link])=>({id,kind,person,host,link,files:['secret'],days:[[1]]}))
const source={rows,metrics:[]}
for(const [auth,want] of [[{role:'artist',name:'丙'},['t1','m1']],[{role:'tuner',name:'乙'},['t2','m2']],[{role:'operator',hosts:new Set(['A'])},['t1','t2','m1','m2']],[{role:'operator',hosts:new Set(['B'])},['m3']],[{},[]]]){
 const visible=scope(source,auth).payload.rows
 assert.deepEqual(visible.map(x=>x.id),want)
 for(const item of visible){assert(!item.files);if(item.related)assert(!item.days)}
 for(const e of rows){
  const read=()=>endpoint(source,auth,{action:'photo',id:e.id,index:0},()=>true)
  if(want.includes(e.id))assert(read());else assert.throws(read)
 }
}
console.log('photo scope OK')
