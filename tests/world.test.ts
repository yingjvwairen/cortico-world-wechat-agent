import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture, until } from './fixture.ts';

test('通话自主参与仅授予指定的已接入对象，重启后保留，新加或移除后重加不会继承', async t => {
  const f = await fixture(t);
  const { binding } = await f.grant(['alice', 'room@chatroom']);
  const calls = (method: string, ...args: unknown[]) =>
    f.world.webUi().invoke!('calls', method, args) as Promise<{ revision: string; peers: Array<{id: string; voice: boolean; video: boolean}> }>;
  const { revision } = await calls('state');
  await assert.rejects(calls('policy', 'wrong', revision, 'alice', 'video', true));
  await assert.rejects(calls('policy', binding, revision, 'other', 'voice', true));
  const next = await calls('policy', binding, revision, 'alice', 'voice', true);
  await assert.rejects(calls('policy', binding, revision, 'alice', 'video', true));
  await calls('policy', binding, next.revision, 'room@chatroom', 'video', true);
  await f.world.stop();
  await f.world.start(f.host);
  await f.phase('online');
  assert.deepEqual((await calls('state')).peers.map(p => [p.voice, p.video]), [[true, false], [false, true]]);
  await f.grant(['alice', 'other']);
  await f.grant(['alice', 'room@chatroom', 'other']);
  const current = (await calls('state')).peers;
  assert.deepEqual(current.filter(p => p.voice || p.video).map(p => p.id), ['alice']);
});

test('模型只能提出申请，私聊管理员、一次性确认和群权限均按真实身份核验', async t => {
  const f = await fixture(t);
  const { binding } = await f.grant(['alice', 'room@chatroom', 'other']);
  const calls = (method: string, ...args: unknown[]) =>
    f.world.webUi().invoke!('calls', method, args) as Promise<Record<string, any>>;
  const revision = (await calls('state')).revision;
  await assert.rejects(calls('policy', binding, revision, 'room@chatroom', 'admin', true));
  await calls('policy', binding, revision, 'alice', 'admin', true);
  await assert.rejects(f.tool('call_settings', { chat: '读书会', admin: true }));
  await assert.rejects(f.tool('call_settings', { chat: '青禾', video: true }));
  const result = await f.tool('call_settings', { chat: '读书会', video: true });
  assert.match(String(result), /等待管理员/);
  assert.equal(f.sent[0].body.threadId, 'alice');
  const code = /同意 (\d{8})/.exec(String(f.sent[0].body.text))![1];
  assert.ok(!String(result).includes(code));
  const approve = { body: '同意 ' + code };
  f.incoming('group', 'room@chatroom', { ...approve, senderId: 'member' });
  f.incoming('same-name', 'other', approve);
  f.incoming('quoted', 'alice', { ...approve, quote: { embeddedText: '同意' } });
  f.incoming('forged', 'alice', { ...approve, senderId: 'other' });
  await until(() => f.received.length === 4);
  assert.equal((await calls('state')).peers[1].video, false);
  f.incoming('stale', 'alice', { ...approve, createdAt: '2000-01-01T00:00:00Z' });
  await until(() => f.received.length === 5);
  assert.equal((await calls('state')).peers[1].video, false);
  f.incoming('genuine', 'alice', approve);
  await until(() => f.sent.length === 2);
  const updated = await calls('state');
  assert.equal(updated.peers[1].voice, false);
  assert.equal(updated.peers[1].video, true);
  assert.equal(updated.pendingChanges.length, 0);
  f.incoming('replay', 'alice', approve);
  await until(() => f.sent.length === 3);
  assert.match(String(f.sent[2].body.text), /已处理/);
  assert.equal(f.received.length, 5);
});

test('撤销微信管理员同步取消进行中的申请，仍可由本机独立处理', async t => {
  const f = await fixture(t);
  const { binding } = await f.grant(['alice','room@chatroom']);
  const calls = (method: string, ...args: unknown[]) =>
    f.world.webUi().invoke!('calls', method, args) as Promise<Record<string, any>>;
  await calls('policy', binding, (await calls('state')).revision, 'alice', 'admin', true);
  await f.tool('call_settings', { chat: '读书会', voice: true });
  const before = await calls('state');
  const reset = await calls('policy', binding, before.revision, 'alice', 'admin', false);
  assert.equal(reset.pendingChanges.length, 0);
  await assert.rejects(calls('decision', binding, before.pendingChanges[0].id, true));
  await f.tool('call_settings', { chat: '青禾', voice: true });
  const id = (await calls('state')).pendingChanges[0].id;
  assert.equal((await calls('decision', binding, id, false)).peers[0].voice, false);
  await f.tool('call_settings', { chat: '青禾', voice: true });
  const next = (await calls('state')).pendingChanges[0].id;
  assert.equal((await calls('decision', binding, next, true)).peers[0].voice, true);
});

