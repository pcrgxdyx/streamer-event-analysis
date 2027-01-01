const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),z=require('node:zlib')
if(!process.argv[2]||!process.argv[3])throw Error('Usage: node package_preview.cjs INPUT NEW_OUTPUT')
const src=path.resolve(process.argv[2]),out=path.resolve(process.argv[3])
if(fs.existsSync(out)||out.startsWith(src+path.sep))throw Error('请使用输入目录以外的全新输出目录')
fs.mkdirSync(out,{recursive:true})
const keyFile=path.join(src,'preview-entry.local')
if(!fs.existsSync(keyFile))fs.writeFileSync(keyFile,crypto.randomBytes(32).toString('base64url'),{flag:'wx'})
const key=fs.readFileSync(keyFile,'utf8')
function write(n,x){fs.writeFileSync(path.join(out,n),x)}
function pack(n,x){
 const iv=crypto.randomBytes(12),enc=crypto.createCipheriv('aes-256-gcm',Buffer.from(key,'base64url'),iv)
 const data=Buffer.concat([enc.update(z.gzipSync(x)),enc.final()])
 write(n+'.bin',Buffer.concat([iv,enc.getAuthTag(),data]))
}
write('fingerprint.txt',crypto.createHash('sha256').update(key).digest('hex'))
write('package.json',JSON.stringify({name:'live-insights-preview',private:true,version:'1.0.0',scripts:{start:'node server.cjs'}}))
const read=f=>fs.readFileSync(path.resolve(__dirname,f),'utf8').replace(/^\uFEFF/,'')
write('server.cjs',read('cloud_preview.cjs'))
write('platform.cjs',read('platform.cjs'))
write('insights_workspace.cjs',read('insights_workspace.cjs'))
write('insights_core.cjs',read('insights_core.cjs'))
for(const f of ['platform.html','tuner.html','evidence.html','calendar.html','evidence.cjs','access_demo.cjs','access.cjs','access.html']){
 let s=read(f).replace('本机管理员预览','专属链接预览').replace('读取失败，请重新核验飞书或刷新重试','图片未同步或暂时不可用').replace('图片读取失败，点击图号重试','该图片尚未同步至预览版')
 if(f==='calendar.html')s=s.replace('async function api(action,o={}){',`async function api(action,o={}){
 const k='cloud-stars-v1-'+(o.host||id),notes=JSON.parse(localStorage.getItem(k)||'{}')
 if(action==='save'){
 if(o.primary&&o.mark)for(const e of Object.values(notes))e.primary=false
 notes[o.day]={...o,primary:o.mark&&o.primary,time:new Date().toISOString(),by:'浏览器'}
 localStorage.setItem(k,JSON.stringify(notes));return notes
 }
 `).replace('return r.json()}','const result=await r.json();if(action==="load")result.notes=notes;return result}').replace('这里保存你手动收藏','收藏保存在当前浏览器。这里保存你手动收藏')
 write(f,s)
}
fs.mkdirSync(path.join(out,'demo-output'),{recursive:true})
write('demo-output/综合看板.html',read('demo-output/综合看板.html'))
pack('analytics',fs.readFileSync(path.join(src,'platform-private.html')))
const archive=path.join(src,'archive.html')
pack('archive',fs.readFileSync(fs.existsSync(archive)?archive:path.join(out,'demo-output/综合看板.html')))
pack('calendar',fs.readFileSync(path.join(src,'calendar.json')))
const media=JSON.parse(read(path.join(src,'private.json')))
let n=0
for(const e of media.rows)e.files=e.files.map((token,i)=>{
 const f=path.join(src,'private-cache',e.id+'_'+i+'_'+token)
 if(!fs.existsSync(f))return null
 const img=require('child_process').execFileSync('python',['-c','from PIL import Image;import sys;im=Image.open(sys.argv[1]);im.thumbnail((1080,1440));im.save(sys.stdout.buffer,"WEBP",quality=83)',f],{maxBuffer:8e6,windowsHide:true})
 pack('img'+(++n),img);return n
})
pack('media',JSON.stringify(media))
console.log('preview ready',n)
