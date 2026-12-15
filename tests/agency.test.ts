import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync,writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { fixture, until } from './fixture.ts';
import { nativeRoutes } from '../src/native-contract.ts';

const group = 'room@chatroom';
const asJson = (value:unknown) => JSON.parse(String(value));
const request = (id:string) => ({id,direction:'incoming',isContact:false,actionable:true,
  updatedAt:Math.floor(Date.now()/1000),version:'v1',message:'模拟申请'});

test('一条消息可连续回复不同内容，逐条保存回执，重放同一调用只查结果', async t => {
  const f = await fixture(t);
  const {binding} = await f.grant(['alice']);
  f.incoming('one');
  await until(() => f.received.length === 1);
  const ref=f.ref();
  f.native.state='needs_review';
  const first = {ref,text:'到了吗'};
  const next = {ref,text:'楼下见',quote:true};
  const done = await Promise.all([f.tool('send',first,'one'),f.tool('send',next,'two'),f.tool('send',first,'one')]);
  assert.equal(asJson(done[0]).receipt,asJson(done[2]).receipt);
  assert.notEqual(asJson(done[1]).receipt,asJson(done[0]).receipt);
  assert.equal(asJson(await f.tool('job',{id:asJson(done[1]).receipt})).state,'needs_review');
  assert.deepEqual(f.sent.map(p=>p.body.text),['到了吗','楼下见']);
  assert.notEqual(f.sent[0].key,f.sent[1].key);
  const state = await f.invoke('state');
  assert.equal(state.pending,2);
  const second=state.outstanding[0].ref;
  assert.notEqual(second,ref);
  assert.equal((await f.invoke('receiptContext',binding,'alice',second)).anchor,'one');
  await f.invoke('acknowledge',binding,second);
  assert.equal((await f.invoke('state')).pending,1);
  await f.world.stop();
  await f.world.start(f.host);
  await f.phase('online');
  await f.tool('send',next,'two');
  assert.equal(f.sent.length,2);
  assert.equal((await f.invoke('state')).pending,1);
  await assert.rejects(f.tool('send',{ref,text:'内容被改了'},'two'),/同一次调用/);
});

test('主动联系无需入站消息，能连续发文字、媒体和链接，传错目标、关闭互动后不提交', async t=>{
  const f=await fixture(t);
  await f.grant(['alice','other',group]);
  const contacts=asJson(await f.tool('chats',{search:'青禾'})).items;
  assert.equal(contacts.length,2);
  await assert.rejects(f.tool('send',{chat:'青禾',text:'你好'}),/唯一/);
  const chat=contacts[0].chat;
  const args={chat,text:'问候'};
  await Promise.all([f.tool('send',args,'a'),f.tool('send',args,'a'),f.tool('send',{chat,kind:'file',name:'笔记.txt',text:'正文'},'b')]);
  await f.tool('send',{chat,kind:'share',card:{title:'一篇文章',url:'https://example.com'}},'c');
  await f.tool('send',{chat,kind:'pat',card:{userId:'alice'}},'d');
  assert.deepEqual(f.sent.map(p=>p.body.kind||'text'),['text','file','share','pat']);
  assert.ok(f.sent.every(p=>p.body.threadId==='alice'));
  await assert.rejects(f.tool('send',{chat,kind:'share',card:{threadId:'other',title:'测试',url:'https://example.org'}}));
  await assert.rejects(f.tool('send',{chat,kind:'pat',card:{userId:'other'}}));
  await assert.rejects(f.tool('send',{chat,text:'错误',quote:true}));
  await assert.rejects(f.tool('send',{chat,kind:'image',handle:'mem:PARTNER.md'}));
  await assert.rejects(f.tool('send',{chat:'未接入',text:'hi'}));
  await f.grant(['alice'],false);
  await assert.rejects(f.tool('send',args,'e'));
  assert.equal(f.sent.length,4);
});

test('可以引用本聊天旧消息，不能越过聊天边界或引用已撤回的内容', async t=>{
  const f=await fixture(t);
  await f.grant(['alice', group]);
  f.incoming('old','alice',{body:'旧资料',createdAt:'2025-05-23T08:00:00Z'},'catchup');
  f.incoming('another',group,{},'catchup');
  f.incoming('recalled','alice',{recall:{}},'catchup');
  const chat='青禾';
  const data=asJson(await f.tool('history',{chat,search:'旧资料'}));
  assert.match(data.messages[0].ref,/^[a-f0-9]{8}$/);
  await f.tool('send',{chat,text:'补充说明',quoteId:data.messages[0].ref});
  assert.equal((f.sent[0].body.quote as any).messageId,'old');
  for (const id of ['another','recalled']) await assert.rejects(f.tool('send',{chat,text:'越界',quoteId:id}));
  assert.equal(f.sent.length,1);
});