test('新账号从通讯录选择好友和群，按来源翻页，首条消息可直接回复', async t => {
  const f = await fixture(t);
  f.native.fresh = true;
  const first = await f.invoke('list');
  assert.deepEqual(first.items.map((row: {id: string}) => row.id), ['alice', 'room@chatroom']);
  const rest = await f.invoke('list', '', first.next);
  assert.deepEqual(rest.items, [{ id: 'other', name: '青禾', kind: 'direct' }]);
  assert.equal(rest.next, '');
  await f.invoke('save', first.binding, ['alice'], true);
  f.incoming('hello');
  await until(() => f.received.length === 1);
  await f.reply(f.ref());
  assert.equal(f.sent[0].body.threadId, 'alice');
  f.native.fresh = false;
  const recent = await f.invoke('list');
  assert.equal(recent.items.filter((row: {id: string}) => row.id === 'room@chatroom').length, 1);
});

test('扫码由用户发起，重复点击仅创建一次登录操作，手机确认后进入未授权状态', async t => {
  const f = await fixture(t, false);
  assert.equal(f.native.loginRequests, 0);
  await Promise.all([f.invoke('login'), f.invoke('login')]);
  await f.phase('waiting');
  assert.equal(f.native.loginRequests, 1);
  assert.ok((await f.invoke('state')).qr);
  await f.phase('confirm');
  f.account.authenticated = true;
  f.account.connection = 'online';
  await f.phase('online');
  const state = await f.invoke('state');
  assert.equal(state.send, false);
  assert.deepEqual(state.grants, []);
  assert.equal(state.qr, undefined);
});

test('扫码已成功但账号尚在同步时，界面不会要求重复扫码', async t => {
  const f = await fixture(t, false);
  f.native.loginPhase = 'succeeded';
  await f.invoke('login');
  await f.phase('waiting');
  await f.phase('syncing');
  assert.equal((await f.invoke('state')).qr, undefined);
  assert.equal(f.native.loginRequests, 1);
});

test('好友、群聊共享同一条事件流，按原消息路由，历史查询只返回该聊天', async t => {
  const f = await fixture(t);
  f.incoming('old');
  await f.grant(['alice', 'room@chatroom']);
  f.incoming('denied', 'other');
  f.incoming('one');
  f.incoming('two', 'room@chatroom', { mentions: { state: 'known', self: true } });
  await until(() => f.received.length === 2);
  assert.equal(f.after[0], '1');
  assert.ok(f.received.every(event => event.origin === 'external'));
  assert.match(f.received[1].text, /墨鱼/);
  assert.match(f.received[1].text, /提及你/);
  const history = String(await f.tool('history', { ref: f.ref(1) }));
  assert.match(history, /消息 two/);
  assert.doesNotMatch(history, /消息 one/);
  await f.reply(f.ref(1), '群聊回复', true);
  await f.reply(f.ref(), '私聊回复');
  assert.deepEqual(f.sent.map(row => row.body), [
    { threadId: 'room@chatroom', text: '群聊回复', quote: { messageId: 'two', serverId: '9007199254740993' } },
    { threadId: 'alice', text: '私聊回复' },
  ]);
  await assert.rejects(f.tool('reply', { ref: f.ref(), text: '跨聊天', threadId: 'other' }));
  await assert.rejects(f.reply('unknown'));
  assert.equal(f.sent.length, 2);
});

test('同一好友跨群聊和私聊沿用发言标识，同群同名的不同账号分开', async t => {
  const f = await fixture(t);
  await f.grant(['alice', 'other', 'room@chatroom']);
  f.incoming('one', 'alice');
  f.incoming('two', 'room@chatroom', { senderId: 'alice' });
  f.incoming('three', 'room@chatroom', { senderId: 'other' });
  await until(() => f.received.length === 3);
  const [direct, same, other] = f.received;
  assert.ok(direct.senderKey);
  assert.equal(direct.senderKey, same.senderKey);
  assert.notEqual(same.senderKey, other.senderKey);
  assert.equal(JSON.parse(same.text).已接入好友, '青禾');
  assert.notEqual(JSON.parse(direct.text).会话编号, JSON.parse(same.text).会话编号);
  assert.equal(JSON.parse(same.text).会话编号, JSON.parse(other.text).会话编号);
});

test('未选择和仅接收状态不外发，旧消息、自发消息和重复事件不触发额外回复', async t => {
  const f = await fixture(t);
  await assert.rejects(f.invoke('save', 'foreign', ['alice'], true));
  await assert.rejects(f.grant(['not-listed']));
  await f.grant(['alice'], false);
  f.incoming('sent', 'alice', { direction: 'outgoing' });
  f.incoming('replay', 'alice', {}, 'catchup');
  f.incoming('one');
  f.incoming('one');
  f.incoming('two');
  await until(() => f.received.length === 2);
  assert.match(f.received[1].text, /two/);
  await assert.rejects(f.reply(f.ref()), /已关闭/);
  await f.grant(['alice'], true);
  await assert.rejects(f.reply(f.ref()), /未授权/);
  assert.equal(f.sent.length, 0);
});

