import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MessageRefs, messageKey } from '../src/message-refs.ts';
import { fixture, until } from './fixture.ts';

const room='room@chatroom';
function id(localId:string|number) {
  const parts={database:'message/message_0.db',table:'Msg_'+'a'.repeat(32),localId};
  return 'msg_'+Buffer.from(JSON.stringify(parts)).toString('base64url');
}
const card={type:49,appMessageType:5,body:'卡片正文',senderId:'member',link:{title:'同一标题',url:'https://mp.weixin.qq.com/s/test'}};
const parse=(raw:unknown)=>JSON.parse(String(raw));

test('两篇同名同网址文章，使用同一短引用完成直接读取、追问、历史引用和转发',async t=>{
  const f=await fixture(t);
  const {binding}=await f.grant([room,'alice']);
  const a=id('470'),b=id('471');
  assert.equal(a.length,135);
  assert.equal(id(470).length,132);
  f.incoming(a,room,card);
  f.incoming(b,room,card);
  await until(()=>f.received.length===2);
  const [first,second]=[f.ref(0),f.ref(1)];
  assert.match(first,/^[a-f0-9]{8}$/);
  assert.notEqual(first,second);
  assert.ok(!f.received[0].text.includes(a));
  const operation='getMessageArticle';
  for(const ref of [first,second]){
    const result=parse(await f.tool('native',{ref,operation}));
    assert.equal(result.data.messageId,ref);
    assert.match(result.data.markdown,/模拟公众号/);
  }
  f.world.onTurnEnded();
  f.incoming('question',room,{senderId:'another',body:'第一篇讲了什么？'});
  await until(()=>f.received.length===3);
  const ref=f.ref(2);
  const history=parse(await f.tool('history',{ref}));
  assert.deepEqual(history.messages.map((m:any)=>m.ref),[ref,second,first]);
  assert.equal(history.messages[0].wechatId,'another');
  assert.equal(history.messages[2].wechatId,'member');
  assert.ok(!JSON.stringify(history).includes('msg_'));
  const read=(target:string,origin=ref)=>f.tool('native',{operation,ref:origin,path:{id:target}});
  assert.equal(parse(await read(first)).data.messageId,first);
  for(const wrong of [id(470),'470',a,first.slice(0,7),'not-a-ref']) await assert.rejects(read(wrong));
  await assert.rejects(read(first,second));
  await f.tool('send',{ref,quoteId:first,text:'第一篇的重点是…'});
  assert.equal((f.sent[0].body.quote as any).messageId,a);
  assert.equal(f.sent[0].body.threadId,room);
  const cp=JSON.parse(readFileSync(join(f.dir,'wechatagent','sessions',binding+'.json'),'utf8'));
  assert.equal(cp.deliveries[0].sourceRef,messageKey(binding,room,'question'));
  assert.equal(cp.deliveries[0].messageId,'question');
  const body={messageIds:[second,first],mode:'separate',destination:'alice'};
  await f.tool('native',{ref,operation:'forwardMessages',body});
  assert.deepEqual(f.socialActions[0].body.messageIds,[b,a]);
  assert.deepEqual(body.messageIds,[second,first]);
  f.world.onTurnEnded();
  await assert.rejects(read(first),/失效/);
  assert.equal(parse(await f.tool('native',{ref:first,operation})).data.messageId,first);
});

test('历史目标不会冒充当前提问，不跨聊天，不创建新回复或领取权限',async t=>{
  const f=await fixture(t);
  await f.grant([room,'alice']);
  const raw=id('472');
  f.incoming(raw,room,card,'catchup');
  f.incoming('request',room,{senderId:'other'});
  f.incoming('another','alice');
  await until(()=>f.received.length===2);
  const ref=f.ref(0);
  const target=parse(await f.tool('history',{ref})).messages.find((r:any)=>r.链接类型).ref;
  await assert.rejects(f.reply(target));
  await assert.rejects(f.tool('red_packet',{ref:target,action:'open'}));
  await assert.rejects(f.tool('send',{ref:f.ref(1),quoteId:target,text:'错误聊天'}));
  await assert.rejects(f.tool('native',{ref:f.ref(1),operation:'getMessage',path:{id:target}}));
  await assert.rejects(f.tool('native',{ref:f.ref(1),operation:'forwardMessages',
    body:{messageIds:[target],mode:'separate',destination:'alice'}}));
  assert.equal(f.sent.length+f.socialActions.length+f.packets.requests.length,0);
  const own=parse(await f.tool('history',{chat:'读书会'})).messages.find((r:any)=>r.链接类型);
  assert.equal(own.ref,target);
  const read=()=>f.tool('native',{operation:'getMessageArticle',path:{id:target}});
  assert.match(String(await read()),/模拟公众号/);
  f.world.onTurnEnded();
  await assert.rejects(read(),/失效/);
});

