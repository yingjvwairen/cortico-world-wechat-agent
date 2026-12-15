import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, until } from './fixture.ts';
import { Calls } from '../src/calls.ts';

const group = 'room@chatroom';

test('按群读取同名成员并排除本人，文字、引用和原生 @ 一起提交且重试不重复', async t => {
  const f = await fixture(t);
  const { binding } = await f.grant(['alice', group]);
  f.incoming('one', group, { mentions: { state:'known', userIds:['fish2'], self:false } });
  await until(() => f.received.length === 1);
  const ref = f.ref();
  assert.deepEqual(JSON.parse(f.received[0].text).提及成员标识, ['fish2']);
  const result = JSON.parse(String(await f.tool('group_members', {ref, search:'墨鱼'})));
  assert.deepEqual(result.members.map((p: {id:string}) => p.id), ['member','fish2']);
  const calls = (method: string, ...args: unknown[]) => f.world.webUi().invoke!('calls',method,args) as Promise<any>;
  assert.deepEqual((await calls('groupMembers',binding,group)).items, result.members);
  await assert.rejects(calls('groupMembers','stale',group));
  await assert.rejects(calls('groupMembers',binding,'alice'));
  const args = { ref, text:'明天见', quote:true, mentions:['member','fish2'] };
  f.native.loseResponse = true;
  await f.tool('send', args, 'same-request');
  await f.tool('send', args, 'same-request');
  await assert.rejects(f.tool('send', {...args,mentions:['member']}, 'same-request'), /同一次调用/);
  assert.equal(f.sent.length, 1);
  assert.deepEqual(f.sent[0].body, {threadId:group, text:'明天见',
    quote:{messageId:'one',serverId:'9007199254740993'}, mentions:{userIds:['member','fish2']}});
});

test('不能给私聊、已退群成员、同名文字、自己或所有人发群提醒；不把普通的 @ 字符当作提醒', async t => {
  const f = await fixture(t);
  await f.grant(['alice',group]);
  f.incoming('one',group);
  f.incoming('two','alice');
  await until(() => f.received.length === 2);
  for (const mentions of [null,[],['owner'],['notify@all'],['member','member'],['gone'],['墨鱼'],['member','outsider'],{all:true}]) {
    await assert.rejects(f.tool('send',{ref:f.ref(), text:'你好', mentions}));
  }
  await assert.rejects(f.tool('send',{ref:f.ref(1), text:'你好', mentions:['member']}));
  assert.equal(f.sent.length,0);
  await f.reply(f.ref(),'请发到 hello@example.org');
  assert.equal(f.sent.length,1);
  assert.equal(f.sent[0].body.mentions,undefined);
});

test('模型可选择当前或其他已接入聊天拨号，不重复执行同一轮的相同拨号', async t => {
  const f = await fixture(t);
  await f.grant(['alice', group]);
  const dials: unknown[] = [];
  t.mock.method(Calls.prototype, 'dial', async (id:string, kind:string, members:unknown, check:()=>void) => {
    check(); dials.push([id,kind,members]); return 'current-call';
  });
  f.incoming('first','alice');
  await until(() => f.received.length === 1);
  await f.tool('dial',{kind:'voice',ref:f.ref(),chat:'读书会',invitees:['member']});
  await assert.rejects(f.tool('dial',{kind:'voice',ref:f.ref(),chat:'读书会',invitees:['member']}));
  const reply = await f.tool('dial',{ref:f.ref(),kind:'voice'});
  assert.match(String(reply),/等待接听/);
  assert.deepEqual(dials,[[group,'voice',['member']],['alice','voice',undefined]]);
  await assert.rejects(f.tool('dial',{ref:f.ref(),kind:'voice'}));
  f.world.onTurnEnded();
  await assert.rejects(f.tool('dial',{ref:'not-a-ref',kind:'voice'}));
  f.incoming('second', group);
  await until(() => f.received.length === 2);
  await f.tool('dial',{ref:f.ref(1),kind:'video',invitees:['member']});
  assert.deepEqual(dials[2],[group,'video',['member']]);
  assert.equal(f.sent.length,0);
});

test('自主拨号仅使用已接入目标，聊天名称重名时要求选编号', async t => {
  const f = await fixture(t);
  await f.grant(['alice','other',group]);
  const peers=JSON.parse(String(await f.tool('chats',{}))).items;
  await assert.rejects(f.tool('dial',{chat:'青禾',kind:'voice'}), /唯一/);
  const mock=t.mock.method(Calls.prototype,'dial',async (id:string,kind:string,who:unknown,check:()=>void)=>{check();return id;});
  await f.tool('dial',{chat:peers[0].chat,kind:'voice'});
  assert.equal(mock.mock.calls[0].arguments[0],'alice');
  mock.mock.restore();
  await assert.rejects(f.tool('dial',{chat:'读书会',kind:'voice',invitees:[]}));
  await assert.rejects(f.tool('dial',{chat:'未知',kind:'video'}));
});

test('查询群聊成员不依赖发言人角色，邀请仍使用本群的真实成员编号', async t => {
  const f = await fixture(t);
  const { binding } = await f.grant(['alice', 'other', group]);
  const calls = (method: string, ...args: unknown[]) =>
    f.world.webUi().invoke!('calls', method, args) as Promise<any>;
  f.incoming('ordinary', 'other');
  await until(() => f.received.length === 1);
  assert.equal(JSON.parse(String(await f.tool('group_members',{ref:f.ref(),chat:'读书会'}))).members.length,2);
  assert.equal(JSON.parse(String(await f.tool('group_members',{chat:'读书会'}))).members.length,2);
  f.world.onTurnEnded();
  f.incoming('admin', 'alice');
  await until(() => f.received.length === 2);
  const args = { ref:f.ref(1), chat:'读书会' };
  const found = JSON.parse(String(await f.tool('group_members', {...args, search:'小墨'})));
  assert.equal(found.members.length, 1);
  const ids = [found.members[0].id];
  const dial = t.mock.method(Calls.prototype, 'dial', async (id:string, kind:string, members:unknown, check:()=>void) => {
    check();
    assert.equal(id, group);
    assert.deepEqual(members, ['member']);
    return 'admin-call';
  });
  await f.tool('dial', {...args, invitees:ids, kind:'voice'});
  assert.equal(dial.mock.callCount(), 1);
  assert.equal(f.sent.length, 0);
});
