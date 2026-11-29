import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import WebSocket from 'ws';
import * as Y from 'yjs';
import {Sha256,CHUNK_BYTES,hashSource} from '../src/v3/sha256.mjs';
import {BlobStore} from '../src/v3/blob-store.mjs';
import {BlobTransfer} from '../src/v3/blob-client.mjs';
import {createVaultServerV3} from '../src/v3/server.mjs';
import {VaultClientV3} from '../src/v3/client.mjs';
import {VaultClient,vaultCloseStatus} from '../src/vault-client.mjs';
import {put,remove,content,validate} from '../src/v3/model.mjs';
const token='synthetic-v3-only-credential-'.repeat(2);
const wait=async f=>{for(let i=0;i<300;i++){if(f())return;await new Promise(r=>setTimeout(r,10));}throw Error('Timeout');};
const source=bytes=>({size:bytes.length,read:async(p,n)=>bytes.subarray(p,p+n)});
function temp(t){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lab-v3-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return dir;}
async function setup(t,options={}){const dir=temp(t);let server=await createVaultServerV3({dir,token,...options});const clients=[];t.after(async()=>{for(const c of clients)await c.close();await server.close();});async function add(opts={}){const c=new VaultClientV3({url:'ws://127.0.0.1:'+server.port,token,WebSocketImpl:WebSocket,...opts});clients.push(c);c.connect();await wait(()=>c.ready);return c;}return {dir,add,get server(){return server;},async restart(){const port=server.port;await server.close();await wait(()=>clients.every(c=>!c.ready));server=await createVaultServerV3({dir,token,port,...options});}};}
test('a legacy handshake timeout retries and preserves the same document, cache and pending version', async t => {
 const {DiskBlobCache}=await import('../src/v3/disk-cache.mjs');
 const fixture=await setup(t);
 const cache=new DiskBlobCache(path.join(fixture.dir,'handshake-timeout-cache'));
 let withholdHello=false,persistedPending;
 let timeoutReported;
 const timeoutStatus=new Promise(resolve=>{timeoutReported=resolve;});
 class SlowHelloSocket extends WebSocket {
  send(data,...args){
   if(withholdHello&&JSON.parse(data).type==='hello'){withholdHello=false;return;}
   return super.send(data,...args);
  }
 }
 const client=await fixture.add({
  WebSocketImpl:SlowHelloSocket,
  blobCache:cache,
  onPersist:async state=>{fs.writeFileSync(path.join(fixture.dir,'handshake-client-state'),state);},
  onPending:async pending=>{persistedPending=structuredClone(pending);},
  onStatus:status=>{if(status.includes('握手超时'))timeoutReported();},
 });
 const pathName='timeout-pending.md';
 const bytes=new TextEncoder().encode('Synthetic pending version');
 await client.stageFile(pathName,source(bytes));
 const saved=structuredClone(persistedPending);
 const doc=client.doc, outbox=client.localOutbox;
 withholdHello=true;
 assert(client.resume());
 const failedSocket=client.ws;
 await Promise.race([
  timeoutStatus,
  new Promise((_,reject)=>{const timer=setTimeout(()=>reject(Error('Server timeout not reported')),7000);timer.unref();}),
 ]);
 assert.equal(client.connectionNotice,'handshake-timeout');
 assert.equal(client.terminalCloseCode,undefined);
 assert.notEqual(client.timer,undefined);
 await client.checkConnection();
 assert.equal(client.ws,failedSocket,'watchdog honors scheduled retry');
 await wait(()=>client.ready&&client.ws!==failedSocket);
 assert.equal(client.doc,doc);
 assert.equal(client.localOutbox,outbox);
 assert.equal(client.connectionNotice,undefined);
 assert.deepEqual(persistedPending,saved);
 assert.deepEqual(await cache.source(saved.items[0]).read(0,bytes.length),bytes);
 await client.flushPending();
 assert.equal(content(fixture.server.doc,pathName).version,saved.items[0].version);
});

test('only explicit credential rejection stops retries for an authentication close', async t => {
 const fixture=await setup(t);
 const client=new VaultClientV3({
  url:'ws://127.0.0.1:'+fixture.server.port,token:'different-synthetic-credential'.repeat(2),WebSocketImpl:WebSocket,
 });
 t.after(()=>client.close());
 client.connect();
 await wait(()=>client.terminalCloseCode===4401);
 const rejectedSocket=client.ws;
 assert.equal(client.connectionNotice,'credentials');
 assert.match(client.syncStatus,/服务器拒绝同步令牌/);
 assert.equal(client.timer,undefined);
 assert.equal(client.resume(),false);
 await client.checkConnection();
 assert.equal(client.ws,rejectedSocket);
 assert.equal(vaultCloseStatus({code:4401,reason:''}).terminal,false);
 assert.equal(vaultCloseStatus({code:4401}).terminal,false);
 assert.equal(vaultCloseStatus({code:4400,reason:'Rejected update'}).terminal,true);
});

