'use strict'
const fs=require('node:fs')
function scope(source,auth){
 const {role,name,hosts}=auth, full=['admin','viewer'].includes(role)
 const own=source.rows.filter(x=>full||role==='operator'&&hosts?.has(x.host)||name&&name!=='未登记'&&x.person===name&&x.kind===({artist:'化妆',tuner:'调试'})[role])
 const direct=new Set(own.map(x=>x.id)),linked=new Set(own.map(x=>x.link).filter(Boolean))
 const rows=[],allowed=new Map()
 for(const e of source.rows){
  const mine=direct.has(e.id)
  if(!mine&&!linked.has(e.id)&&!direct.has(e.link))continue
  const {files,days,...r}=e
  if(!mine){
   r.person='关联'+e.kind+'服务';r.related=true
   if(!direct.has(r.link))r.link=''
  }else if(days)r.days=days
  rows.push(r);allowed.set(e.id,e)
 }
 return {payload:{rows,metrics:source.metrics},allowed}
}
function endpoint(source,auth,b,read){
 const {payload,allowed}=scope(source,auth)
 if(b.action==='records')return payload
 const e=allowed.get(b.id)
 if(b.action!=='photo'||!e||!Number.isInteger(b.index)||!e.files[b.index])throw Object.assign(Error('无可查看图片'),{status:403})
 return read(e,b.index)
}
module.exports={scope,endpoint}
