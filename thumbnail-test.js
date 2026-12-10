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
 const calls = path.join(root, 'sharp-calls');
 const instrumentedSharp = path.join(root, 'sharp.cjs');
 fs.writeFileSync(instrumentedSharp, `
   const sharp = require(${JSON.stringify(require.resolve('sharp'))});
   module.exports = new Proxy(sharp, {
     apply(target, self, args) {
       require('node:fs').appendFileSync(${JSON.stringify(calls)}, 'x');
       return Reflect.apply(target, self, args);
     }
   });
 `);
 const child = spawn(process.execPath,[path.join(__dirname,'server.js')],{env:{...process.env,PORT:'0',ATLAS_VAULT:vault,ATLAS_STATE_DIR:state,ATLAS_PUBLIC_URL:origin,ATLAS_THUMB_DIR:thumbs,ATLAS_SHARP_MODULE:instrumentedSharp},stdio:['ignore','pipe','pipe']});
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
  for (const route of ['/files/resources/cover.png?w=320', '/api/cover?path=cover.md&w=320']) {
    const before = fs.statSync(calls).size;
    const bodies = await Promise.all(Array.from({length: 8}, async () => {
      const response = await get(route);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('content-type'), 'image/jpeg');
      return Buffer.from(await response.arrayBuffer());
    }));
    assert.ok(bodies.every(body => body.equals(bodies[0])));
    assert.equal(fs.statSync(calls).size - before, 1, 'concurrent requests should render once');
  }
  const first=await get('/files/resources/cover.png?w=600');const etag=first.headers.get('etag');await first.arrayBuffer();
  const bucket=await get('/files/resources/cover.png?w=599');assert.equal(bucket.headers.get('etag'),etag);await bucket.arrayBuffer();
  const source=await get('/files/resources/cover.png');assert.equal(source.headers.get('content-type'),'image/png');assert.deepEqual(Buffer.from(await source.arrayBuffer()),original);
  await sharp({create:{width:900,height:1400,channels:3,background:'blue'}}).png().toFile(image);
  const changed=await get('/files/resources/cover.png?w=600',{'If-None-Match':etag});assert.equal(changed.status,200);assert.notEqual(changed.headers.get('etag'),etag);
  // Atomic replacements can preserve both byte length and mtime.
  const fixedTime = new Date(1700000000000);
  const colors = [];
  for (const background of ['red', 'green']) {
    const png = await sharp({create:{width:100,height:100,channels:3,background}}).png().toBuffer();
    const padded = Buffer.alloc(4096);
    png.copy(padded);
    fs.writeFileSync(image + '.new', padded);
    fs.utimesSync(image + '.new', fixedTime, fixedTime);
    fs.renameSync(image + '.new', image);
    const response = await get('/files/resources/cover.png?w=80');
    assert.equal(response.status, 200);
    colors.push(Buffer.from(await response.arrayBuffer()));
  }
  assert.notDeepEqual(colors[0], colors[1], 'same-size replacements must refresh thumbnail bytes');
  assert.ok(fs.readdirSync(thumbs).length>=3);assert.ok(fs.readdirSync(thumbs).every(n=> (fs.statSync(path.join(thumbs,n)).mode&0o777)===0o600));
  console.log('PASS: both thumbnail routes, dimensions/size, private auth, original preservation, bounded width variants, ETag revalidation, concurrent render coalescing, same-size replacements and protected disk cache');
 } finally {child.kill();await exited;fs.rmSync(root,{recursive:true,force:true});}
})().catch(e=>{console.error(e);process.exitCode=1;});