test('the desktop watchdog runs an overdue retry even if the renderer timer is stalled', async t => {
 const fixture=await setup(t);
 const client=await fixture.add();
 const original=client.ws;
 original.close();
 await wait(()=>!client.ready&&client.timer!==undefined);
 clearTimeout(client.timer);
 client.reconnectAt=Date.now()-1;
 await client.checkConnection();
 await wait(()=>client.ready&&client.ws!==original);
 assert.equal(client.timer,undefined);
});
for(const n of [0,1,55,56,63,64,65,32768,32769,1048576])test('incremental SHA-256 matches Node oracle '+n,async()=>{const b=new Uint8Array(n);for(let i=0;i<n;i++)b[i]=(i*17+31)%256;const h=new Sha256();for(let p=0;p<n;p+=131)h.update(b.subarray(p,p+131));assert.equal(h.hex(),createHash('sha256').update(b).digest('hex'));assert.equal(await hashSource(source(b)),createHash('sha256').update(b).digest('hex'));});
test('blob sidecar resumes fixed chunks across restart, verifies hash and reads on demand',async t=>{const dir=temp(t),b=new Uint8Array(CHUNK_BYTES*2+17).fill(42),hash=await hashSource(source(b));let s=new BlobStore(dir);await s.append(hash,b.length,0,b.subarray(0,CHUNK_BYTES));s=new BlobStore(dir);assert.equal(s.status(hash,b.length).offset,CHUNK_BYTES);await assert.rejects(s.append(hash,b.length,0,b.subarray(0,CHUNK_BYTES)),/offset/);await s.append(hash,b.length,CHUNK_BYTES,b.subarray(CHUNK_BYTES,CHUNK_BYTES*2));await s.append(hash,b.length,CHUNK_BYTES*2,b.subarray(CHUNK_BYTES*2));assert(s.has(hash,b.length));assert.deepEqual(s.read(hash,CHUNK_BYTES*2),Buffer.from(b.subarray(CHUNK_BYTES*2)));assert(!fs.readdirSync(dir).some(f=>f.endsWith('.part')));});
test('blob sidecar rejects hash mismatch, oversized chunks, quotas and path traversal',async t=>{const s=new BlobStore(temp(t),{maxBytes:10,maxFiles:1}),b=new Uint8Array([1,2,3]),hash=await hashSource(source(b));assert.throws(()=>s.read('../escape',0),/hash/);await assert.rejects(s.append(hash,20,0,new Uint8Array(20)),/quota/);await assert.rejects(s.append('0'.repeat(64),3,0,b),/hash mismatch/);assert(!s.has('0'.repeat(64),3));await s.append(hash,3,0,b);const hash2=await hashSource(source(new Uint8Array([2])));await assert.rejects(s.append(hash2,1,0,new Uint8Array([2])),/quota/);});
test('V3 uploads referenced image, downloads via bounded sink; JSON and Yjs contain refs only',async t=>{const e=await setup(t);let saved='';const a=await e.add({onPersist:s=>saved=s,persistDelayMs:5}),b=await e.add();const bytes=new Uint8Array(CHUNK_BYTES*3+9).fill(19),ref=await a.putImage('图片/测试.png',source(bytes));put(a.doc,'图文.md',{kind:'text',data:'![[图片/测试.png]]'});await wait(()=>content(b.doc,'图片/测试.png')?.hash===ref.hash&&content(b.doc,'图文.md'));let disk=new Uint8Array(0),maxRead=0,maxWrite=0;const sink={length:async()=>disk.length,write:async(p,b)=>{assert.equal(p,disk.length);maxWrite=Math.max(maxWrite,b.length);const next=new Uint8Array(p+b.length);next.set(disk);next.set(b,p);disk=next;},read:async(p,n)=>{maxRead=Math.max(maxRead,n);return disk.subarray(p,p+n);}};await b.downloadImage('图片/测试.png',sink);assert.deepEqual(disk,bytes);assert(maxRead<=CHUNK_BYTES&&maxWrite<=CHUNK_BYTES);await new Promise(r=>setTimeout(r,15));assert(Y.encodeStateAsUpdate(a.doc).length<3000);assert(saved.length<5000);assert(fs.statSync(path.join(e.dir,'vault-v3-files.json')).size<10000);assert(e.server.blobs.has(ref.hash,bytes.length));assert.equal(Object.hasOwn(content(b.doc,'图片/测试.png'),'data'),false);});
test('V3 aborted upload resumes at durable offset after server restart without publishing partial reference',async t=>{const e=await setup(t),a=await e.add(),bytes=new Uint8Array(CHUNK_BYTES*4+3).fill(33),abort=new AbortController();await assert.rejects(a.putImage('续传.png',source(bytes),{signal:abort.signal,onProgress:n=>{if(n>=CHUNK_BYTES)abort.abort();}}));assert.equal(content(e.server.doc,'续传.png'),null);const hash=await hashSource(source(bytes));assert.equal(e.server.blobs.status(hash,bytes.length).offset,CHUNK_BYTES);const id=e.server.serverId;await e.restart();await wait(()=>a.ready);const offsets=[],original=a.blobs.fetch;a.blobs.fetch=(u,o)=>{if(o?.method==='PUT')offsets.push(Number(new URL(u).searchParams.get('offset')));return original(u,o);};const ref=await a.putImage('续传.png',source(bytes));assert.equal(ref.hash,hash);assert.equal(offsets[0],CHUNK_BYTES);assert.equal(e.server.serverId,id);await wait(()=>content(e.server.doc,'续传.png'));});
test('V3 same-path concurrent images retain both blobs in history; deleted image restores as new version',async t=>{const e=await setup(t),a=await e.add(),b=await e.add();const one=await a.blobs.upload(source(new Uint8Array([1,2,3]))),two=await b.blobs.upload(source(new Uint8Array([4,5,6])));put(a.doc,'冲突.png',{kind:'image',...one});put(b.doc,'冲突.png',{kind:'image',...two});await wait(()=>e.server.doc.getMap('blobVersions').size===2);let h=await a.request('history',{path:'冲突.png'});assert(h.some(v=>v.hash===one.hash));assert(h.some(v=>v.hash===two.hash));remove(a.doc,'冲突.png');await wait(()=>content(e.server.doc,'冲突.png')===null);await a.request('restore',{path:'冲突.png',version:h.find(v=>v.hash===one.hash).id});await wait(()=>content(b.doc,'冲突.png')?.hash===one.hash);h=await a.request('history',{path:'冲突.png'});assert.equal(h.at(-1).hash,one.hash);assert(e.server.blobs.has(two.hash,two.size));});
test('V3 rejects missing blobs and binary inline metadata',async()=>{const d=new Y.Doc();put(d,'缺失.png',{kind:'image',hash:'0'.repeat(64),size:3});assert.throws(()=>validate(d,()=>false),/not durably uploaded/);d.getMap('files').set('缺失.png',{...d.getMap('files').get('缺失.png'),data:'AQID'});assert.throws(()=>validate(d),/metadata/);d.destroy();});
test('V2 client is safely rejected by V3 server; V3 rejects V2 store directory',async t=>{const e=await setup(t),c=new VaultClient({url:'ws://127.0.0.1:'+e.server.port,token,WebSocketImpl:WebSocket});t.after(()=>c.close());c.connect();await wait(()=>c.ws.readyState===3);assert.equal(c.ready,false);assert.equal(e.server.doc.getMap('files').size,0);const dir=temp(t);fs.writeFileSync(path.join(dir,'vault-v2.json'),'{}');await assert.rejects(createVaultServerV3({dir,token}),/new empty V3/);});
test('blob identity mismatch is rejected before reading/uploading source; wrong auth rejected',async t=>{const e=await setup(t),a=await e.add();let reads=0;const transfer=new BlobTransfer({url:'http://127.0.0.1:'+e.server.port,token,serverId:'different'});await assert.rejects(transfer.upload({size:1,read:async()=>{reads++;return new Uint8Array([1]);}}),/identity mismatch/);assert.equal(reads,0);const r=await fetch('http://127.0.0.1:'+e.server.port+'/v3/identity',{headers:{Authorization:'Bearer wrong'}});assert.equal(r.status,401);assert.equal(fs.readdirSync(path.join(e.dir,'blobs')).length,0);assert(a.ready);});
test('blob transfers defer concurrent sources until the active lane is released',async t=>{const e=await setup(t),a=await e.add();let release;const gate=new Promise(r=>release=r);t.after(()=>release());let entered=false,secondReads=0;const first=a.blobs.upload({size:1,read:async()=>{entered=true;await gate;return new Uint8Array([9]);}});await wait(()=>entered);const second=a.blobs.upload({size:1,read:async()=>{secondReads++;return new Uint8Array([1]);}});assert.equal(a.blobs.transferCount,2);assert.equal(secondReads,0);release();await first;await second;assert(secondReads>0);assert.equal(a.blobs.transferCount,0);});
test('offline cached upload survives client/cache reopen with metadata persistence and no binary in manifests',async t=>{const {DiskBlobCache,fileSource}=await import('../src/v3/disk-cache.mjs');const e=await setup(t),cacheDir=path.join(e.dir,'client-cache'),file=path.join(e.dir,'synthetic.png');fs.writeFileSync(file,new Uint8Array(CHUNK_BYTES*2+7).fill(55));let saved='',pending;const a=await e.add({blobCache:new DiskBlobCache(cacheDir),onPersist:s=>saved=s,onPending:async p=>pending=structuredClone(p)});const id=a.serverId;a.ws.close();await wait(()=>!a.ready);clearTimeout(a.timer);const f=fileSource(file);const ref=await a.stageImage('离线.png',f);f.close();fs.writeFileSync(file,'later local source changed');assert.equal(content(e.server.doc,'离线.png'),null);assert(JSON.stringify(pending).length<500);await a.close();const b=await e.add({state:saved,serverId:id,pending,blobCache:new DiskBlobCache(cacheDir),onPersist:async s=>saved=s,onPending:async p=>pending=structuredClone(p)});await b.flushPending();await wait(()=>content(e.server.doc,'离线.png')?.hash===ref.hash);assert.equal(pending.items.length,0);assert(saved);assert(e.server.blobs.has(ref.hash,ref.size));});
test('download abort retains durable cached prefix and resumes after cache reopen',async t=>{const {DiskBlobCache}=await import('../src/v3/disk-cache.mjs');const e=await setup(t),a=await e.add(),b=await e.add(),bytes=new Uint8Array(CHUNK_BYTES*3+5).fill(72),ref=await a.putImage('下载.png',source(bytes));await wait(()=>content(b.doc,'下载.png'));const dir=path.join(e.dir,'download-cache'),abort=new AbortController();let cache=new DiskBlobCache(dir);await assert.rejects(b.downloadImage('下载.png',cache.sink(ref),{signal:abort.signal,onProgress:n=>{if(n===CHUNK_BYTES)abort.abort();}}));cache=new DiskBlobCache(dir);assert.equal(cache.store.status(ref.hash,ref.size).offset,CHUNK_BYTES);await b.downloadImage('下载.png',cache.sink(ref));assert(cache.store.has(ref.hash,ref.size));assert.equal(await hashSource(cache.source(ref)),ref.hash);});
test('V3 text history and tombstones persist over service restart',async t=>{const e=await setup(t),a=await e.add();put(a.doc,'历史.md',{kind:'text',data:'first'});await wait(()=>content(e.server.doc,'历史.md'));const h=await a.request('history',{path:'历史.md'});put(a.doc,'历史.md',{kind:'text',data:'second'});await wait(()=>content(e.server.doc,'历史.md').data==='second');remove(a.doc,'历史.md');await wait(()=>content(e.server.doc,'历史.md')===null);const id=e.server.serverId;await e.restart();await wait(()=>a.ready);assert.equal(e.server.serverId,id);assert.equal(content(a.doc,'历史.md'),null);await a.request('restore',{path:'历史.md',version:h[0].id});await wait(()=>content(a.doc,'历史.md')?.data==='first');});
test('V3 base path retains HTTP and WebSocket prefix through chunk transfer',async t=>{const dir=temp(t),server=await createVaultServerV3({dir,token,basePath:'/vault-v3-test'}),c=new VaultClientV3({url:'ws://127.0.0.1:'+server.port+'/vault-v3-test',token,WebSocketImpl:WebSocket});t.after(async()=>{await c.close();await server.close();});c.connect();await wait(()=>c.ready);const ref=await c.putImage('前缀.png',source(new Uint8Array([11,22,33])));await wait(()=>content(server.doc,'前缀.png'));assert(server.blobs.has(ref.hash,ref.size));assert.equal((await fetch('http://127.0.0.1:'+server.port+'/v3/identity',{headers:{Authorization:'Bearer '+token}})).status,404);const preflight=await fetch('http://127.0.0.1:'+server.port+'/vault-v3-test/v3/identity',{method:'OPTIONS',headers:{Origin:'app://obsidian.md'}});assert.equal(preflight.status,204);assert.equal(preflight.headers.get('access-control-allow-origin'),'app://obsidian.md');});
test('V3 metadata client safely refuses older V2 service before upload',async t=>{const {createVaultServer}=await import('../src/vault-server.mjs');const server=await createVaultServer({dir:temp(t),token}),c=new VaultClientV3({url:'ws://127.0.0.1:'+server.port,token,WebSocketImpl:WebSocket});t.after(async()=>{await c.close();await server.close();});c.connect();await wait(()=>c.ws.readyState===3);assert.equal(c.ready,false);assert.equal(server.doc.getMap('files').size,0);});
test('HTTP oversized attachment frame is rejected without partial creation and unknown origin denied',async t=>{const e=await setup(t),url='http://127.0.0.1:'+e.server.port+'/v3/blobs/'+'0'.repeat(64)+'?size=40000&offset=0';const r=await fetch(url,{method:'PUT',headers:{Authorization:'Bearer '+token},body:new Uint8Array(CHUNK_BYTES+1)});assert.equal(r.status,400);assert.equal(fs.readdirSync(path.join(e.dir,'blobs')).length,0);const denied=await fetch(url,{headers:{Origin:'https://invalid.example',Authorization:'Bearer '+token}});assert.equal(denied.status,403);});
test('immutable pending version replay after a later tombstone cannot resurrect the image',async()=>{const d=new Y.Doc(),v={kind:'image',hash:'a'.repeat(64),size:3,version:crypto.randomUUID()};put(d,'已删.png',v);remove(d,'已删.png');put(d,'已删.png',v);assert.equal(content(d,'已删.png'),null);assert.equal(d.getMap('blobVersions').size,1);d.destroy();});
test('bounded metadata inbox pauses while identity persistence is blocked, then manual restart can reconcile',async t=>{const e=await setup(t);let release,entered=false;const gate=new Promise(r=>release=r),statuses=[];const c=new VaultClient({url:'ws://127.0.0.1:'+e.server.port,token,room:'realtime-lab-v3',expectedProtocol:3,capabilities:['versioned-files-v1','general-files-v1'],maxInboxBytes:2048,WebSocketImpl:WebSocket,onIdentity:async()=>{entered=true;await gate;},onStatus:s=>statuses.push(s)});t.after(()=>c.close());c.connect();await wait(()=>entered);const a=await e.add();for(let i=0;i<15;i++)put(a.doc,'积压.md',{kind:'text',data:'x'.repeat(i*70)});await wait(()=>!!c.transportBlocked);assert.match(c.transportBlocked,/接收积压/);assert.equal(c.ready,false);release();await wait(()=>c.ws.readyState===3);assert(statuses.some(s=>s.includes('本地内容已保留')));});
test('blob read rejects response frames beyond fixed chunk limit',async()=>{const b=new BlobTransfer({url:'http://synthetic.invalid',token,serverId:'test-id',fetchImpl:async u=>{if(u.endsWith('/identity'))return Response.json({protocol:3,serverId:'test-id'});if(u.includes('status=1'))return Response.json({complete:true,offset:1,size:1});return new Response(new Uint8Array(CHUNK_BYTES+1));}});let writes=0;await assert.rejects(b.download({hash:'a'.repeat(64),size:1},{length:async()=>0,write:async()=>writes++,read:async()=>new Uint8Array([0])}),/frame exceeds/);assert.equal(writes,0);});
test('pending offline image followed by local deletion stays deleted while version remains recoverable',async t=>{const {DiskBlobCache}=await import('../src/v3/disk-cache.mjs'),e=await setup(t);let pending,saved;const a=await e.add({blobCache:new DiskBlobCache(path.join(e.dir,'pending-delete')),onPending:async p=>pending=structuredClone(p),onPersist:async s=>saved=s});const ref=await a.stageImage('离线后删除.png',source(new Uint8Array([9,8,7])));remove(a.doc,'离线后删除.png');await a.flushPending();await wait(()=>content(e.server.doc,'离线后删除.png')===null&&e.server.doc.getMap('blobVersions').size===1);assert.equal(pending.items.length,0);assert(saved);const h=await a.request('history',{path:'离线后删除.png'});assert(h.some(v=>v.hash===ref.hash));});

