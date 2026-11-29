import test from 'node:test';import assert from 'node:assert/strict';import {badgeState} from '../src/v3/sync-badge.mjs';import {syncSections} from '../src/v3/review-presentation.mjs';
test('slow handshake has an explicit stage without claiming file completion or byte percentage',()=>{for(const [phase,label] of [['metadata','接收元数据'],['prepare','准备补传']]){const b=badgeState({connectionPhase:phase,reconnecting:true,ready:false,pendingVersions:154,uploads:154,progress:{available:true,completed:4550,total:4705,remaining:155,retry:1,active:0}});assert(b.display.includes(label));assert(b.counts.includes('154版本'));assert(b.counts.includes('当前未核对'));assert(!b.counts.includes('%'));const cards=syncSections({connectionPhase:phase,connecting:true,ready:false});assert(cards[0].text.includes(phase==='metadata'?'接收同步元数据':'准备补传'));}});
test('sync status distinguishes authentication rejection from automatic timeout recovery',()=>{
 const timeout={connectionNotice:'handshake-timeout',reconnecting:true,connecting:true};
 assert.match(badgeState(timeout).display,/自动重试/);
 assert.match(syncSections(timeout)[0].text,/握手超时/);
 const credentials={connectionNotice:'credentials',error:true};
 assert.equal(badgeState(credentials).busy,false);
 assert.match(badgeState(credentials).display,/认证失败/);
 assert.match(syncSections(credentials)[0].text,/检查同步令牌/);
});
