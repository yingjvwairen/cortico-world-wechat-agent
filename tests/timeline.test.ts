import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture, until } from './fixture.ts';
import type { Message } from '../src/native.ts';

type Fixture = Awaited<ReturnType<typeof fixture>>;
const panel = (f: Fixture) => (method: string, ...args: unknown[]) =>
  f.world.webUi().invoke!('calls', method, args) as Promise<any>;

function sample(id: string, overrides: Partial<Message> = {}): Message {
  return { accountId: 'test', id, threadId: 'alice', type: 1, direction: 'incoming',
    senderId: 'alice', serverId: null, createdAt: new Date().toISOString(), body: '测试 ' + id, ...overrides };
}

test('只读浏览包含尚无消息的会话，不需要开启回复，不向模型投递', async t => {
  const f = await fixture(t);
  const { binding } = await f.grant(['alice', 'room@chatroom', 'other'], false);
  const calls = panel(f);
  f.messages.set('a', sample('a', { createdAt: '2026-12-13T04:05:06Z' }));
  f.messages.set('b', sample('b', { threadId: 'room@chatroom', senderId: 'member',
    body: '明天开会', createdAt: '2026-12-14T04:05:06Z' }));
  const threads = await calls('conversations', binding);
  assert.deepEqual(threads.map((p: any) => p.id), ['room@chatroom', 'alice', 'other']);
  assert.equal(threads[0].preview, '明天开会');
  assert.equal(threads[2].preview, '');
  assert.deepEqual((await calls('messages', binding, 'other')).items, []);
  const group = await calls('messages', binding, 'room@chatroom');
  assert.equal(group.items[0].sender, '墨鱼');
  assert.equal(group.items[0].text, '明天开会');
  assert.equal(f.received.length, 0);
  assert.equal(f.sent.length, 0);
  await assert.rejects(calls('messages', 'old', 'alice'), /账号/);
  await assert.rejects(calls('dial', 'alice', 'voice', 'old'), /账号/);
  await assert.rejects(calls('messages', binding, 'service'), /已接入/);
  await f.grant(['other'], false);
  await assert.rejects(calls('messages', binding, 'alice'));
});

test('本地搜索按会话和搜索词翻页，收发顺序、引用、撤回和附件只呈现可见内容', async t => {
  const f = await fixture(t);
  const { binding } = await f.grant(['alice', 'other']);
  const calls = panel(f);
  for (let i = 0; i < 39; i++) f.messages.set(String(i), sample(String(i)));
  f.messages.set('bad', sample('bad', { accountId: 'unrelated' }));
  f.messages.set('file', sample('file', { type:49, appMessageType:6, body:'<msg><appmsg>raw</appmsg></msg>' }));
  f.messages.set('unsent', sample('unsent', { recall:{}, body:'这条不能展示' }));
  f.messages.set('mine', sample('mine', { direction:'outgoing', quote:{ embeddedText:'原文', senderName:'青禾' } }));
  const page = await calls('messages', binding, 'alice');
  assert.equal(page.items.at(-1).own, true);
  assert.equal(page.items.at(-1).quote, '原文');
  assert.equal(page.items.at(-2).text, '消息已撤回');
  assert.equal(page.items.at(-3).kind, '文件');
  assert.doesNotMatch(JSON.stringify(page), /<msg>|不能展示|unrelated|bad/);
  assert.ok(page.next);
  await assert.rejects(calls('messages', binding, 'other', '', page.next), /翻页/);
  await assert.rejects(calls('messages', binding, 'alice', '测试', page.next), /翻页/);
  const earlier = await calls('messages', binding, 'alice', '', page.next);
  assert.equal(earlier.items[0].id, '0');
  assert.equal(earlier.next, null);
  const hits = await calls('messages', binding, 'alice', '测试 21');
  assert.deepEqual(hits.items.map((m: any) => m.id), ['21']);
  assert.equal(f.sent.length, 0);
});

test('未知回执可定位到较早的准确提问，停止提醒不伪造成功或重发，重启后保留', async t => {
  const f = await fixture(t);
  const { binding } = await f.grant(['alice', 'room@chatroom']);
  const calls = panel(f);
  f.native.state = 'needs_review';
  f.incoming('question');
  await until(() => f.received.length === 1);
  const eventRef = f.ref();
  await f.reply(eventRef);
  for (let i = 0; i < 82; i++) f.messages.set(String(i), sample(String(i), { body:'同样的内容' }));
  const result = await f.invoke('receipts', binding);
  assert.equal(result.pending, 1);
  assert.equal(result.receiptReport.review, 1);
  assert.equal(result.outstanding[0].name, '青禾');
  assert.equal(result.outstanding[0].canLocate, true);
  const ref=result.outstanding[0].ref;
  assert.ok(ref.startsWith(eventRef) && ref.length===24);
  assert.equal((await calls('state')).outstanding[0].ref, ref);
  await assert.rejects(calls('messages', binding, 'room@chatroom', '', null, ref));
  const target = await calls('messages', binding, 'alice', '', null, ref);
  assert.equal(target.anchor, 'question');
  assert.equal(target.items[0].id, 'question');
  const nearby = await f.invoke('receiptContext', binding, 'alice', ref);
  assert.equal(nearby.anchor, 'question');
  assert.equal(nearby.items.length, 6);
  await assert.rejects(f.invoke('receiptContext', binding, 'alice'));
  await assert.rejects(f.invoke('acknowledge', 'old', ref));
  const stopped = await f.invoke('acknowledge', binding, ref);
  assert.equal(stopped.pending, 0);
  assert.equal(stopped.lastReceipt, '');
  assert.deepEqual(stopped.outstanding, []);
  assert.equal((await f.invoke('state')).lastReceipt, '');
  assert.equal((await f.invoke('receipts', binding)).receiptReport.total, 0);
  await assert.rejects(calls('messages', binding, 'alice', '', null, ref));
  await f.world.stop();
  await f.world.start(f.host);
  await f.phase('online');
  assert.equal((await f.invoke('state')).pending, 0);
  await f.reply(eventRef).catch(() => {});
  assert.equal(f.sent.length, 1);
});

