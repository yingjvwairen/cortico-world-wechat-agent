import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { fixture, until } from './fixture.ts';

async function setup(t: TestContext, count = 0, prompt = '继续上次的话题') {
  const f = await fixture(t);
  const group = 'room@chatroom';
  await f.grant(['alice', group]);
  function saved(id: string, body: string, threadId = 'alice') {
    f.messages.set(id, { id, body, threadId, accountId: 'test', serverId: 'srv-' + id,
      type: 1, createdAt: '2026-01-01T00:00:00Z', senderId: 'alice', direction: 'incoming' });
  }
  for (let i = 1; i <= count; i++) saved('msg' + i, '记录' + i);
  f.incoming('now', 'alice', { body: prompt });
  await until(() => f.received.length === 1);
  async function query(args: object = {}) {
    const raw = String(await f.tool('history', { ref: f.ref(), ...args }));
    assert.ok(raw.length <= 8000);
    return JSON.parse(raw) as { messages: { 内容: string; 接续上页?: boolean; 下页继续?: boolean }[]; nextCursor: string | null };
  }
  return { ...f, saved, query, group };
}

test('向前翻阅超过一百条消息，新到消息不挤走旧记录，也不会唤醒或补发', async t => {
  const f = await setup(t, 135);
  const first = await f.query();
  assert.equal(first.messages.length, 24);
  assert.ok(first.nextCursor);
  const output = first.messages.map(m => m.内容);
  f.saved('later', '翻页时才进入的消息');
  let cursor = first.nextCursor;
  for (let page = 0; page < 10; page++) {
    const next = await f.query({ cursor });
    output.push(...next.messages.map(m => m.内容));
    if (!next.nextCursor) break;
    cursor = next.nextCursor;
  }
  assert.deepEqual(output, ['继续上次的话题', ...Array.from({ length: 135 }, (_, i) => '记录' + (135 - i))]);
  assert.equal((await f.query()).messages[0].内容, '翻页时才进入的消息');
  assert.equal(f.received.length, 1);
  assert.equal(f.sent.length, 0);
});

test('超长消息跨多页逐字还原，包含表情、引号、换行及首尾空白，接着能看到之前的消息', async t => {
  const text = '  ' + '🐟中文"\\\r\n'.repeat(2850) + '  ';
  const f = await setup(t, 3, text);
  assert.equal(JSON.parse(f.received[0].text).正文未完, true);
  let page = await f.query({ limit: 2 });
  assert.ok(page.messages[0].下页继续);
  const parts: string[] = [];
  for (let i = 0; i < 12; i++) {
    for (const row of page.messages) {
      assert(!/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/.test(row.内容));
      if (row.接续上页) parts[parts.length - 1] += row.内容;
      else parts.push(row.内容);
    }
    if (!page.nextCursor) break;
    page = await f.query({ cursor: page.nextCursor });
  }
  assert.deepEqual(parts, [text, '记录3', '记录2', '记录1']);
});

test('关键词在整个聊天中查找，翻页沿用筛选条件，拒绝跨聊天、伪造及过期游标', async t => {
  const f = await setup(t);
  const search = '项目&版本 +?';
  f.saved('old', search + '甲');
  for (let i = 0; i < 55; i++) f.saved('row' + i, '无关' + i);
  f.saved('new', search + '乙');
  f.saved('third', search + '群内', f.group);
  f.incoming('group', f.group);
  await until(() => f.received.length === 2);
  const page = await f.query({ search, limit: 1 });
  assert.deepEqual(page.messages.map(m => m.内容), [search + '乙']);
  const cursor = page.nextCursor;
  assert.ok(cursor);
  await assert.rejects(f.query({ ref: f.ref(1), cursor }), /过期|不属于/);
  await assert.rejects(f.query({ cursor, search: '其他' }), /原查询/);
  await assert.rejects(f.query({ cursor: 'fake' }), /过期/);
  const last = await f.query({ cursor });
  assert.equal(last.nextCursor, null);
  assert.equal(last.messages[0].内容, search + '甲');
  f.pages.clear();
  await assert.rejects(f.query({ cursor }), /过期/);
  await assert.rejects(f.query({ threadId: f.group }), /原消息/);
  for (const limit of [0, -5, 1.5, '24', 101]) await assert.rejects(f.query({ limit }), /条数/);
  await assert.rejects(f.query({ search: '鱼'.repeat(86) }), /缩短/);
});

test('跨页内容会重新核对撤回、聊天和原文，移除再接入后旧编号也不可用', async t => {
  const f = await setup(t);
  f.saved('removed', '不应出现');
  f.saved('different', '不要发到另一个聊天');
  f.saved('long', '字'.repeat(17000));
  const first = await f.query();
  const cursor = first.nextCursor;
  assert.ok(cursor);
  f.messages.get('long')!.body = '另一段内容'.repeat(3000);
  await assert.rejects(f.query({ cursor }), /变化/);
  f.messages.get('long')!.recall = {};
  f.messages.get('different')!.threadId = f.group;
  f.messages.delete('removed');
  const remaining = await f.query({ cursor });
  assert.deepEqual(remaining.messages.map(m => m.内容), ['继续上次的话题']);
  assert.equal(remaining.nextCursor, null);
  await f.grant([f.group]);
  await f.grant([f.group, 'alice']);
  await assert.rejects(f.query({ cursor }), /移除|撤回/);
});

test('一页全是撤回和其他账号也能翻到更早的有效内容，回复编号不能用历史游标代替', async t => {
  const f = await setup(t);
  f.saved('foreign', '不应泄漏');
  f.messages.get('foreign')!.accountId = 'other';
  f.saved('hidden', '已撤回');
  f.messages.get('hidden')!.recall = {};
  const first = await f.query({ limit: 2 });
  assert.equal(first.messages.length, 0);
  assert.ok(first.nextCursor);
  const last = await f.query({ cursor: first.nextCursor });
  assert.equal(last.messages[0].内容, '继续上次的话题');
  await assert.rejects(f.reply(first.nextCursor));
  assert.equal(f.sent.length, 0);
});

test('查询时原消息被撤回，后续页面不能再使用，重启后旧翻页位置也会失效', async t => {
  const f = await setup(t, 28);
  const { nextCursor } = await f.query();
  assert.ok(nextCursor);
  await f.world.stop();
  await f.world.start(f.host);
  await f.phase('online');
  await assert.rejects(f.query({ cursor: nextCursor }), /过期/);
  const fresh = await f.query();
  assert.ok(fresh.nextCursor);
  f.push({ threadId: 'alice', messageId: 'now', origin: 'live' }, 'message.recalled');
  await until(() => f.received.some(event => event.type === 'wechatagent.recall'));
  await assert.rejects(f.query({ cursor: fresh.nextCursor }), /撤回/);
  assert.equal(f.sent.length, 0);
});