test('V3 resume replaces a stale OPEN socket and uploads retained edits without retyping',async t=>{
 const e=await setup(t),a=await e.add();put(a.doc,'恢复前台.md',{kind:'text',data:'base'});await wait(()=>content(e.server.doc,'恢复前台.md')?.data==='base');
 const old=a.ws,id=a.serverId,doc=a.doc,realSend=old.send.bind(old);old.send=()=>{};
 put(a.doc,'恢复前台.md',{kind:'text',data:'base 手机已有未上传文字'});assert.equal(content(e.server.doc,'恢复前台.md').data,'base');assert.equal(old.readyState,1);
 assert.equal(typeof a.resume,'function');a.resume();await wait(()=>a.ready&&a.ws!==old&&content(e.server.doc,'恢复前台.md')?.data==='base 手机已有未上传文字');
 assert.equal(a.doc,doc);assert.equal(a.serverId,id);await a.request('barrier');
});

test('V3 watchdog reconnects on failed round trip but respects explicit stop and paused transport',async t=>{
 const e=await setup(t),a=await e.add(),old=a.ws;const request=a.request.bind(a);a.request=async()=>{throw Error('Synthetic silent connection');};
 await a.checkConnection();a.request=request;await wait(()=>a.ready&&a.ws!==old);assert(a.serverId);
 a.transportBlocked='quota pause';const paused=a.ws;assert.equal(a.resume(),false);await a.checkConnection();assert.equal(a.ws,paused);
 a.transportBlocked='';await a.close();assert.equal(a.resume(),false);
});

