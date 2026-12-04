'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const {spawn} = require('node:child_process');
const sharp = require('sharp');
(async () => {
 const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-thumbs-'));
 const vault = path.join(root, 'vault'), state = path.join(root, 'state'), thumbs = path.join(root, 'thumbs');
 fs.mkdirSync(path.join(vault, 'notes'), {recursive:true}); fs.mkdirSync(path.join(vault, 'resources'));
 const original = await sharp(crypto.randomBytes(900*1400*3),{raw:{width:900,height:1400,channels:3}}).png().toBuffer();
 const image = path.join(vault,'resources','cover.png'); fs.writeFileSync(image, original);
 fs.writeFileSync(path.join(vault,'notes','cover.md'), '# Cover\n![](data:image/png;base64,'+original.toString('base64')+')');
 const origin = 'https://note.lrwei91.cn';
 const child = spawn(process.execPath,[path.join(__dirname,'server.js')],{env:{...process.env,PORT:'0',ATLAS_VAULT:vault,ATLAS_STATE_DIR:state,ATLAS_PUBLIC_URL:origin,ATLAS_THUMB_DIR:thumbs},stdio:['ignore','pipe','pipe']});
 const exited = new Promise(resolve => child.once('exit', resolve));
 try {
  const base = await new Promise((resolve,reject)=>{
   const timer=setTimeout(()=>reject(Error('startup timeout')),10000);
   child.stdout.on('data',b=>{const m=String(b).match(/http:\/\/localhost:(\d+)/);if(m){clearTimeout(timer);resolve('http://localhost:'+m[1]);}});
   child.once('exit',()=>{clearTimeout(timer);reject(Error('server exited'));});
  });
  const setup=await fetch(base+'/auth/setup',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({username:'test-admin',password:crypto.randomBytes(18).toString('hex'),setupToken:fs.readFileSync(path.join(state,'setup-token'),'utf8')})});
  assert.equal(setup.status,200);const cookie=setup.headers.get('set-cookie').split(';')[0];
  const get=(route,extra={})=>fetch(base+route,{headers:{Cookie:cookie,...extra}});
  assert.equal((await fetch(base+'/files/resources/cover.png?w=600')).status,401);
  for(const route of ['/files/resources/cover.png?w=600','/api/cover?path=cover.md&w=600']) {
   const r=await get(route);assert.equal(r.status,200);assert.equal(r.headers.get('content-type'),'image/jpeg');assert.equal(r.headers.get('cache-control'),'private, no-cache');
   const body=Buffer.from(await r.arrayBuffer()),meta=await sharp(body).metadata();assert.ok(meta.width<=600 && meta.height<=1200);assert.ok(body.length<original.length/2);
   assert.equal((await get(route,{'If-None-Match':r.headers.get('etag')})).status,304);
  }
  const first=await get('/files/resources/cover.png?w=600');const etag=first.headers.get('etag');await first.arrayBuffer();
  const bucket=await get('/files/resources/cover.png?w=599');assert.equal(bucket.headers.get('etag'),etag);await bucket.arrayBuffer();
  const source=await get('/files/resources/cover.png');assert.equal(source.headers.get('content-type'),'image/png');assert.deepEqual(Buffer.from(await source.arrayBuffer()),original);
  await sharp({create:{width:900,height:1400,channels:3,background:'blue'}}).png().toFile(image);
  const changed=await get('/files/resources/cover.png?w=600',{'If-None-Match':etag});assert.equal(changed.status,200);assert.notEqual(changed.headers.get('etag'),etag);
  assert.ok(fs.readdirSync(thumbs).length>=3);assert.ok(fs.readdirSync(thumbs).every(n=> (fs.statSync(path.join(thumbs,n)).mode&0o777)===0o600));
  console.log('PASS: both thumbnail routes, dimensions/size, private auth, original preservation, bounded width variants, ETag revalidation and protected disk cache');
 } finally {child.kill();await exited;fs.rmSync(root,{recursive:true,force:true});}
})().catch(e=>{console.error(e);process.exitCode=1;});
