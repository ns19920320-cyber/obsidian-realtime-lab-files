import {RANGE_BYTES} from './transfer-counters.mjs';
import {batchRefs,verifyBatch,BATCH_BYTES} from './batch-download.mjs';
import {MAX_BLOB_BYTES} from './limits.mjs';
import {CHUNK_BYTES,hashSource} from './sha256.mjs';
export async function boundedBytes(r,limit){const out=new Uint8Array(limit);let n=0;if(!r.body)throw Error('Missing response body');const reader=r.body.getReader();try{while(true){const v=await reader.read();if(v.done)break;if(n+v.value.length>limit){void reader.cancel().catch(()=>{});throw Error('Response frame exceeds limit');}out.set(v.value,n);n+=v.value.length;}return out.subarray(0,n);}finally{reader.releaseLock();}}
const boundedJson=async r=>JSON.parse(new TextDecoder().decode(await boundedBytes(r,1024)));
function checkRef(ref){if(!ref||!/^[a-f0-9]{64}$/.test(ref.hash)||!Number.isSafeInteger(ref.size)||ref.size<0||ref.size>MAX_BLOB_BYTES)throw Error('Invalid blob reference');}
function checkStatus(s,size){if(typeof s.complete!=='boolean'||s.size!==size||!Number.isSafeInteger(s.offset)||s.offset<0||s.offset>size||s.complete&&s.offset!==size||!s.complete&&s.offset%CHUNK_BYTES)throw Error('Invalid upload status');return s;}
// One transfer lane with at most four active/waiting callers. Retain sources,
// not copied payloads; overflow is transient and stays in the durable caller queue.
export class BlobTransfer{
 constructor({url,token,fetchImpl=globalThis.fetch,serverId,onIdentity=async()=>{},verifyIdentity,responseIdentity=()=>false,rangeReads=()=>false,onTransfer=()=>{}}){Object.assign(this,{url:url.replace(/\/$/,''),token,fetch:fetchImpl,serverId,onIdentity,verifyIdentity,responseIdentity,rangeReads,onTransfer});this.busy=false;this.transferCount=0;this.lane=Promise.resolve();}
 transfer(fn,{signal}={}){if(this.transferCount>=4)return Promise.reject(Error('Transfer busy'));this.transferCount++;const job=this.lane.then(async()=>{signal?.throwIfAborted();return fn();}).finally(()=>{this.transferCount--;});this.lane=job.catch(()=>{});return job;}
 upload(source,options={}){return this.transfer(()=>this.uploadExclusive(source,options),options);}
 downloadBatch(refs,options={}){return this.transfer(()=>this.downloadBatchExclusive(refs,options),options);}
 download(ref,sink,options={}){return this.transfer(()=>this.downloadExclusive(ref,sink,options),options);}
 async identity(signal){if(!this.serverId&&!this.verifyIdentity)throw Error('Verified metadata identity required');const expected=this.verifyIdentity?await this.verifyIdentity(signal):this.serverId;const r=await this.fetch(this.url+'/v3/identity',{signal,headers:{Authorization:'Bearer '+this.token}});if(!r.ok)throw Error('Identity request failed ('+r.status+')');const m=await boundedJson(r);if(m.protocol!==3||!m.serverId||m.serverId!==expected||this.serverId&&m.serverId!==this.serverId)throw Error('Server identity mismatch before blob transfer');if(!this.serverId){await this.onIdentity(m.serverId);this.serverId=m.serverId;}}
 async call(hash,query,options={}){if(!/^[a-f0-9]{64}$/.test(hash))throw Error('Invalid blob hash');const r=await this.fetch(`${this.url}/v3/blobs/${hash}?${new URLSearchParams(query)}`,{...options,headers:{Authorization:'Bearer '+this.token,...options.headers}});if(!r.ok)throw Error('Blob request failed ('+r.status+')');if(this.expectedResponseIdentity&&r.headers.get('X-Realtime-Lab-Server')!==this.expectedResponseIdentity)throw Error('Server identity mismatch in blob response');return r;}
 async uploadStatus(hash,size,signal){
  return checkStatus(await boundedJson(await this.call(hash,{status:'1',size},{signal})),size);
 }
 async uploadExclusive(source,{signal,onProgress=()=>{}}={}){
  if(this.busy)throw Error('Transfer busy');
  this.busy=true;
  try{
   await this.identity(signal);
   if(!Number.isSafeInteger(source.size)||source.size<0||source.size>MAX_BLOB_BYTES)throw Error('Blob exceeds 64 MiB or invalid size');
   const hash=await hashSource(source,signal);
   let status=await this.uploadStatus(hash,source.size,signal);
   while(!status.complete){
    signal?.throwIfAborted();
    const offset=status.offset,n=Math.min(CHUNK_BYTES,source.size-offset),bytes=await source.read(offset,n);
    if(!(bytes instanceof Uint8Array)||bytes.length!==n)throw Error('Source changed');
    try{
     const response=await this.call(hash,{size:source.size,offset},{method:'PUT',body:bytes,signal});
     status=checkStatus(await boundedJson(response),source.size);
     if(status.offset!==offset+n)throw Error('Invalid upload acknowledgement');
     this.onTransfer('upload',n,false);
    }catch(error){
     if(error.message!=='Blob request failed (409)')throw error;
     // A delayed native write or another device may have saved this same
     // immutable chunk. Advance only by the offset confirmed by the server.
     status=await this.uploadStatus(hash,source.size,signal);
     if(status.offset<offset+n)throw error;
    }
    onProgress(status.offset);
   }
   return {hash,size:source.size};
  }finally{this.busy=false;}
 }
 async downloadBatchExclusive(refs,{signal}={}){if(this.busy)throw Error('Transfer busy');this.busy=true;let received=0,failed=true,attempted=false;try{batchRefs(refs);if(!this.responseIdentity()||!this.verifyIdentity)throw Error('Verified batch capability required');const expected=await this.verifyIdentity(signal);signal?.throwIfAborted();const query=refs.map(r=>r.hash+':'+r.size).join(',');attempted=true;const r=await this.fetch(this.url+'/v3/batch?refs='+encodeURIComponent(query),{signal,headers:{Authorization:'Bearer '+this.token}});if(!r.ok)throw Error('Blob request failed ('+r.status+')');if(!expected||r.headers.get('X-Realtime-Lab-Server')!==expected)throw Error('Server identity mismatch in batch response');const bytes=await boundedBytes(r,BATCH_BYTES);received=bytes.length;const verified=await verifyBatch(refs,bytes,signal);failed=false;return verified;}finally{if(attempted)this.onTransfer('batch',received,failed,failed?0:refs.length);this.busy=false;}}
 async downloadExclusive(ref,sink,{signal,onProgress=()=>{}}={}){if(this.busy)throw Error('Transfer busy');this.busy=true;
 const pending=new Map();
 try{checkRef(ref);const bound=this.responseIdentity()&&this.verifyIdentity;if(bound){this.expectedResponseIdentity=await this.verifyIdentity(signal);if(typeof this.expectedResponseIdentity!=='string'||!this.expectedResponseIdentity)throw Error('Verified metadata identity required');}else await this.identity(signal);const range=!!bound&&this.rangeReads()&&ref.size>CHUNK_BYTES,frameBytes=range?RANGE_BYTES:CHUNK_BYTES,window=range?2:bound?4:2;
  // Non-empty GETs read committed blobs only. Exact frame lengths plus the final
  // content hash replace the redundant status round trip; empty blobs need status.
  if(!ref.size){const s=checkStatus(await boundedJson(await this.call(ref.hash,{status:'1',size:0},{signal})),0);if(!s.complete)throw Error('Remote blob incomplete');}
  let offset=await sink.length();if(!Number.isSafeInteger(offset)||offset<0||offset>ref.size||offset!==ref.size&&offset%CHUNK_BYTES)throw Error('Invalid destination length');
  let next=offset;
  const fill=()=>{while(pending.size<window&&next<ref.size){signal?.throwIfAborted();const p=next;next+=frameBytes;
   // Capture errors immediately: a later prefetched frame may fail first.
   pending.set(p,(async()=>{let received=0,failed=true;try{const r=await this.call(ref.hash,{offset:p,...(range?{length:frameBytes}:{})},{signal}),bytes=await boundedBytes(r,frameBytes);received=bytes.length;if(bytes.length!==Math.min(frameBytes,ref.size-p))throw Error('Short download frame');failed=false;return {bytes};}catch(error){return {error};}finally{this.onTransfer(range?'range':'chunk',received,failed);}})());
  }};
  fill();while(offset<ref.size){signal?.throwIfAborted();const result=await pending.get(offset);if(result.error)throw result.error;signal?.throwIfAborted();const start=offset;for(let i=0;i<result.bytes.length;i+=CHUNK_BYTES){signal?.throwIfAborted();const bytes=result.bytes.subarray(i,i+CHUNK_BYTES);await sink.write(offset,bytes);offset+=bytes.length;onProgress(offset);}pending.delete(start);fill();}
  if(await hashSource({size:ref.size,read:(p,n)=>sink.read(p,n)},signal)!==ref.hash)throw Error('Downloaded blob hash mismatch; discard partial and retry');await sink.commit?.(ref);return ref;
 }finally{await Promise.all(pending.values());this.expectedResponseIdentity=undefined;this.busy=false;}}
}