test('V3 outbox only clears after a server round trip and durable snapshot; incoming updates stay out of upload queue',async t=>{
 const e=await setup(t);let saved,outbox;const a=await e.add({onPersist:async s=>saved=s,onOutbox:async p=>outbox=p});
 put(a.doc,'确认队列.md',{kind:'text',data:'pending'});assert(a.pendingPaths.includes('确认队列.md'));await a.confirmUploads();assert(saved);assert.deepEqual(outbox,[]);assert.equal(a.pendingPaths.length,0);assert(a.lastConfirmedAt);
 const b=await e.add();put(b.doc,'远端.md',{kind:'text',data:'remote'});await wait(()=>content(a.doc,'远端.md'));assert(!a.pendingPaths.includes('远端.md'));
});
test('V3 delayed acknowledgement cannot clear a newer local edit',async t=>{
 const e=await setup(t),a=await e.add();await a.confirmUploads();put(a.doc,'先后.md',{kind:'text',data:'first'});clearTimeout(a.confirmTimer);
 const request=a.request.bind(a);let release;const gate=new Promise(r=>release=r);a.request=async(type,...args)=>{await gate;return request(type,...args);};
 const confirming=a.confirmUploads();put(a.doc,'先后.md',{kind:'text',data:'second'});clearTimeout(a.confirmTimer);release();await confirming;assert(a.pendingPaths.includes('先后.md'));a.request=request;await a.confirmUploads();assert.equal(a.pendingPaths.length,0);
});
test('V3 storage failure keeps outbox, and persisted outbox recovers together with offline snapshot',async t=>{
 const e=await setup(t);let fail=false,saved;const a=await e.add({onPersist:async s=>{if(fail)throw Error('Synthetic disk full');saved=s;}});await a.confirmUploads();fail=true;put(a.doc,'持久队列.md',{kind:'text',data:'keep'});assert.equal(await a.confirmUploads(),false);assert(a.pendingPaths.includes('持久队列.md'));
 fail=false;await a.confirmUploads();a.ws.send=()=>{};put(a.doc,'持久队列.md',{kind:'text',data:'offline retained'});a.flushPersist(true);await a.persistence.wait();const outbox=a.pendingPaths,id=a.serverId;await a.close();
 const b=await e.add({state:saved,serverId:id,outbox});await b.confirmUploads();assert.equal(content(e.server.doc,'持久队列.md').data,'offline retained');assert.equal(b.pendingPaths.length,0);
});

test('V3 idle confirmation heartbeat updates its timestamp without rewriting unchanged snapshots',async t=>{
 const e=await setup(t);let writes=0;const a=await e.add({onPersist:async()=>writes++});await a.confirmUploads();await a.persistence.wait();const before=writes;
 await a.checkConnection();await a.checkConnection();assert(a.lastConfirmedAt);assert.equal(writes,before);
});