test('重启后待核对回执不丢失，半小时前的同聊天消息可补充，权限仍按当前状态', async t=>{
  const f=await fixture(t);
  const {binding}=await f.grant(['alice']);
  f.incoming('before');
  await until(()=>f.received.length===1);
  const ref=f.ref();
  await f.world.stop();
  const file=join(f.dir,'wechatagent','sessions',binding+'.json');
  const saved=asJson(readFileSync(file,'utf8'));
  const row=saved.sources[0];
  row.createdAt-=7200000;
  const attempt={digest:createHash('sha256').update(JSON.stringify(['原有消息',false])).digest('hex'),state:'needs_review',hidden:true};
  saved.deliveries.push({ref:row.ref,sourceRef:row.ref,threadId:'alice',messageId:row.messageId,attempt});
  writeFileSync(file,JSON.stringify(saved));
  await f.world.start(f.host);
  await f.phase('online');
  await f.tool('send',{ref,text:'原有消息'});
  assert.equal(f.sent.length,0);
  assert.equal((await f.invoke('state')).pending,0);
  await f.tool('send',{ref,text:'稍后想起的补充',quote:true});
  assert.equal(f.sent.length,1);
  await f.grant([]);
  await assert.rejects(f.tool('send',{ref,text:'不可再联系'}));
});

test('收到外部发言本身不执行操作，模型可选择其他聊天，原生发送与普通回复共用回执', async t=>{
  const f=await fixture(t);
  await f.grant(['alice','other',group]);
  f.incoming('one','other');
  await until(()=>f.received.length===1);
  assert.equal(f.sent.length,0);
  assert.match(String(await f.tool('native',{operation:'listGroups'})),/读书会/);
  await f.tool('send',{ref:f.ref(),chat:'读书会',text:'跨群'});
  assert.equal(f.sent[0].body.threadId,group);
  f.world.onTurnEnded();
  f.incoming('admin',group,{senderId:'alice'});
  await until(()=>f.received.length===2);
  const ref=f.ref(1);
  const body={threadId:group,text:'你好',mentions:{userIds:['member']}};
  await f.tool('native',{ref,operation:'createSend',body});
  await f.tool('send',{ref,text:'你好',mentions:['member']});
  assert.equal(f.sent.length,2);
  await f.tool('send',{ref,text:'另一个聊天',chat:'读书会'});
  assert.equal(f.sent.length,3);
});

test('朋友圈发布只提交一次，异步任务可查，缺少必填参数和本机维护命令不会执行', async t=>{
  const f=await fixture(t);
  await f.grant(['alice']);
  const publish={operation:'postMoment',body:{content:{kind:'text',text:'模拟朋友圈'},visibility:{kind:'only_me'}}};
  const result=asJson(await f.tool('native',publish));
  assert.equal(result.data.state,'queued');
  await assert.rejects(f.tool('native',publish),/已经提交/);
  assert.equal(asJson(await f.tool('job',{id:result.data.id})).state,'succeeded');
  await assert.rejects(f.tool('job',{id:'unknown'}));
  for(const operation of ['deleteMoment','addGroupMembers','sendContactRequest','issueToken','createSend','acceptTransfer','listTokens']) {
    await assert.rejects(f.tool('native',{operation}));
  }
  assert.equal(f.socialActions.length,1);
  assert.equal(f.socialActions[0].path,'moments');
  assert.ok(f.socialActions[0].key);
  await f.world.stop();
  await f.world.start(f.host);
  await f.phase('online');
  assert.equal(asJson(await f.tool('job',{id:result.data.id})).state,'succeeded');
});

test('新好友申请只唤醒一次，附言不产生授权，可暂不处理、接受或独立删除本地记录', async t=>{
  const f=await fixture(t);
  await f.grant(['alice']);
  await until(()=>!!f.streams.size);
  f.requests.set('a',request('a'));
  f.requests.set('b',request('b'));
  f.requests.set('old',{...request('old'),updatedAt:1611000000});
  for(const requestId of ['old','a','a'])f.push({requestId,accountId:'test'},'friend_request.updated');
  await until(()=>f.received.length===1);
  assert.equal(f.received[0].type,'wechatagent.friend_request');
  assert.equal(f.received[0].origin,'external');
  assert.equal(f.socialActions.length,0);
  const get={operation:'contactRequest',path:{id:'a'}};
  assert.equal(asJson(await f.tool('native',get)).data.version,'v1');
  const accept={operation:'acceptContactRequest',path:{id:'a'},body:{expectedVersion:'v1'}};
  assert.equal(f.requests.get('b')!.isContact,false);
  const before=f.requestReads.length;
  await assert.rejects(f.tool('native',{...accept,body:{expectedVersion:'stale'}}), /已变化/);
  assert.equal(f.socialActions[0].body.expectedVersion,'stale');
  assert.equal(f.requestReads.length,before);
  assert.equal(f.requests.get('a')!.isContact,false);
  assert.equal(f.sent.length,0);
  assert.equal(f.socialActions.filter(x=>x.path==='moments').length,0);
  await f.tool('native',accept);
  assert.ok(f.requests.get('a')?.isContact);
  assert.equal(f.requests.size,3);
  f.world.onTurnEnded();
  await f.tool('native',{operation:'deleteContactRequest',path:{id:'b'},body:{expectedVersion:'v1'}});
  assert.equal(f.socialActions.at(-1)?.method,'DELETE');
  assert.equal(f.requestReads.length,before);
  assert.ok(!f.requests.has('b'));
  assert.equal(f.received.length,1);
  assert.equal((await f.invoke('state')).grants.length,1);
});

