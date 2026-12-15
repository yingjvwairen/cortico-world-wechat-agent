import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture, until } from './fixture.ts';
import { linkFields } from '../src/history.ts';
import { messageText } from '../src/session.ts';
import type { Message } from '../src/native.ts';

const room = 'room@chatroom';
const address = 'https://example.org/models/demo?q=2#intro';
const card = 'https://mp.weixin.qq.com/s/demo';

test('群友先贴网址，历史提供网址，后续电脑操作仅能核验本轮发言', async t => {
  const f = await fixture(t);
  const { binding } = await f.grant(['alice', room]);
  const panel = async (method: string, ...args: unknown[]) =>
    f.world.webUi().invoke!('calls', method, args) as Promise<Record<string, any>>;
  await panel('policy', binding, (await panel('state')).revision, 'alice', 'admin', true);
  f.incoming('shared', room, { body: address, senderId: 'someone' });
  await until(() => f.received.length === 1);
  const source = JSON.parse(f.received[0].text);
  assert.equal(source.链接类型, '文本网址');
  assert.equal(source.可核验电脑操作, undefined);
  assert.equal(source.文章消息ID, undefined);
  f.world.onTurnEnded();
  f.incoming('request', room, { senderId: 'alice', body: '@桌宠 看看上面那个链接讲了什么' });
  await until(() => f.received.length === 2);
  const ref = f.ref(1);
  const question = JSON.parse(f.received[1].text);
  assert.equal(question.可核验电脑操作, true);
  assert.match(question.公开信息查询, /跳过电脑权限核验/);
  assert.match(question.核验适用范围, /私有资料/);
  const result = JSON.parse(String(await f.tool('history', {ref})));
  assert.equal(result.messages[1].内容, address);
  assert.equal(result.messages[1].链接类型, '文本网址');
  assert.equal(result.messages[1].回复编号, undefined);
  await assert.rejects(f.tool('native', {ref:f.ref(0),operation:'getMessageArticle'}), /无需电脑操作核验/);
  await assert.rejects(f.tool('call_settings', {ref:f.ref(0)}), /未通过/);
  const check = JSON.parse(String(await f.tool('call_settings', {ref})));
  assert.equal(check.电脑操作核验, '通过');
  assert.equal(check.编号, ref);
  assert.equal(f.sent.length, 0);
  await f.reply(ref, '模拟阅读结果');
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].body.threadId, room);
});

test('只把真正的公众号文章卡片交给原生接口，普通网页卡片与粘贴网址使用桌宠浏览器', async t => {
  const f=await fixture(t);
  await f.grant(['alice']);
  f.incoming('pasted','alice',{body:card});
  f.incoming('external','alice',{type:49,appMessageType:5,link:{title:'分享',url:address}});
  f.incoming('article','alice',{type:49,appMessageType:5,link:{title:'文章',url:card}});
  await until(()=>f.received.length === 3);
  const rows = f.received.map(event => JSON.parse(event.text));
  assert.deepEqual(rows.map(m=>m.链接类型), ['文本网址','网页分享卡片','公众号文章卡片']);
  const read=(ref:string)=>f.tool('native',{operation:'getMessageArticle',ref});
  await assert.rejects(read(f.ref(0)), /普通网址/);
  await assert.rejects(read(f.ref(1)), /普通网址/);
  assert.match(String(await read(f.ref(2))),/模拟公众号文章正文/);
  const h=JSON.parse(String(await f.tool('history',{ref:f.ref(2)})));
  assert.equal(h.messages[0].文章消息ID,'article');
  assert.equal(h.messages[1].文章消息ID,undefined);
  await assert.rejects(f.tool('native',{ref:f.ref(),operation:'getMessageArticle',path:{id:'article'}}));
  f.messages.get('article')!.recall={};
  await assert.rejects(read(f.ref(2)),/变化/);
});

test('不信任标题、伪装域名或非网页协议，保留文本里的完整链接和问题', () => {
  const msg = {id:'1',type:49,link:{title:card,url:'https://mp.weixin.qq.com.example.org/s/demo'}} as Message;
  assert.equal(linkFields(msg).链接类型,'网页分享卡片');
  assert.deepEqual(linkFields({...msg,link:{url:'javascript:void(0)'}}),{});
  const text={...msg,type:1,body:'这个页面写了什么？ '+address};
  assert.equal(messageText(text),text.body);
  assert.equal(linkFields(text).链接类型,'文本网址');
  assert.deepEqual(linkFields({...msg,type:1,body:'没有网址'}),{});
});

test('无管理员和电脑授权也能定位群友分享的网页，公开阅读不附带其他操作权', async t => {
  const f = await fixture(t);
  await f.grant([room]);
  f.incoming('plain', room, { senderId: 'member1', body: address });
  f.incoming('article-card', room, { senderId: 'member1', type: 49, link: { url: card } });
  await until(() => f.received.length === 2);
  f.world.onTurnEnded();
  f.incoming('question', room, { senderId: 'member2', body: '这些链接说了什么？' });
  await until(() => f.received.length === 3);
  const ref = f.ref(2);
  assert.equal(JSON.parse(f.received[2].text).可核验电脑操作, undefined);
  assert.match(JSON.parse(f.received[2].text).公开信息查询, /直接阅读公开网页/);
  const history = JSON.parse(String(await f.tool('history', { ref })));
  assert.equal(history.messages[2].内容, address);
  const path = { id: history.messages[1].文章消息ID };
  const req = { ref, operation:'getMessageArticle', path };
  assert.match(String(await f.tool('native', req)), /模拟公众号文章正文/);
  await assert.rejects(f.tool('call_settings', { ref }));
  await assert.rejects(f.tool('native', { ...req, operation:'getMessage' }));
  await assert.rejects(f.tool('native', { ...req, operation:'listContacts' }));
  await assert.rejects(f.tool('native', { ...req, body: {} }));
  await assert.rejects(f.tool('native', { ...req, path: { ...path, extra: 1 } }));
  await assert.rejects(f.tool('native', { ...req, path: { id:'unseen' } }));
  f.world.onTurnEnded();
  await assert.rejects(f.tool('native', req));
  assert.equal(f.sent.length, 0);
});

test('历史文章绑定提问、会话、原网址和消息，分页时也检查撤回', async t => {
  const f = await fixture(t);
  await f.grant([room, 'alice']);
  f.incoming('long-article', room, { type:49, link:{ url:card } });
  f.incoming('ask',room,{ body:'请总结上面的内容' });
  f.incoming('unrelated','alice',{body:'另一条消息'});
  await until(()=>f.received.length===3);
  const ref=f.ref(1);
  const path={ id:'long-article' };
  const input={ ref, path, operation:'getMessageArticle' };
  await f.tool('history',{ref});
  await assert.rejects(f.tool('native',{ ...input,ref:f.ref(2) }));
  const m=f.messages.get('long-article')!;
  m.link={url:card+'-changed'};
  await assert.rejects(f.tool('native',input),/变化/);
  m.link={url:card};
  const page=JSON.parse(String(await f.tool('native',input)));
  assert.ok(page.nextCursor);
  await assert.rejects(f.tool('native',{ref:f.ref(2),cursor:page.nextCursor}));
  m.recall={};
  await assert.rejects(f.tool('native',{ref,cursor:page.nextCursor}),/变化/);
  assert.equal(f.sent.length,0);
});