test('cached file preparation retries a temporary network failure without permanently stopping the client',async t=>{
 const {DiskBlobCache}=await import('../src/v3/disk-cache.mjs'),e=await setup(t);let fail=false,pending,saved;
 const a=await e.add({blobCache:new DiskBlobCache(path.join(e.dir,'retry-preparation')),onPending:async p=>pending=structuredClone(p),onPersist:async s=>saved=s,fetchImpl:async(...args)=>{if(fail)throw new TypeError('Failed to fetch');return fetch(...args)}});
 a.ws.close();await wait(()=>!a.ready);clearTimeout(a.timer);await a.stageFile('自动恢复.png',source(new Uint8Array([7,4,2])));
 fail=true;a.resume();await wait(()=>a.ready);await assert.rejects(a.flushPending(),/Failed to fetch/);assert.equal(a.stopped,false);assert.equal(a.ready,true);assert.equal(pending.items.length,1);
 fail=false;await wait(()=>a.ready);await a.flushPending();await a.confirmUploads();assert(content(e.server.doc,'自动恢复.png'));assert.equal(pending.items.length,0);assert(saved);
});

test('five personal devices can receive the same attachment concurrently without duplicate content or metadata changes',async t=>{
 const e=await setup(t),clients=[];for(let i=0;i<5;i++)clients.push(await e.add());const bytes=new Uint8Array(CHUNK_BYTES*3+27).fill(71),ref=await clients[0].putFile('五设备合成.png',source(bytes));await wait(()=>clients.every(c=>content(c.doc,'五设备合成.png')?.hash===ref.hash));const before=JSON.stringify(content(e.server.doc,'五设备合成.png'));
 await Promise.all(clients.map(async c=>{const disk=new Uint8Array(bytes.length);let length=0;await c.downloadFile('五设备合成.png',{length:async()=>length,write:async(p,b)=>{assert.equal(p,length);disk.set(b,p);length+=b.length},read:async(p,n)=>disk.subarray(p,p+n)});assert.deepEqual(disk,bytes)}));
 assert.equal(JSON.stringify(content(e.server.doc,'五设备合成.png')),before);assert.equal(e.server.doc.getMap('blobVersions').size,1);
});

test('optional numeric performance diagnostics coexist with old reports and preserve complete-state checks',async t=>{const e=await setup(t),c=await e.add();const {PerformanceCounters,PERFORMANCE_CAPABILITY}=await import('../src/v3/performance.mjs'),{documentDigest}=await import('../src/v3/diagnostics.mjs');assert(c.serverCapabilities.includes(PERFORMANCE_CAPABILITY));const p=new PerformanceCounters();p.record('network',412,32768);const report={deviceId:crypto.randomUUID(),platform:'ios',version:'0.5.0-alpha.20',foreground:true,ready:true,busy:false,queued:0,metadata:0,files:0,dirty:0,receiving:0,failed:0,conflicts:0,confirmedAgeMs:0,digest:documentDigest(c.doc),performance:p.snapshot()};await c.request('device-report',{report});const d=await c.request('device-diagnostics');assert.equal(d.devices[0].performance.network.ms,412);assert(d.devices[0].completeAtReport);delete report.performance;await c.request('device-report',{report});const old=await c.request('device-diagnostics');assert.equal(old.devices[0].performance,undefined);assert(old.devices[0].completeAtReport);});


test('V3 watchdog recovers a stale CLOSING transport without touching document or pending queues',async t=>{
 const e=await setup(t),a=await e.add(),old=a.ws,doc=a.doc,id=a.serverId;
 const pending=a.pending,outbox=a.localOutbox;old.onclose=null;old.onopen=null;old.onmessage=null;old.onerror=null;old.terminate();
 a.ready=false;a.ws={readyState:2,close(){}};a.connectionStartedAt=Date.now()-31000;a.connectionProgressAt=a.connectionStartedAt;
 await a.checkConnection();await wait(()=>a.ready);assert.equal(a.doc,doc);assert.equal(a.serverId,id);assert.equal(a.pending,pending);assert.equal(a.localOutbox,outbox);
});
test('V3 watchdog recovers a missing welcome and does not bypass terminal authentication rejection',async t=>{
 const e=await setup(t),a=await e.add(),old=a.ws;a.ready=false;a.connectionPhase='metadata';a.connectionStartedAt=Date.now()-181000;a.connectionProgressAt=a.connectionStartedAt;
 await a.checkConnection();await wait(()=>a.ready&&a.ws!==old);
 a.terminalCloseCode=4401;const ws=a.ws;a.ready=false;a.connectionStartedAt=0;assert.equal(a.resume(),false);await a.checkConnection();assert.equal(a.ws,ws);
});
test('V3 transport liveness is independent of an unfinished durable confirmation',async t=>{
 const e=await setup(t),a=await e.add();await a.confirmUploads();a.confirmation=new Promise(()=>{});
 assert.equal(await a.checkConnection(),true);a.confirmation=null;
});