test('统一目录同时列出专用工具、实时能力、所有账号接口及其权限', async t=>{
  const f=await fixture(t);
  const menu=asJson(await f.tool('capabilities',{}));
  assert.ok(menu.tools.calls.includes('wechatagent_call'));
  assert.ok(menu.tools.messages.includes('wechatagent_send'));
  assert.equal(menu.runtime.send,false);
  assert.equal(Object.values(menu.native).flatMap((x:any)=>x.operations).length,
    Object.values(nativeRoutes).filter(r=>r.mode==='action').length);
  assert.match(String(await f.tool('capabilities',{operation:'postMoment'})),/由桌宠结合聊天与记忆判断/);
  assert.match(String(await f.tool('capabilities',{operation:'createSend'})),/mentions/);
  assert.match(String(await f.tool('capabilities',{category:'calls'})),/call.invite/);
  assert.match(String(await f.tool('capabilities',{operation:'wechatagent_send'})),/quoteId/);
});

test('删除针对模型看到的申请版本；申请更新时只回报冲突，不刷新、不自动重试', async t=>{
  const f=await fixture(t);
  await f.grant(['alice']);
  const row=request('a');
  f.requests.set('a',row);
  const data=asJson(await f.tool('native',{operation:'contactRequest',path:{id:'a'}})).data;
  row.version='v2';
  await assert.rejects(f.tool('native',{operation:'deleteContactRequest',path:{id:'a'},body:{expectedVersion:data.version}}),/已变化/);
  assert.equal(f.socialActions.length,1);
  assert.equal(f.socialActions[0].body.expectedVersion,'v1');
  assert.deepEqual(f.requestReads,['a']);
  assert.ok(f.requests.has('a'));
});

test('同一聊天按调用顺序发送，另一聊天不等待慢附件；准备期间移除聊天会阻止后续投递', async t=>{
  const f=await fixture(t);
  await f.grant(['alice',group]);
  let resume!: () => void;
  const barrier = new Promise<void>(resolve=>{resume=resolve;});
  let uploading=false;
  const original = f.api.upload.bind(f.api);
  t.mock.method(f.api,'upload',async (...args:Parameters<typeof original>)=>{
    uploading=true;
    await barrier;
    return original(...args);
  });
  const first=f.tool('send',{chat:'青禾',kind:'file',text:'文件内容'},'file');
  await until(()=>uploading);
  const next=f.tool('send',{chat:'青禾',text:'文件后面'},'after');
  try {
    await f.tool('send',{chat:'读书会',text:'群聊不必等待'},'other');
    assert.equal(f.sent.length,1);
    assert.equal(f.sent[0].body.threadId,group);
    await f.grant([group]);
  } finally { resume(); }
  const results=await Promise.allSettled([first,next]);
  assert.ok(results.every(r=>r.status==='rejected'));
  assert.equal(f.sent.length,1);
});

test('原生行内 @ 保留 UTF-16 位置，系统通知仍可回应',async t=>{
  const f=await fixture(t);
  await f.grant([group]);
  f.incoming('notice',group,{type:10000,senderId:null,body:'成员加入'});
  await until(()=>f.received.length===1);
  const positions=[{start:2,end:6,index:0}];
  await f.tool('send',{ref:f.ref(),text:'欢迎@墨鱼\u2005加入',mentions:['member'],positions});
  assert.deepEqual(f.sent[0].body.mentions,{userIds:['member'],positions});
  await assert.rejects(f.tool('send',{ref:f.ref(),text:'越权',mentions:['notify@all']}));
});

test('发送意图由调用编号区分，允许有意重复相同内容，不重放同一次调用或未确认的同文消息', async t=>{
  const f=await fixture(t);
  await f.grant(['alice']);
  f.incoming('hello');
  await until(()=>f.received.length===1);
  const args={ref:f.ref(),text:'哈哈'};
  for(const id of ['one','one','two','three','two']) await f.tool('send',args,id);
  assert.equal(f.sent.length,3);
  assert.equal(new Set(f.sent.map(x=>x.key)).size,3);
  f.native.state='needs_review';
  await f.tool('send',args,'uncertain');
  await f.tool('send',args,'reconsidered');
  assert.equal(f.sent.length,4);
  assert.equal((await f.invoke('state')).pending,1);
});