test('事件流断线从已保存的游标追上，未授权聊天不进入主会话', async t => {
  const f = await fixture(t);
  await f.grant(['alice']);
  f.incoming('first');
  await until(() => f.received.length === 1);
  for (const stream of f.streams) stream.end();
  await until(() => f.streams.size === 0);
  f.incoming('second');
  await until(() => f.received.length === 2);
  assert.deepEqual(f.after, ['0', '1']);
  assert.match(f.received[1].text, /消息 second/);
});

test('队列受理后接收同一发送 ID 的状态更新，拒绝串用其他聊天的回执', async t => {
  const f = await fixture(t);
  f.native.state = 'queued';
  await f.grant(['alice']);
  f.incoming('queued');
  await until(() => f.received.length === 1);
  assert.match(String(await f.reply(f.ref())), /等待微信回执/);
  const update = { id: 'wx-test', accountId: 'test', destination: 'other', state: 'accepted' };
  f.push(update, 'send.updated');
  f.incoming('marker');
  await until(() => f.received.length === 2);
  assert.equal((await f.invoke('state')).pending, 1);
  f.push({ ...update, destination: 'alice' }, 'send.updated');
  f.incoming('marker2');
  await until(() => f.received.length === 3);
  assert.equal((await f.invoke('state')).pending, 0);
  assert.match(String(await f.reply(f.ref())), /已接受/);
  assert.equal(f.sent.length, 1);
});

test('微信通知进入回复判断，撤回后禁止回复旧消息', async t => {
  const f = await fixture(t);
  await f.grant(['alice']);
  f.incoming('notice', 'alice', { type: 10000, senderId: null, body: '有人加入群聊' });
  f.incoming('pat', 'alice', { summary: { kind: 'pat' }, body: '拍了拍你' });
  f.push({ messageId: 'pat', threadId: 'alice', origin: 'live' }, 'message.recalled');
  await until(() => f.received.length === 3);
  assert.deepEqual(f.received.map(e => e.type), ['wechatagent.notice', 'wechatagent.notice', 'wechatagent.recall']);
  await assert.rejects(f.reply(f.ref(1)), /撤回/);
  assert.equal(f.sent.length, 0);
});

test('移除聊天立即撤销旧编号，重加后从新边界开始，切换账号拒绝发送', async t => {
  const f = await fixture(t);
  await f.grant(['alice']);
  f.incoming('m1');
  await until(() => f.received.length === 1);
  await f.grant([]);
  f.incoming('m2');
  await f.grant(['alice']);
  await assert.rejects(f.reply(f.ref()));
  f.incoming('m3');
  await until(() => f.received.length === 2);
  assert.match(f.received[1].text, /m3/);
  f.account.ownUsername = 'someone-else';
  await assert.rejects(f.reply(f.ref(1)), /账号/);
  assert.equal(f.sent.length, 0);
});

test('响应丢失按幂等键查询，重启后重复调用不再提交', async t => {
  const f = await fixture(t);
  await f.grant(['alice']);
  f.incoming('question');
  await until(() => f.received.length === 1);
  f.native.loseResponse = true;
  assert.match(String(await f.reply(f.ref())), /已接受/);
  assert.equal(f.native.lookups, 1);
  await f.world.stop();
  await f.world.start(f.host);
  await f.phase('online');
  await until(() => f.after.length === 2);
  assert.deepEqual(f.after, ['0', '1']);
  assert.match(String(await f.reply(f.ref())), /已接受/);
  await assert.rejects(f.reply(f.ref(), '另一条'), /已经提交过回复/);
  assert.equal(f.sent.length, 1);
});

test('同一编号并发调用只提交一次，错误聊天的回执不得确认', async t => {
  const f = await fixture(t);
  await f.grant(['alice']);
  f.incoming('one');
  await until(() => f.received.length === 1);
  f.native.mismatched = true;
  const results = await Promise.allSettled([f.reply(f.ref()), f.reply(f.ref())]);
  assert.ok(results.every(result => result.status === 'rejected'));
  assert.equal(f.sent.length, 1);
  assert.equal((await f.invoke('state')).pending, 1);
});

test('游标过期时停下，用户重新确认范围才接收新消息', async t => {
  const f = await fixture(t);
  f.native.expired = true;
  await f.grant(['alice']);
  await delayUntilExpired();
  async function delayUntilExpired() {
    for (let n = 0; n < 50; n++) {
      if ((await f.invoke('state')).expired) return;
      await new Promise(resolve => setTimeout(resolve, 15));
    }
    assert.fail('未报告过期');
  }
  f.incoming('old');
  f.native.expired = false;
  await f.grant(['alice']);
  f.incoming('new');
  await until(() => f.received.length === 1);
  assert.match(f.received[0].text, /消息 new/);
});