test('cached same-file versions survive reopen and a disconnect during preparation, then publish all conflict history',async t=>{
 const {DiskBlobCache}=await import('../src/v3/disk-cache.mjs'),e=await setup(t),cacheDir=path.join(e.dir,'metadata-reconnect-cache');let pending,saved;
 const a=await e.add({blobCache:new DiskBlobCache(cacheDir),onPending:async p=>pending=structuredClone(p),onPersist:async s=>saved=s});a.ws.close();await wait(()=>!a.ready);clearTimeout(a.timer);const refs=[];for(const text of ['synthetic branch one','synthetic branch two','synthetic branch three'])refs.push(await a.stageFile('synthetic-reconnect.md',source(new TextEncoder().encode(text))));await a.close();const remote=await e.add(),remoteRef=await remote.putFile('synthetic-reconnect.md',source(new TextEncoder().encode('synthetic remote conflict branch')));await remote.request('barrier');refs.push(remoteRef);const versions=pending.items.map(p=>p.version);let b,disconnected=false;
 b=new VaultClientV3({url:'ws://127.0.0.1:'+e.server.port,token,WebSocketImpl:WebSocket,state:saved,serverId:a.serverId,pending,blobCache:new DiskBlobCache(cacheDir),onPending:async p=>pending=structuredClone(p),onPersist:async s=>saved=s,beforeUpload:async()=>{if(disconnected)return;disconnected=true;b.ws.close();await wait(()=>!b.metadataVerified);await b.putFile('synthetic-probe.png',source(new Uint8Array([1])));}});t.after(()=>b.close());b.connect();await wait(()=>b.ready);assert.equal(b.stopped,false);assert.deepEqual(b.pending.map(p=>p.version),versions);assert.equal(b.pending.length,3);await b.flushPending();await b.confirmUploads();assert.equal(pending.items.length,0);const history=await b.request('history',{path:'synthetic-reconnect.md'});for(const ref of refs)assert(history.some(v=>v.hash===ref.hash));const conflicts=await b.request('conflicts');assert(conflicts.some(v=>v.path==='synthetic-reconnect.md'));assert(content(e.server.doc,'synthetic-probe.png')===null);
});
test('late failure from an obsolete preparation cannot stop a newly verified connection',async t=>{
 const e=await setup(t);let started=false,rejectOld;const c=new VaultClientV3({url:'ws://127.0.0.1:'+e.server.port,token,WebSocketImpl:WebSocket,beforeUpload:async()=>{if(started)return;started=true;await new Promise((_,reject)=>{rejectOld=reject;});}});t.after(()=>c.close());c.connect();await wait(()=>!!rejectOld);const old=c.ws;c.resume();await wait(()=>c.ready);assert.notEqual(c.ws,old);rejectOld(Error('synthetic obsolete preparation failure'));await new Promise(r=>setTimeout(r,50));assert.equal(c.stopped,false);assert.equal(c.ready,true);assert.equal(c.metadataVerified,true);
});
test('acknowledging current conflict version preserves exact document, all history and unrelated conflicts across restart',async t=>{const e=await setup(t),c=await e.add();for(const p of ['ack.md','unrelated.md']){await c.putFile(p,source(new TextEncoder().encode('branch a')),{base:null});await c.putFile(p,source(new TextEncoder().encode('branch b')),{base:null});}await c.request('barrier');const reviews=await c.request('conflicts'),r=reviews.find(r=>r.path==='ack.md'),history=await c.request('history',{path:'ack.md'}),chosen=history.find(v=>v.hash===content(e.server.doc,'ack.md').hash),before=JSON.parse(fs.readFileSync(path.join(e.dir,'vault-v3-files.json')));await assert.rejects(c.request('resolve-conflict',{path:r.path,reviewId:r.id,strategy:'keep-current-history',version:history.find(v=>v.id!==chosen.id).id,expected:content(c.doc,r.path)}),/not the current/);await c.request('resolve-conflict',{path:r.path,reviewId:r.id,strategy:'keep-current-history',version:chosen.id,expected:content(c.doc,r.path)});const after=JSON.parse(fs.readFileSync(path.join(e.dir,'vault-v3-files.json')));assert.equal(after.state,before.state);assert.deepEqual(after.history,before.history);assert.equal(after.seq,before.seq);assert(!after.reviews[r.path]);assert.deepEqual(after.reviews['unrelated.md'],before.reviews['unrelated.md']);await e.restart();await wait(()=>c.ready);assert(!(await c.request('conflicts')).some(x=>x.path===r.path));assert.deepEqual(await c.request('history',{path:r.path}),history);});

test('verified linear branch continuations keep two conflict heads and pinned history through reconnect and retention',async t=>{
 const e=await setup(t),c=await e.add(),p='linear-heads.md',bytes=s=>source(new TextEncoder().encode(s));
 await c.putFile(p,bytes('base'),{base:null});const base=content(c.doc,p);
 await c.putFile(p,bytes('branch A'),{base});const a=content(c.doc,p);
 await c.putFile(p,bytes('branch B'),{base});let current=content(c.doc,p);
 const first=(await c.request('conflicts'))[0];assert.equal(first.versions.length,2);
 for(let i=0;i<35;i++){await c.putFile(p,bytes('branch B '+i),{base:current});current=content(c.doc,p);}
 let review=(await c.request('conflicts'))[0],history=await c.request('history',{path:p});
 assert.equal(review.id,first.id);assert.equal(review.versions.length,2);assert(history.some(v=>v.hash===a.hash));assert(history.some(v=>v.hash===current.hash));assert(history.length>=30);
 await e.restart();await wait(()=>c.ready);
 // A queued edit on the other branch is a continuation, not a third branch.
 await c.putFile(p,bytes('branch A continued offline'),{base:a});current=content(c.doc,p);
 review=(await c.request('conflicts'))[0];assert.equal(review.id,first.id);assert.equal(review.versions.length,2);
 // Editing an old, superseded ancestor really creates another branch.
 await c.putFile(p,bytes('genuine stale fork'),{base});review=(await c.request('conflicts'))[0];assert.equal(review.versions.length,3);
 history=await c.request('history',{path:p});for(const id of review.versions)assert(history.some(v=>v.id===id));
 const expected=content(c.doc,p),chosen=history.filter(v=>review.versions.includes(v.id)&&v.hash===expected.hash).at(-1),before=fs.readFileSync(path.join(e.dir,'vault-v3-files.json'),'utf8');
 await c.request('resolve-conflict',{path:p,reviewId:review.id,strategy:'keep-current-history',version:chosen.id,expected});
 const x=JSON.parse(before),y=JSON.parse(fs.readFileSync(path.join(e.dir,'vault-v3-files.json'),'utf8'));assert.equal(x.state,y.state);assert.equal(x.seq,y.seq);assert.deepEqual(x.history,y.history);assert.equal((await c.request('conflicts')).length,0);
});
test('ordinary continuous saves never create conflict reviews',async t=>{const e=await setup(t),c=await e.add();for(let i=0;i<12;i++)await c.putFile('continuous.md',source(new TextEncoder().encode('save '+i)),{base:content(c.doc,'continuous.md')});assert.deepEqual(await c.request('conflicts'),[]);assert.equal((await c.request('history',{path:'continuous.md'})).length,12);});

 test('history capacity rejects another branch without dropping existing unresolved versions',async t=>{const e=await setup(t,{historyBytes:1200}),c=await e.add();let blocked=false;for(let i=0;i<12;i++){const before=fs.existsSync(path.join(e.dir,'vault-v3-files.json'))?fs.readFileSync(path.join(e.dir,'vault-v3-files.json'),'utf8'):null;try{await c.putFile('capacity.md',source(new TextEncoder().encode('independent branch '+i)),{base:null});}catch(error){assert.match(error.message,/history capacity/);assert.equal(fs.readFileSync(path.join(e.dir,'vault-v3-files.json'),'utf8'),before);blocked=true;break;}}assert(blocked);const r=(await c.request('conflicts'))[0],h=await c.request('history',{path:'capacity.md'});for(const id of r.versions)assert(h.some(v=>v.id===id));});

