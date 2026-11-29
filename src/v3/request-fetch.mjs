import {RANGE_BYTES} from './transfer-counters.mjs';
import {BATCH_BYTES} from './batch-download.mjs';
import {boundedBytes} from './blob-client.mjs';
import {CHUNK_BYTES} from './sha256.mjs';

const blobPath=/\/v3\/blobs\/[a-f0-9]{64}$/;

// Stop waiting for a native request even when requestUrl cannot cancel it.
async function boundedRequest(request,signal,timeoutMs,message){
 let timer,abort;
 try{
  return await Promise.race([request,new Promise((_,reject)=>{
   timer=setTimeout(()=>reject(Error(message)),timeoutMs);
   if(signal){
    abort=()=>reject(signal.reason);
    signal.addEventListener('abort',abort,{once:true});
    if(signal.aborted)abort();
   }
  })]);
 }finally{
  clearTimeout(timer);
  if(abort)signal.removeEventListener('abort',abort);
 }
}

// A timed-out native PUT may still commit its immutable chunk. Keep at most
// one such native write outstanding. The next upload starts with a status
// GET, and further writes can use a cancellable request until the bridge frees.
export function requestFetch(requestUrl,onOperation=(ms,bytes,failed)=>{},onStart=()=>((bytes,failed)=>{}),readTimeoutMs=30000,writeTimeoutMs=30000,writeFetch=globalThis.fetch){
 let nativeWrite;
 return async(url,options={})=>{
  const started=Date.now(),done=onStart();
  let bytes=0,failed=false;
  try{
   const {signal,body}=options;
   signal?.throwIfAborted();
   if(body&&(!(body instanceof Uint8Array)||body.length>CHUNK_BYTES))throw Error('Native request frame exceeds 32 KiB');
   const endpoint=new URL(String(url)),method=options.method||'GET',get=method==='GET',blob=blobPath.test(endpoint.pathname);
   const chunkWrite=method==='PUT'&&blob&&!!body&&/^\d+$/.test(endpoint.searchParams.get('size')||'')&&/^\d+$/.test(endpoint.searchParams.get('offset')||'');
   const headers={...options.headers,...(body?{'Content-Type':'application/octet-stream'}:{})};
   const timeout='Network write timeout; cached chunk retained';
   const uploadRead=get&&(endpoint.pathname.endsWith('/v3/identity')||
    blob&&endpoint.searchParams.get('status')==='1');
   if(nativeWrite&&(chunkWrite||nativeWrite.stalled&&uploadRead)){
    const controller=new AbortController();
    try{
     const recover=async()=>{
      const r=await writeFetch(String(url),{method,headers,body,signal:controller.signal,credentials:'omit',redirect:'error'});
      if(!r.ok){
       void r.body?.cancel().catch(()=>{});
       return {response:new Response(null,{status:r.status,headers:r.headers}),size:0};
      }
      const payload=r.status===204?null:await boundedBytes(r,1024);
      return {response:new Response(payload,{status:r.status,headers:r.headers}),size:payload?.byteLength||0};
     };
     const {response,size}=await boundedRequest(recover(),signal,get?readTimeoutMs:writeTimeoutMs,
      get?'Network read timeout; cached progress retained':timeout);
     bytes=size;
     failed=!response.ok;
     return response;
    }catch(error){
     controller.abort();
     throw error;
    }
   }
   const native=requestUrl({url:String(url),method,headers,body:body?body.slice().buffer:undefined,throw:false});
   if(chunkWrite){
    const current={stalled:false};
    nativeWrite=current;
    const release=()=>{if(nativeWrite===current)nativeWrite=undefined;};
    void native.then(release,release);
    try{
     return finish(await boundedRequest(native,signal,writeTimeoutMs,timeout),CHUNK_BYTES);
    }catch(error){
     current.stalled=true;
     throw error;
    }
   }
   const rangeLength=Number(endpoint.searchParams.get('length'));
   const range=get&&blob&&Number.isSafeInteger(rangeLength)&&rangeLength>=CHUNK_BYTES&&rangeLength<=RANGE_BYTES&&rangeLength%CHUNK_BYTES===0;
   const limit=get&&endpoint.pathname.endsWith('/v3/batch')?BATCH_BYTES:range?rangeLength:CHUNK_BYTES;
   const r=get?await boundedRequest(native,signal,readTimeoutMs,'Network read timeout; cached progress retained'):await native;
   return finish(r,limit);

   function finish(r,limit){
    signal?.throwIfAborted();
    bytes=r.arrayBuffer.byteLength;
    failed=r.status>=400;
    if(bytes>limit)throw Error('Native response frame exceeds 32 KiB');
    return new Response(r.status===204?null:r.arrayBuffer,{status:r.status,headers:r.headers});
   }
  }catch(error){
   failed=true;
   throw error;
  }finally{
   onOperation(Date.now()-started,bytes,failed);
   done?.(bytes,failed);
  }
 };
}
