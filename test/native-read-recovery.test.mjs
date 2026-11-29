import test from 'node:test';import assert from 'node:assert/strict';import {requestFetch} from '../src/v3/request-fetch.mjs';import {recoverableSyncFailure} from '../src/v3/retry-policy.mjs';
test('suspended native GET releases receive lane, late result is ignored, retry succeeds',async()=>{let resolveOld,calls=0;const bridge=()=>++calls===1?new Promise(r=>resolveOld=r):Promise.resolve({status:200,headers:{},arrayBuffer:new Uint8Array([2]).buffer});const fetch=requestFetch(bridge,undefined,undefined,10);await assert.rejects(fetch('https://synthetic.test/v3/identity'),e=>recoverableSyncFailure(e));assert.deepEqual(new Uint8Array(await (await fetch('https://synthetic.test/v3/identity')).arrayBuffer()),new Uint8Array([2]));resolveOld({status:200,headers:{},arrayBuffer:new Uint8Array([1]).buffer});});
test('read deadline never retries or abandons a native write',async()=>{const fetch=requestFetch(async()=>{await new Promise(r=>setTimeout(r,25));return {status:200,headers:{},arrayBuffer:new Uint8Array([3]).buffer}},undefined,undefined,5);assert.equal((await fetch('https://synthetic.test/v3/blobs/hash',{method:'PUT',body:new Uint8Array([1])})).status,200);});

test('fallback upload timeout includes its response body and allows the next chunk attempt',async()=>{
 const url='https://synthetic.test/v3/blobs/'+'a'.repeat(64)+'?size=1&offset=0';
 const options={method:'PUT',body:new Uint8Array([1])};
 let release,aborted=false,fallbackCalls=0;
 const bridge=()=>new Promise(resolve=>{release=resolve;});
 const adapter=requestFetch(bridge,undefined,undefined,50,25,async(_url,{signal})=>{
  if(++fallbackCalls===1){
   return new Response(new ReadableStream({start(stream){
    signal.addEventListener('abort',()=>{aborted=true;stream.error(signal.reason);},{once:true});
   }}));
  }
  return new Response('{}');
 });
 await assert.rejects(adapter(url,options),/Network write timeout/);
 await assert.rejects(adapter(url,options),/Network write timeout/);
 assert.equal(aborted,true);
 assert.equal(await (await adapter(url,options)).text(),'{}');
 release({status:200,headers:{},arrayBuffer:new ArrayBuffer(0)});
});