test('absent-only publication atomically rejects competing uploads, tombstones and moved paths without replacing any version',async t=>{
 const e=await setup(t),a=await e.add(),b=await e.add(),s=x=>source(new TextEncoder().encode(x));
 await a.putFile('race.md',s('device A'),{base:null,ifAbsent:true});const original=content(e.server.doc,'race.md');await a.putFile('race.md',s('device A'),{base:null,ifAbsent:true,version:original.version});assert.equal((await a.request('history',{path:'race.md'})).length,1);await assert.rejects(b.putFile('race.md',s('device B'),{base:null,ifAbsent:true}),/already tracked/);assert.deepEqual(content(e.server.doc,'race.md'),original);assert.equal((await a.request('conflicts')).length,0);
 remove(a.doc,'race.md');await a.request('barrier');await assert.rejects(b.putFile('race.md',s('resurrect'),{base:null,ifAbsent:true}),/already tracked/);assert.equal(content(e.server.doc,'race.md'),null);assert.equal((await a.request('history',{path:'race.md'})).filter(v=>!v.deleted).length,1);
 const caps=a.serverCapabilities;a.serverCapabilities=[];let read=false;await assert.rejects(a.putFile('old-server.md',{size:1,read:async()=>{read=true;return new Uint8Array([1])}},{ifAbsent:true}),/does not support/);assert(!read);a.serverCapabilities=caps;
});
test('two offline devices retain real branches and linear queued revisions across restart without automatic conflict resolution',async t=>{
 const {DiskBlobCache}=await import('../src/v3/disk-cache.mjs'),e=await setup(t),s=x=>source(new TextEncoder().encode(x));let stateA='',pendingA,stateB='',pendingB;
 const a=await e.add({blobCache:new DiskBlobCache(path.join(e.dir,'cache-a')),onPersist:async v=>stateA=v,onPending:async v=>pendingA=structuredClone(v)}),b=await e.add({blobCache:new DiskBlobCache(path.join(e.dir,'cache-b')),onPersist:async v=>stateB=v,onPending:async v=>pendingB=structuredClone(v)});
 await a.putFile('offline.md',s('base'),{base:null});await wait(()=>content(b.doc,'offline.md'));await a.confirmUploads();await b.confirmUploads();a.stopped=true;b.stopped=true;a.ws.close();b.ws.close();await wait(()=>!a.ready&&!b.ready);
 for(const text of ['A one','A final'])await a.stageFile('offline.md',s(text));for(const text of ['B one','B final'])await b.stageFile('offline.md',s(text));const aHashes=pendingA.items.map(v=>v.hash),bHashes=pendingB.items.map(v=>v.hash);
 const aa=await e.add({state:stateA,serverId:a.serverId,blobCache:new DiskBlobCache(path.join(e.dir,'cache-a')),pending:pendingA,onPersist:async v=>stateA=v,onPending:async v=>pendingA=structuredClone(v)});await aa.flushPending();await e.restart();await wait(()=>aa.ready);
 const bb=await e.add({state:stateB,serverId:b.serverId,blobCache:new DiskBlobCache(path.join(e.dir,'cache-b')),pending:pendingB,onPersist:async v=>stateB=v,onPending:async v=>pendingB=structuredClone(v)});await bb.flushPending();await bb.request('barrier');const h=await bb.request('history',{path:'offline.md'}),r=(await bb.request('conflicts')).find(r=>r.path==='offline.md');for(const hash of [...aHashes,...bHashes])assert(h.some(v=>v.hash===hash));assert.equal(r.versions.length,2);assert.equal(pendingA.items.length,0);assert.equal(pendingB.items.length,0);const heads=r.versions.map(id=>h.find(v=>v.id===id).hash);assert(heads.includes(aHashes.at(-1))&&heads.includes(bHashes.at(-1)));const final=content(e.server.doc,'offline.md');await e.restart();await wait(()=>bb.ready);assert.deepEqual(content(e.server.doc,'offline.md'),final);assert.equal((await bb.request('conflicts'))[0].versions.length,2);
});

test('cached upload disconnected prerequisite preserves durable versions and resumes after verification',async t=>{
 const {DiskBlobCache}=await import('../src/v3/disk-cache.mjs');const e=await setup(t);let pending,saved;
 const a=await e.add({blobCache:new DiskBlobCache(path.join(e.dir,'resume-prerequisite')),onPending:async v=>pending=structuredClone(v),onPersist:async v=>saved=v});
 await a.stageFile('synthetic-resume.md',source(new TextEncoder().encode('synthetic offline version')));const before=structuredClone(pending);
 a.metadataVerified=false;await assert.rejects(a.flushPending(),e=>e.code==='METADATA_NOT_READY');assert.deepEqual(pending,before);assert.equal(a.pending.length,1);assert.equal(a.binaryBusy,false);
 a.metadataVerified=true;await a.flushPending();await a.confirmUploads();assert.equal(pending.items.length,0);assert(saved);const h=await a.request('history',{path:'synthetic-resume.md'});assert(h.some(x=>x.version===before.items[0].version));
 a.ready=false;await a.flushPending();assert.equal(a.pending.length,0);
});

test('stale historical replay keeps current head and history without creating another conflict, including after restart',async t=>{
 const e=await setup(t),a=await e.add(),s=x=>source(new TextEncoder().encode(x)),p='synthetic-replay.md';await a.putFile(p,s('morning old body'),{base:null});const old=content(a.doc,p);await a.putFile(p,s('new body with additional paragraphs'),{base:old});const latest=content(a.doc,p),history=await a.request('history',{path:p});const version=crypto.randomUUID();
 await a.putFile(p,s('morning old body'),{base:null,version});await a.request('barrier');assert.deepEqual(content(e.server.doc,p),latest);assert.deepEqual(await a.request('history',{path:p}),history);assert.deepEqual(await a.request('conflicts'),[]);assert(a.doc.getMap('blobVersions').has(version));
 await e.restart();await wait(()=>a.ready);await a.putFile(p,s('morning old body'),{base:null,version});assert.deepEqual(content(e.server.doc,p),latest);assert.deepEqual(await a.request('history',{path:p}),history);assert.deepEqual(await a.request('conflicts'),[]);
 // Explicitly restoring historical bytes from the current head is still allowed.
 await a.putFile(p,s('morning old body'),{base:content(a.doc,p)});assert.equal(content(e.server.doc,p).hash,old.hash);assert.deepEqual(await a.request('conflicts'),[]);
});
test('duplicate payload on a stale base does not multiply history or conflict flags',async t=>{
 const e=await setup(t),a=await e.add(),s=x=>source(new TextEncoder().encode(x)),p='synthetic-repeat.md';await a.putFile(p,s('base'),{base:null});const base=content(a.doc,p);await a.putFile(p,s('latest'),{base});const latest=content(a.doc,p),history=await a.request('history',{path:p});for(let i=0;i<3;i++)await a.putFile(p,s('latest'),{base});assert.deepEqual(content(e.server.doc,p),latest);assert.deepEqual(await a.request('history',{path:p}),history);assert.deepEqual(await a.request('conflicts'),[]);
});
test('genuinely new offline content still preserves both conflict branches and existing review is never auto-cleared',async t=>{
 const e=await setup(t),a=await e.add(),s=x=>source(new TextEncoder().encode(x)),p='synthetic-real-fork.md';await a.putFile(p,s('base'),{base:null});const base=content(a.doc,p);await a.putFile(p,s('edit one'),{base});await a.putFile(p,s('independent offline edit'),{base});const reviews=await a.request('conflicts'),history=await a.request('history',{path:p}),head=content(a.doc,p);assert.equal(reviews.length,1);assert.equal(reviews[0].versions.length,2);await a.putFile(p,s('base'),{base:null});assert.deepEqual(await a.request('conflicts'),reviews);assert.deepEqual(await a.request('history',{path:p}),history);assert.deepEqual(content(a.doc,p),head);
});
test('unchanged cached base does not enter the durable upload queue',async t=>{
 const {DiskBlobCache}=await import('../src/v3/disk-cache.mjs');const e=await setup(t);let pending,writes=0;const a=await e.add({blobCache:new DiskBlobCache(path.join(e.dir,'unchanged-cache')),onPending:async v=>{pending=structuredClone(v);writes++},onPersist:async()=>{}}),b=new TextEncoder().encode('same');await a.putFile('synthetic-same.md',source(b),{base:null});const before=writes;await a.stageFile('synthetic-same.md',source(b));assert.equal(a.pending.length,0);assert.equal(writes,before);
});