test('停止提醒后，迟到的回执仍更新原记录，不再显示在账号卡片上', async t => {
  const f = await fixture(t);
  const { binding } = await f.grant(['alice']);
  f.native.state = 'needs_review';
  f.incoming('one');
  await until(() => f.received.length === 1);
  const ref = f.ref();
  await f.reply(ref);
  const {outstanding} = await f.invoke('receipts', binding);
  await f.invoke('acknowledge', binding, outstanding[0].ref);
  f.push({ id: 'wx-test', accountId: 'test', destination: 'alice', state: 'accepted' }, 'send.updated');
  f.incoming('marker');
  await until(() => f.received.length === 2);
  assert.match(String(await f.reply(ref)), /已接受/);
  const state = await f.invoke('state');
  assert.equal(state.lastReceipt, '');
  assert.equal(state.pending, 0);
  assert.equal(f.sent.length, 1);
});

test('查询问题和微信处理中分别报告，错配不认领，收到有效回执后解除提醒', async t => {
  const f = await fixture(t);
  const { binding } = await f.grant(['alice']);
  f.native.state = 'sending';
  f.incoming('one');
  await until(() => f.received.length === 1);
  await f.reply(f.ref());
  const { key } = f.sent[0];
  const original = f.receipts.get(key);
  const working = await f.invoke('receipts', binding);
  assert.equal(working.outstanding[0].review, false);
  await assert.rejects(f.invoke('acknowledge', binding, f.ref()));
  f.receipts.set(key, { ...original, destination:'wrong', state:'accepted' });
  const wrong = await f.invoke('receipts', binding);
  assert.equal(wrong.pending, 1);
  assert.equal(wrong.receiptReport.problems, 1);
  f.receipts.set(key, { ...original, state:'accepted' });
  const accepted = await f.invoke('receipts', binding);
  assert.equal(accepted.pending, 0);
  assert.equal(accepted.receiptReport.accepted, 1);
  assert.equal(f.sent.length, 1);
});

test('会话版本各自独立，消息修改、撤回与删除无需改变末条预览', async t=>{
  const f=await fixture(t);
  const {binding}=await f.grant(['alice','other'],false);
  const calls=panel(f);
  const versions=async()=> (await calls('state')).timelineVersions;
  f.messages.set('first',sample('first'));
  f.messages.set('last',sample('last'));
  const preview=await calls('conversations',binding,['alice']);
  const original=await versions();
  for(const kind of ['message.updated','message.recalled','message.deleted']){
    const before=await versions();
    f.push({threadId:'alice',messageId:'first',origin:'catchup'},kind);
    let after=await versions();
    for(let i=0; i<100 && after.alice===before.alice; i++){
      await new Promise(resolve=>setTimeout(resolve,10));
      after=await versions();
    }
    assert.ok(after.alice>before.alice);
    assert.equal(after.other,original.other);
  }
  assert.deepEqual(await calls('conversations',binding,['alice']),preview);
  assert.deepEqual(preview.map((p:any)=>p.id),['alice']);
  assert.deepEqual(await calls('conversations',binding,['service']),[]);
  assert.equal(f.sent.length,0);
  assert.equal(f.received.length,0);
});

test('登录账号、移除和回执的版本变更不污染其他聊天', async t=>{
  const f=await fixture(t);
  const {binding}=await f.grant(['alice','other']);
  const calls=panel(f);
  const versions=async()=> (await calls('state')).timelineVersions;
  const first=await versions();
  f.push({threadId:'other',accountId:'foreign'},'message.updated');
  f.incoming('hello');
  await until(()=>f.received.length===1);
  const before=await versions();
  assert.equal(before.other,first.other);
  assert.ok(before.alice>first.alice);
  await f.reply(f.ref());
  const after=await versions();
  assert.ok(after.alice>before.alice);
  assert.equal(after.other,before.other);
  await f.grant(['other']);
  assert.deepEqual(Object.keys(await versions()),['other']);
  assert.deepEqual((await calls('conversations',binding,['alice','other'])).map((p:any)=>p.id),['other']);
});