test('遇到相同前缀时两条引用都延长，不会因其中一条离开缓存而改指另一条',()=>{
  const one={ref:'abcdef12aa'+'0'.repeat(14),threadId:'alice',messageId:'a',serverId:'1'};
  const two={ref:'abcdef12bb'+'0'.repeat(14),threadId:room,messageId:'b',serverId:'2'};
  const inputs=[one];
  const refs=new MessageRefs('binding',()=>inputs);
  const old=refs.short(one.ref);
  assert.equal(old,'abcdef12');
  inputs.push(two);
  assert.equal(refs.short(one.ref),'abcdef12aa');
  assert.equal(refs.short(two.ref),'abcdef12bb');
  assert.throws(()=>refs.target(old,undefined,room),/歧义/);
  assert.equal(refs.target(refs.short(one.ref)),one);
  inputs.shift();
  assert.throws(()=>refs.target(old),/歧义/);
  assert.equal(refs.target(refs.short(two.ref)),two);
  assert.throws(()=>refs.target('abcdef1'),/失效/);
});

test('同一消息不同长度的引用共用发送回执，重启后重放也不重复发送',async t=>{
  const f=await fixture(t);
  const {binding}=await f.grant(['alice']);
  f.incoming('input');
  await until(()=>f.received.length===1);
  const full=messageKey(binding,'alice','input');
  assert.equal(f.ref(),full.slice(0,8));
  const send=(ref:string)=>f.tool('send',{ref,text:'收到',quote:true},'same-invocation');
  const first=parse(await send(f.ref()));
  assert.equal(parse(await send(full.slice(0,12))).receipt,first.receipt);
  await f.world.stop();
  await f.world.start(f.host);
  await f.phase('online');
  assert.equal(parse(await send(full)).receipt,first.receipt);
  assert.equal(f.sent.length,1);
});

test('查历史附件时由提问定位聊天，消息撤回后短引用不可再用',async t=>{
  const f=await fixture(t);
  await f.grant([room,'alice']);
  const raw=id('474');
  f.attachments.set(raw,{data:Buffer.from('demo-file'),mime:'image/png',kind:'image'});
  f.incoming(raw,room,{type:3},'catchup');
  f.incoming('request',room);
  f.incoming('other','alice');
  await until(()=>f.received.length===2);
  const ref=f.ref();
  const messageRef=parse(await f.tool('history',{ref})).messages[1].ref;
  const get=(origin:string)=>f.tool('attachment',{ref:origin,messageRef});
  await assert.rejects(get(f.ref(1)));
  assert.equal(((await get(ref)) as any).blobs[0].bytes.toString(),'demo-file');
  f.messages.get(raw)!.recall={};
  await assert.rejects(get(ref),/撤回/);
  assert.equal(f.sent.length,0);
});

test('原生消息列表、收藏块和历史引用共用编号，普通文字和其他编号保持原样',async t=>{
  const f=await fixture(t);
  await f.grant([room]);
  const raw=id('492');
  f.incoming(raw,room,card,'catchup');
  f.incoming('ask',room);
  await until(()=>f.received.length===1);
  const ref=f.ref();
  const list=parse(await f.tool('native',{ref,operation:'listThreadMessages',path:{thread:room}}));
  const short=list.data.items[1].id;
  assert.match(short,/^[0-9a-f]{8}$/);
  assert.ok(!JSON.stringify(list).includes(raw));
  assert.equal(list.data.items[1].body,card.body);
  const read=parse(await f.tool('native',{operation:'getMessageArticle',ref,path:{id:short}}));
  assert.equal(read.data.messageId,short);
  const body={note:{blocks:[{kind:'message',messageId:short},{kind:'text',text:short},{kind:'existing',dataId:short}]}};
  await f.tool('native',{ref,operation:'addFavorite',body});
  assert.deepEqual(f.socialActions[0].body.note.blocks,[
    {kind:'message',messageId:raw},{kind:'text',text:short},{kind:'existing',dataId:short},
  ]);
  await assert.rejects(f.tool('native',{ref,operation:'forwardMessages',
    body:{destination:'alice',mode:'combine',messageIds:[short,'short']}}),/格式/);
  assert.equal(f.socialActions.length,1);
});

test('同一条长消息跨页仍使用同一引用，出现新消息时不随行号漂移',async t=>{
  const f=await fixture(t);
  await f.grant(['alice']);
  f.incoming(id('512'),'alice',{body:'用户的长文'.repeat(3700)});
  await until(()=>f.received.length===1);
  const ref=f.ref();
  const one=parse(await f.tool('history',{ref}));
  assert.equal(one.messages[0].ref,ref);
  f.incoming('later');
  await until(()=>f.received.length===2);
  const two=parse(await f.tool('history',{ref,cursor:one.nextCursor}));
  assert.equal(two.messages[0].ref,ref);
  assert.equal(two.messages[0].接续上页,true);
  assert.ok(!JSON.stringify(two).includes('msg_'));
});

test('能找到卡片但上游没有返回正文时，报告原始错误并提示可用浏览器',async t=>{
  const f=await fixture(t);
  await f.grant([room]);
  f.incoming('unavailable-card',room,card);
  f.incoming('ask',room);
  await until(()=>f.received.length===2);
  const ref=f.ref(1);
  const target=parse(await f.tool('history',{ref})).messages[1].ref;
  await assert.rejects(f.tool('native',{ref,operation:'getMessageArticle',path:{id:target}}),
    /已定位公众号卡片.*article_unavailable.*浏览器/);
  assert.equal(f.sent.length,0);
});
