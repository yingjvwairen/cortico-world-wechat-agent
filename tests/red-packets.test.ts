import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture, until } from './fixture.ts';
import type { Message } from '../src/native.ts';

const packet = {
  type: 49, appMessageType: 2001, body: 'untrusted-hidden-xml',
  summary: { kind: 'red_packet', scene: 'ordinary', status: 'unopened', greeting: '新春快乐' },
};

test('普通红包由模型决定是否领取，查状态不拆包，无需支付或电脑权限，不占聊天回复', async t => {
  const f = await fixture(t);
  await f.grant(['alice', 'room@chatroom']);
  f.incoming('a', 'alice', packet);
  f.incoming('b', 'room@chatroom', { ...packet, summary: { ...packet.summary, recipientId: 'owner', status: 'unknown' } });
  await until(() => f.received.length === 2);
  assert.equal(f.packets.requests.length, 0);
  for (const event of f.received) {
    assert.match(event.text, /新春快乐/);
    assert.doesNotMatch(event.text, /hidden-xml/);
    assert.equal(JSON.parse(event.text).红包.可尝试领取, true);
  }
  const ref = f.ref();
  const check = String(await f.tool('red_packet', { ref, action: 'inspect' }));
  assert.equal(JSON.parse(check).可领取, true);
  assert.doesNotMatch(check, /hidden-name/);
  const open = () => f.tool('red_packet', { ref, action: 'open' });
  const results = await Promise.allSettled([open(), open()]);
  const ok = results.filter(r => r.status === 'fulfilled');
  assert.equal(ok.length, 1);
  assert.deepEqual(JSON.parse(String(ok[0].value)), { 结果: '已领取', 本人领取金额分: 123 });
  await assert.rejects(open());
  assert.deepEqual(f.packets.requests, [{ method: 'GET', id: 'a' }, { method: 'POST', id: 'a' }]);
  await f.reply(ref, '谢谢');
  assert.equal(f.sent.length, 1);
  await f.tool('red_packet', { ref: f.ref(1), action: 'open' });
  assert.equal(f.packets.requests[2].id, 'b');
});

test('同子类型群收款、转账、冒充、转发、专属他人、企业红包和已过期消息不领取', async t => {
  const f = await fixture(t);
  const group = 'room@chatroom';
  await f.grant([group]);
  const rows: Partial<Message>[] = [
    { summary: { kind: 'split_bill' } }, { summary: { kind: 'transfer' } },
    { type: 1, body: '微信红包', summary: undefined }, { quote: { embeddedText: '微信红包' } },
    { summary: { ...packet.summary, recipientId: 'someone' } },
    { summary: { ...packet.summary, scene: 'enterprise' } }, { summary: { ...packet.summary, status: 'expired' } },
  ];
  for (const [i, row] of rows.entries()) f.incoming(String(i), group, { ...packet, ...row });
  await until(() => f.received.length === rows.length);
  for (const i of rows.keys()) await assert.rejects(f.tool('red_packet', { ref: f.ref(i), action: 'open' }));
  assert.equal(f.packets.requests.length, 0);
});

test('原编号回读核对，拒绝已撤回、跨聊天、未获回复授权和伪造参数', async t => {
  const f = await fixture(t);
  await f.grant(['alice']);
  f.incoming('one', 'alice', packet);
  await until(() => f.received.length === 1);
  const open = (extra = {}) => f.tool('red_packet', { ref: f.ref(), action: 'open', ...extra });
  await assert.rejects(open({ messageId: 'x' }));
  await assert.rejects(open({ action: 'transfer' }));
  const m = f.messages.get('one')!;
  m.threadId = 'other';
  await assert.rejects(open());
  m.threadId = 'alice';
  m.recall = {};
  await assert.rejects(open());
  delete m.recall;
  await f.grant(['alice'], false);
  await assert.rejects(open());
  await f.grant(['alice']);
  await assert.rejects(open());
  await f.grant([]);
  await assert.rejects(open());
  assert.equal(f.packets.requests.length, 0);
});

test('领取响应丢失、结果未知、回执串线、微信拒绝时不误报、不重试', async t => {
  const f = await fixture(t);
  await f.grant(['alice']);
  for (const [i, outcome] of ['lost', 'unknown', 'mismatch', 'refused', 'settled'].entries()) {
    f.incoming('try' + i, 'alice', packet);
    await until(() => f.received.length === i + 1);
    f.packets.outcome = outcome;
    f.packets.lose = outcome === 'lost';
    f.packets.mismatch = outcome === 'mismatch';
    const open = () => f.tool('red_packet', { ref: f.ref(i), action: 'open' });
    const result = JSON.parse(String(await open()));
    assert.match(result.结果, outcome === 'settled' ? /结算/ : outcome === 'refused' ? /拒绝/ : /未知/);
    await assert.rejects(open());
    assert.equal(f.packets.requests.length, i + 1);
  }
});
