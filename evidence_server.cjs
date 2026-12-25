const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),{execFile}=require('node:child_process'),{promisify}=require('node:util')
const {endpoint}=require('./evidence.cjs')
function setup(root,local=false){
 const data=JSON.parse(fs.readFileSync(path.join(root,'private.json'),'utf8'))
 async function read(e,i){
  if(!local){
   const raw=fs.readFileSync(path.join(root,'private-cache',e.id+'_'+i+'_'+e.files[i]))
   return encode(raw)
  }
  const {stdout}=await promisify(execFile)('python',[path.join(__dirname,'photo_read.py'),root,e.id,String(i)],{encoding:'buffer',windowsHide:true,timeout:55000,maxBuffer:32*1024*1024})
  return encode(stdout)
 }
 function encode(stdout){
  const type=stdout[0]===255&&stdout[1]===216?'jpeg':stdout[0]===137?'png':stdout.toString('ascii',8,12)==='WEBP'?'webp':stdout.toString('ascii',0,3)==='GIF'?'gif':null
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
