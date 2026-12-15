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
  await f.tool('reply', args);
  await f.tool('reply', args);
  await assert.rejects(f.tool('reply', {...args,mentions:['member']}), /已经提交过/);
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
    await assert.rejects(f.tool('reply',{ref:f.ref(), text:'你好', mentions}));
  }
  await assert.rejects(f.tool('reply',{ref:f.ref(1), text:'你好', mentions:['member']}));
  assert.equal(f.sent.length,0);
  await f.reply(f.ref(),'请发到 hello@example.org');
  assert.equal(f.sent.length,1);
  assert.equal(f.sent[0].body.mentions,undefined);
});

test('模型按本轮消息在原聊天拨号，跨聊天需要管理员，历史不能触发重拨', async t => {
  const f = await fixture(t);
  await f.grant(['alice', group]);
  const dials: unknown[] = [];
  t.mock.method(Calls.prototype, 'dial', async (id:string, kind:string, members:unknown, check:()=>void) => {
    check(); dials.push([id,kind,members]); return 'current-call';
  });
  f.incoming('first','alice');
  await until(() => f.received.length === 1);
  await assert.rejects(f.tool('dial',{kind:'voice',chat:'读书会',invitees:['member']}));
  await assert.rejects(f.tool('dial',{kind:'voice',ref:f.ref(),chat:'读书会',invitees:['member']}));
  const reply = await f.tool('dial',{ref:f.ref(),kind:'voice'});
  assert.match(String(reply),/等待接听/);
  assert.deepEqual(dials,[['alice','voice',undefined]]);
  await assert.rejects(f.tool('dial',{ref:f.ref(),kind:'voice'}));
  f.world.onTurnEnded();
  await assert.rejects(f.tool('dial',{ref:f.ref(),kind:'voice'}));
  f.incoming('second', group);
  await until(() => f.received.length === 2);
  await f.tool('dial',{ref:f.ref(1),kind:'video',invitees:['member']});
  assert.deepEqual(dials[1],[group,'video',['member']]);
  assert.equal(f.sent.length,0);
});

test('自主拨号仅使用已接入目标，聊天名称重名时要求选编号', async t => {
  const f = await fixture(t);
  await f.grant(['alice','other',group]);
  const peers = JSON.parse(String(await f.tool('call_settings',{})));
  await assert.rejects(f.tool('dial',{chat:'青禾',kind:'voice'}), /唯一/);
  await assert.rejects(f.tool('dial',{chat:peers[0].聊天编号,kind:'voice'}), /已关闭/);
  await assert.rejects(f.tool('dial',{chat:'读书会',kind:'voice',invitees:[]}));
  await assert.rejects(f.tool('dial',{chat:'读书会',kind:'voice',invitees:['member']}), /已关闭/);
  await assert.rejects(f.tool('dial',{chat:'未知',kind:'video'}));
});

test('管理员可以从私聊指定另一个群，核对群成员并发起通话；普通好友不能跨聊天委托', async t => {
  const f = await fixture(t);
  const { binding } = await f.grant(['alice', 'other', group]);
  const calls = (method: string, ...args: unknown[]) =>
    f.world.webUi().invoke!('calls', method, args) as Promise<any>;
  await calls('policy', binding, (await calls('state')).revision, 'alice', 'admin', true);
  await calls('policy', binding, (await calls('state')).revision, group, 'voice', true);
  f.incoming('ordinary', 'other');
  await until(() => f.received.length === 1);
  await assert.rejects(f.tool('group_members', { ref:f.ref(), chat:'读书会' }));
  await assert.rejects(f.tool('group_members', { chat:'读书会' }));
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