test('verified handshake is ready before cached uploads begin and stays ready while the queue drains',async t=>{
 const {DiskBlobCache}=await import('../src/v3/disk-cache.mjs'),e=await setup(t),cache=new DiskBlobCache(path.join(e.dir,'productive-prepare')),items=[];
 for(let i=0;i<29;i++){const ref=await cache.stage(source(new Uint8Array([44,i,1])));items.push({path:'synthetic-prepare/'+i+'.json',...ref,version:crypto.randomUUID(),base:null});}
 let saved;const c=new VaultClientV3({url:'ws://127.0.0.1:'+e.server.port,token,WebSocketImpl:WebSocket,serverId:e.server.serverId,pending:{protocol:3,serverId:e.server.serverId,items},blobCache:cache,onPending:async p=>saved=structuredClone(p),onPersist:async()=>{}});t.after(()=>c.close());
 const upload=c.blobs.upload.bind(c.blobs);let preparations=0,ws;c.blobs.upload=async(...args)=>{if(preparations){c.connectionStartedAt=Date.now()-31000;await c.checkConnection();assert.equal(c.ws,ws,'an ongoing bulk upload must not restart a verified connection');}else ws=c.ws;const result=await upload(...args);preparations++;return result;};
 c.connect();await wait(()=>c.ready);assert.equal(preparations,0);assert.equal(c.pending.length,29);await c.flushPending();assert.equal(preparations,29);assert.equal(c.ws,ws);assert.equal(saved.items.length,0);for(const p of items){assert.equal(content(e.server.doc,p.path)?.hash,p.hash);assert.deepEqual(await cache.source(p).read(0,p.size),new Uint8Array([44,Number(p.path.split('/').at(-1).split('.')[0]),1]));}
});

test('slow fragmented welcome beyond 30 seconds survives watchdog and offline edit survives interrupted welcome', {timeout:55000},async t=>{
 const e=await setup(t),publisher=await e.add();await publisher.putFile('合成/服务器.md',source(new TextEncoder().encode('server synthetic')));
 const {WebSocketServer}=await import('ws');const relay=new WebSocketServer({port:0});await new Promise(r=>relay.on('listening',r));let attempts=0;const sockets=new Set();
 relay.on('connection',down=>{sockets.add(down);const up=new WebSocket('ws://127.0.0.1:'+e.server.port);sockets.add(up);let messages=[];down.on('message',b=>up.readyState===1?up.send(b.toString()):messages.push(b.toString()));up.on('open',()=>{for(const b of messages)up.send(b);messages=[];});up.on('message',raw=>{if(JSON.parse(raw).type!=='welcome'){if(down.readyState===1)down.send(raw.toString());return;}const n=++attempts;if(n===1){down.send(raw.subarray(0,20),{binary:false,fin:false});setTimeout(()=>down.terminate(),30);return;}const size=Math.max(1,Math.floor(raw.length/340));let offset=0;const timer=setInterval(()=>{if(down.readyState!==1){clearInterval(timer);return;}const end=Math.min(raw.length,offset+size);down.send(raw.subarray(offset,end),{binary:false,fin:end===raw.length});offset=end;if(end===raw.length)clearInterval(timer);},100);down.once('close',()=>clearInterval(timer));});down.on('close',()=>up.terminate());up.on('error',()=>down.terminate());});
 const {DiskBlobCache}=await import('../src/v3/disk-cache.mjs'),cache=new DiskBlobCache(path.join(e.dir,'slow-cache')),bytes=new TextEncoder().encode('offline retained edit'),ref=await cache.stage(source(bytes)),item={path:'合成/离线.md',...ref,version:crypto.randomUUID(),base:null};let saved;const statuses=[];const c=new VaultClientV3({url:'ws://127.0.0.1:'+relay.address().port,serverId:e.server.serverId,token,WebSocketImpl:WebSocket,blobCache:cache,pending:{protocol:3,serverId:e.server.serverId,items:[item]},onPending:async p=>saved=structuredClone(p),onPersist:async()=>{},onStatus:s=>statuses.push(s),fetchImpl:(url,options)=>fetch(url.replace(':'+relay.address().port,':'+e.server.port),options)});t.after(async()=>{await c.close();for(const s of sockets)s.terminate();await new Promise(r=>relay.close(r));});const doc=c.doc,pending=c.pending;c.connect();const started=Date.now();let checkedSlow=false;
 while(!c.ready&&Date.now()-started<45000){await new Promise(r=>setTimeout(r,100));if(c.connectionPhase==='metadata'&&Date.now()-c.connectionProgressAt>30500){const ws=c.ws;await c.checkConnection();assert.equal(c.ws,ws);checkedSlow=true;}assert.equal(c.doc,doc);assert.equal(c.pending,pending);}
 assert(c.ready);assert(checkedSlow);assert.equal(attempts,2);assert(statuses.some(s=>s.includes('正在接收同步元数据')));assert(statuses.some(s=>s.includes('准备补传')));await c.flushPending();assert.equal(saved.items.length,0);assert.equal(content(e.server.doc,item.path).hash,item.hash);assert.deepEqual(await cache.source(item).read(0,item.size),bytes);assert.equal((await c.request('conflicts')).length,0);
});
