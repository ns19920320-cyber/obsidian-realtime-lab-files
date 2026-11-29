import {PROTECTED_REVIEW_CAPABILITY} from './protected-review.mjs';
import {DELTA_HANDSHAKE_CAPABILITY,clientVector} from './delta-handshake.mjs';
import {ConnectionTimings} from './connection-timings.mjs';
import {METADATA_CAPACITY_CAPABILITY,MAX_METADATA_WIRE,MAX_METADATA_INBOX} from './limits.mjs';
import {DELETION_GENERATION_CAPABILITY,validDeletionGeneration} from './deletion-generation.mjs';
import {SAFE_PUBLISH_CAPABILITY} from './consistency.mjs';
import {RANGE_CAPABILITY} from './transfer-counters.mjs';
import {GENERAL_FILES_CAPABILITY,LARGE_PDF_CAPABILITY,largePdf,fileKind,maxFileSize} from './file-policy.mjs';
import * as Y from 'yjs';
import {encode} from '../client.mjs';
import {FILE_REFS_CAPABILITY,MAX_BINARY,MAX_FILE_TEXT,BLOB_RESPONSE_IDENTITY_CAPABILITY} from './limits.mjs';
import {VaultClient,handshakeTimeoutClose} from '../vault-client.mjs';
import {BlobTransfer} from './blob-client.mjs';
import {put,remove,content,supported} from './model.mjs';
import {transientTransferFailure} from './retry-policy.mjs';
import {CONFLICT_CAPABILITY,sameContent} from './conflicts.mjs';
import {changedPaths} from './sync-progress.mjs';
export class VaultClientV3 extends VaultClient{
 constructor(options){super({...options,retryPreparation:transientTransferFailure,room:'realtime-lab-v3',expectedProtocol:3,capabilities:[FILE_REFS_CAPABILITY,GENERAL_FILES_CAPABILITY],optionalCapabilities:[PROTECTED_REVIEW_CAPABILITY,METADATA_CAPACITY_CAPABILITY,LARGE_PDF_CAPABILITY,DELTA_HANDSHAKE_CAPABILITY],beforeUpload:async context=>{if(context.isCurrent())this.connectionProgressAt=Date.now();await options.beforeUpload?.(context);if(!context.isCurrent()||this.serverCapabilities?.includes(CONFLICT_CAPABILITY))return;if(this.pending.length){if(!this.blobCache)throw Error('Pending file cache required');for(const p of this.pending){if(!context.isCurrent())return;if(options.canPublishPending&&!options.canPublishPending(p.path)||options.retryDue&&!options.retryDue(p.path))continue;try{await this.putFile(p.path,this.blobCache.source(p),{version:p.version,base:p.base,...(p.recreateAfter?{recreateAfter:p.recreateAfter}:{}),preserveDeleted:true,onProgress:()=>{if(context.isCurrent())this.connectionProgressAt=Date.now();}});if(context.isCurrent())this.connectionProgressAt=Date.now();}catch(e){if(!options.onRetryFailure||/401|403|identity mismatch/i.test(String(e.message||e)))throw e;await options.onRetryFailure(p.path,e);}}}},maxBufferedBytes:MAX_METADATA_WIRE,maxInboxBytes:MAX_METADATA_INBOX});this.blobs=new BlobTransfer({url:options.url.replace(/^ws/,'http'),token:options.token,fetchImpl:options.fetchImpl,onTransfer:options.onTransfer,rangeReads:()=>this.serverCapabilities?.includes(RANGE_CAPABILITY),responseIdentity:()=>this.serverCapabilities?.includes(BLOB_RESPONSE_IDENTITY_CAPABILITY),verifyIdentity:async()=>{if(!this.serverId)throw Error('Verified server identity missing; transfers blocked');if(!this.ready&&!this.metadataVerified)throw Object.assign(Error('Connect verified V3 metadata before transferring blobs'),{code:'METADATA_NOT_READY'});return this.serverId;}});this.blobCache=options.blobCache;this.onPending=options.onPending;this.canPublishPending=options.canPublishPending||(()=>true);this.retryDue=options.retryDue||(()=>true);this.onRetryFailure=options.onRetryFailure;this.onRetrySuccess=options.onRetrySuccess;this.pending=options.pending?.items||[];if(options.pending&&(options.pending.protocol!==3||options.pending.serverId!==this.serverId||!this.serverId))throw Error('Pending uploads require matching verified server identity');if(this.pending.length>6000)throw Error('Pending reference limit');for(const p of this.pending)this.checkPending(p);this.binaryBusy=false;this.binaryAbort=new AbortController();
 this.hasHandshakeBaseline=!!options.state;this.connectionTimings=new ConnectionTimings();this.onSyncState=options.onSyncState||(()=>{});this.onOutbox=options.onOutbox;this.localSequence=0;this.localOutbox=new Map();
 const restored=options.outbox??(options.state?['*']:[]);if(!Array.isArray(restored)||restored.length>8192||restored.some(p=>p!=='*'&&!supported(p)))throw Error('Invalid local outbox');
 for(const p of restored)this.localOutbox.set(p,++this.localSequence);
 const status=this.onStatus;this.onStatus=s=>{this.syncStatus=s;if(/错误|失败|拒绝|阻止|暂停/.test(s))this.lastError=s;status(s);this.onSyncState();};
 const ready=this.onReady;this.onReady=()=>{if(transientTransferFailure(this.lastError))this.lastError='';ready();this.queueConfirmation();};
 this.progressListener=tx=>{if(tx.origin==='remote')return;const paths=changedPaths(this.doc,tx);if(!paths.length)return;for(const p of paths)this.localOutbox.set(p,++this.localSequence);this.onSyncState();this.queueConfirmation();};this.doc.on('afterTransaction',this.progressListener);
 }
 // iOS can retain an OPEN WebSocket after its network connection is gone.
 // Keep the Y.Doc, verified identity and pending blobs; replace only transport.
 helloExtras(){const extra=this.hasHandshakeBaseline&&this.optionalCapabilities.includes(DELTA_HANDSHAKE_CAPABILITY)?clientVector(this.doc,this.serverId):{};this.helloVectorOffered=!!extra.vector;this.connectionTimings.vectorBytes=extra.vector?Math.floor(extra.vector.length*3/4)-(extra.vector.endsWith('==')?2:extra.vector.endsWith('=')?1:0):0;return extra;}
 verifyHandshake(m){if(m.handshake!==undefined&&!['full','delta'].includes(m.handshake)||m.handshake==='delta'&&(!this.helloVectorOffered||!this.serverId||!m.capabilities?.includes(DELTA_HANDSHAKE_CAPABILITY))){this.stopped=true;throw Error('Unverified delta handshake; local state retained');}}
 onHandshakeWelcome(m,raw){this.connectionTimings.mode=m.handshake==='delta'?'delta':'full';this.connectionTimings.welcomeBytes=new TextEncoder().encode(raw).length;}
 onHandshakeApplied(){this.hasHandshakeBaseline=true;}
 onHandshakePayload(bytes){this.connectionTimings.updateBytes=bytes;}
 onHandshakePhase(phase){this.connectionTimings.enter(phase);this.connectionPhase=phase;this.connectionProgressAt=Date.now();if(phase==='identity')this.onStatus('正在保存同步空间身份');else if(phase==='apply')this.onStatus('正在合并同步元数据');else if(phase==='metadata')this.onStatus('正在接收同步元数据；慢网请稍候（最长等待3分钟）');else if(phase==='prepare')this.onStatus('元数据已接收，正在校验并准备补传');}
 connect(){
  if(this.stopped||[0,1,2].includes(this.ws?.readyState))return;this.connectionTimings.begin();const previous=this.ws;super.connect();
  if(!this.ws||this.ws===previous)return;
  this.connectionPhase='connecting';this.connectionStartedAt=Date.now();this.connectionProgressAt=this.connectionStartedAt;this.terminalCloseCode=undefined;
  this.connectionNotice=undefined;
 }
 onTransportClose(event,close){
  this.connectionTimings.enter('closed');
  this.terminalCloseCode=close.terminal?event.code:undefined;
  this.connectionNotice=close.kind;
 }
 resume({handshakeTimeout=false}={}){
  if(this.stopped||this.transportBlocked||this.terminalCloseCode)return false;
  clearTimeout(this.timer);this.timer=undefined;const old=this.ws;
  this.ws=undefined;this.ready=false;this.metadataVerified=false;
  for(const r of this.requests.values()){clearTimeout(r.timer);r.reject(Error('Foreground reconnect; local edits retained'));}this.requests.clear();
  if(old){old.onopen=null;old.onmessage=null;old.onerror=null;old.onclose=null;try{old.close();}catch{}}
  if(handshakeTimeout){
   const {kind,status}=handshakeTimeoutClose;
   this.connectionTimings.enter('closed');
   this.connectionNotice=kind;
   this.scheduleReconnect();
   this.onStatus(status);
  }else this.connect();
  return true;
 }
 queueConfirmation(){clearTimeout(this.confirmTimer);if(this.ready&&!this.stopped)this.confirmTimer=setTimeout(()=>void this.confirmUploads().catch(()=>{}),250);}
 async confirmUploads(){
  if(!this.ready||this.stopped||this.transportBlocked||this.metadataBatch)return false;
  if(this.confirmation)return this.confirmation;
  const ws=this.ws,boundary=this.localSequence;
  this.confirmation=(async()=>{
   await this.request('barrier');if(this.ws!==ws||!this.ready||this.stopped)return false;
   if(this.persistence.persist&&(this.localOutbox.size||this.persistence.dirty||this.persistence.inFlight)){this.flushPersist(!!this.localOutbox.size);if(!await this.persistence.wait())throw Error('Local snapshot save failed; outbox retained');}
   const cleared=[];for(const [p,n] of this.localOutbox)if(n<=boundary){cleared.push([p,n]);this.localOutbox.delete(p);}
   try{if(cleared.length)await this.onOutbox?.([...this.localOutbox.keys()]);}catch(e){for(const [p,n] of cleared)if(!this.localOutbox.has(p))this.localOutbox.set(p,n);throw e;}
   this.connectionTimings.confirmed();this.lastConfirmedAt=Date.now();this.lastError='';this.onSyncState();return true;
  })().catch(e=>{if(this.ws!==ws)return false;this.lastError=String(e.message||e);this.onSyncState();if(this.ws===ws&&!this.stopped&&!this.transportBlocked&&this.lastError!=='Local snapshot save failed; outbox retained')this.resume();return false;}).finally(()=>{this.confirmation=null;if(this.localSequence>boundary)this.queueConfirmation();});
  return this.confirmation;
 }
 async checkConnection(){
  if(this.stopped||this.transportBlocked||this.terminalCloseCode)return false;
  // A close/error event is not guaranteed on mobile. Recover a stuck handshake
  // or CLOSING socket even when ready is already false. Successful cached
  // preparation renews inactivity: a large, productive queue is not a dead handshake.
  // Keep durable state intact.
  if(!this.ready){
   if(this.timer!==undefined){
    // The desktop heartbeat can outlive a throttled renderer timeout.
    if(Date.now()>=this.reconnectAt)this.resume();
    return false;
   }
   const timeout=this.ws?.readyState===1&&this.connectionPhase==='metadata'?180000:30000;
   if(!this.ws)this.resume();
   else if(Date.now()-Math.max(this.connectionStartedAt||0,this.connectionProgressAt||0)>=timeout)this.resume({handshakeTimeout:true});
   return false;
  }
  if(this.healthCheck)return this.healthCheck;
  const ws=this.ws;
  // Liveness must not wait behind a native snapshot write in confirmUploads.
  const job=this.request('barrier').then(()=>{if(this.ws!==ws||!this.ready)return false;this.queueConfirmation();return true;}).catch(e=>{if(this.ws===ws&&!this.stopped&&!this.transportBlocked){this.lastError=String(e.message||e);this.onSyncState();this.resume();}return false;});
  this.healthCheck=job;try{return await job;}finally{if(this.healthCheck===job)this.healthCheck=null;}
 }
 get pendingPaths(){return [...this.localOutbox.keys()];}
 async batchFiles(fn){if(this.metadataBatch)throw Error('Metadata batch already active');const vector=Y.encodeStateVector(this.doc);this.metadataBatch=true;try{return await fn();}finally{this.metadataBatch=false;if(this.ready&&!this.stopped)this.send({type:'update',update:encode(Y.encodeStateAsUpdate(this.doc,vector))});this.queueConfirmation();}}
 checkPending(p){if(!p||!p.version||!/^[a-f0-9-]{36}$/.test(p.version)||!supported(p.path)||!/^[a-f0-9]{64}$/.test(p.hash)||!Number.isSafeInteger(p.size)||p.size<0||p.size>maxFileSize(p.path))throw Error('Invalid pending image reference');if(p.recreateAfter!==undefined&&!validDeletionGeneration(p.recreateAfter))throw Error('Invalid deletion generation');}
 async putFile(path,source,options={}){if(largePdf(path,source.size)&&!this.serverCapabilities?.includes(LARGE_PDF_CAPABILITY))throw Error('Large PDF requires alpha.51 server; cached source retained');if(options.recreateAfter!==undefined&&(!validDeletionGeneration(options.recreateAfter)||!this.serverCapabilities?.includes(DELETION_GENERATION_CAPABILITY)))throw Error('Deletion generation requires upgraded server; cached source retained');if(options.ifAbsent&&(!this.serverCapabilities?.includes(SAFE_PUBLISH_CAPABILITY)||!this.serverCapabilities?.includes(CONFLICT_CAPABILITY)))throw Error('Server does not support safe absent-only publication');if(!supported(path)||source.size>maxFileSize(path))throw Error('Unsupported file or per-type size limit');const transport=this.ws,base=Object.hasOwn(options,'base')?options.base:content(this.doc,path),version=options.version||crypto.randomUUID();const ref=await this.blobs.upload(source,{signal:this.binaryAbort.signal,...options});if(this.stopped)throw Error('Client closed; cached source retained');if(this.ws!==transport||!this.metadataVerified||transport?.readyState!==1)throw Object.assign(Error('Disconnected before version publication; cached source retained'),{code:'METADATA_NOT_READY'});if(options.prepareOnly)return ref;if(options.beforePublish){await options.beforePublish();if(this.ws!==transport||!this.metadataVerified||transport?.readyState!==1)throw Object.assign(Error('Disconnected during checked publication'),{code:'METADATA_NOT_READY'});}if(options.ifAbsent&&(this.ws!==transport||!this.metadataVerified||!this.ready))throw Object.assign(Error('Disconnected before checked publication'),{code:'METADATA_NOT_READY'});if(this.serverCapabilities?.includes(CONFLICT_CAPABILITY)&&!this.ready)throw Error('Disconnected before version publication; cached source retained');if(this.ready&&this.serverCapabilities?.includes(CONFLICT_CAPABILITY)){await this.request('publish-file',{path,ref,version,base,preserveDeleted:!!options.preserveDeleted,...(options.recreateAfter?{recreateAfter:options.recreateAfter}:{}),...(options.ifAbsent?{ifAbsent:true}:{})});return ref;}this.doc.transact(()=>{const deleted=options.preserveDeleted&&this.doc.getMap('deleted').has(path);put(this.doc,path,{kind:fileKind(path),...ref,version});if(deleted)remove(this.doc,path);});return ref;}

 async downloadFile(path,sink,options){const ref=content(this.doc,path);if(!ref||ref.kind==='text')throw Error('Versioned file missing');return this.blobs.download(ref,sink,{signal:this.binaryAbort.signal,...options});}
 async putImage(path,source,options){if(/\.md$|\.pdf$/i.test(path))throw Error('Image path required');return this.putFile(path,source,options);}
 async downloadImage(path,sink,options){return this.downloadFile(path,sink,options);}
 async stageImage(path,source,options){if(/\.md$|\.pdf$/i.test(path))throw Error('Image path required');return this.stageFile(path,source,options);}
 // Offline staging needs an immutable durable cache plus explicit persisted
 // pending manifest. Only refs enter that manifest; never source byte buffers.
 async stageFile(path,source,options){if(this.binaryBusy)throw Error('Binary operation busy');if(!this.serverId||!this.blobCache||!this.onPending)throw Error('Verified identity, durable blob cache and pending persistence required');if(!supported(path)||source.size>maxFileSize(path))throw Error('Unsupported file or per-type size limit');if(this.pending.length>=6000)throw Error('Pending reference limit');this.binaryBusy=true;try{const ref=await this.blobCache.stage(source,{signal:this.binaryAbort.signal,...options}),previous=[...this.pending].reverse().find(p=>p.path===path),item={path,...ref,version:crypto.randomUUID(),...(options?.recreateAfter?{recreateAfter:options.recreateAfter}:{}),base:previous?{kind:fileKind(path),hash:previous.hash,size:previous.size,version:previous.version}:options&&Object.hasOwn(options,'base')?options.base:content(this.doc,path)};if(previous?.hash===ref.hash&&previous?.size===ref.size||!previous&&sameContent(item.base,{kind:fileKind(path),...ref}))return ref;const next=[...this.pending,item];await this.onPending({protocol:3,serverId:this.serverId,items:next});this.pending=next;this.onSyncState();return ref;}finally{this.binaryBusy=false;}}
 // A version in the local CRDT is a hint only. Ask the authenticated server
 // to acknowledge the original immutable reference before settling the queue.
 async confirmKnownPending(p){
  if(!this.serverCapabilities?.includes(CONFLICT_CAPABILITY))return false;
  const known=this.doc.getMap('blobVersions').get(p.version);
  if(!known)return false;
  if(known.path!==p.path||known.hash!==p.hash||known.size!==p.size)throw Error('Immutable pending version mismatch; local queue retained');
  let result;
  try{
   result=await this.request('publish-file',{
    path:p.path,version:p.version,ref:{hash:p.hash,size:p.size},base:p.base??null,preserveDeleted:true,
    ...(p.recreateAfter?{recreateAfter:p.recreateAfter}:{}),
   });
  }catch(error){
   // A restored local snapshot may know a reference that the server has not
   // stored yet. Use the ordinary cached upload if the server lacks its bytes.
   if(error.message==='Referenced blob is not durably uploaded')return false;
   throw error;
  }
  if(result!==true&&result?.retainedCurrent!==true)throw Error('Server did not acknowledge pending version');
  return true;
 }
 async flushPending(options){
  if(!this.pending.length)return;
  if(this.binaryBusy)throw Error('Binary operation busy');
  if(!this.blobCache||!this.onPending)throw Error('Invalid cached upload configuration');
  const transport=this.ws;
  const checkConnection=()=>{
   if(this.stopped||this.ws!==transport||transport?.readyState!==1||!this.ready||!this.metadataVerified)
    throw Object.assign(Error('Connect before resuming cached uploads'),{code:'METADATA_NOT_READY'});
  };
  checkConnection();
  this.binaryBusy=true;
  const blocked=new Set();
  try{
   for(const p of [...this.pending]){
    if(blocked.has(p.path)||!this.canPublishPending(p.path)||!this.retryDue(p.path)){
     blocked.add(p.path);
     continue;
    }
    try{
     checkConnection();
     if(!await this.confirmKnownPending(p)){
      checkConnection();
      await this.putFile(p.path,this.blobCache.source(p),{
       ...options,version:p.version,base:p.base,preserveDeleted:true,...(p.recreateAfter?{recreateAfter:p.recreateAfter}:{}),
      });
     }
     checkConnection();
     await this.request('barrier');
     checkConnection();
     this.flushPersist(true);
     if(!this.persistence.persist||!await this.persistence.wait())throw Error('Save metadata snapshot before removing pending reference');
     checkConnection();
     const next=this.pending.filter(x=>x!==p);
     await this.onPending({protocol:3,serverId:this.serverId,items:next});
     this.pending=next;
     await this.onRetrySuccess?.(p.path);
     this.onSyncState();
    }catch(error){
     blocked.add(p.path);
     if(!this.onRetryFailure)throw error;
     await this.onRetryFailure(p.path,error);
     if(this.ws!==transport||!this.ready)break;
    }
   }
  }finally{this.binaryBusy=false;}
 }

 close(){clearTimeout(this.confirmTimer);this.doc.off('afterTransaction',this.progressListener);this.binaryAbort.abort();return super.close();}
}
