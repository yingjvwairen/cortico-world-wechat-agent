import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fixture, until } from './fixture.ts';

test('0.2.6 升级不扩大管理员权限、不丢进度，重新指定后重启仍有效', async t => {
  const f = await fixture(t);
  const { binding } = await f.grant(['alice', 'room@chatroom']);
  f.incoming('pre-upgrade');
  await until(() => f.received.length === 1);
  await f.world.stop();
  const path = join(f.dir, 'wechatagent', binding + '.json');
  const saved = JSON.parse(readFileSync(path, 'utf8'));
  saved.callPolicy = {
    revision: 'release-026', manager: { id: 'alice', since: 1 },
    rules: [
      { id: 'alice', voice: true, video: false, approver: true },
      { id: 'room@chatroom', voice: false, video: true, approver: false },
    ],
    pending: [{ id: 'old', code: '12345678', target: 'alice', created: 1, voice: true,
      video: true, expires: Date.now() + 600000 }],
  };
  writeFileSync(path, JSON.stringify(saved));
  const restart = async () => { await f.world.start(f.host); await f.phase('online'); };
  const panel = async (method = 'state', ...args: unknown[]) =>
    f.world.webUi().invoke!('calls', method, args) as Promise<Record<string, any>>;
  await restart();
  const s = await panel();
  assert.ok(s.reviewAdmin);
  assert.equal(s.pendingChanges.length, 0);
  assert.equal(s.adminCount, 0);
  assert.deepEqual(s.peers.map((p: any) => [p.voice, p.video, p.computer, p.payment]),
    [[true, false, false, false], [false, true, false, false]]);
  const migrated = JSON.parse(readFileSync(path, 'utf8'));
  for (const key of ['binding', 'grants', 'sources', 'cursor', 'send']) {
    assert.deepEqual(migrated[key], saved[key]);
  }
  assert.equal(f.sent.length, 0);
  assert.equal(f.received.length, 1);
  await assert.rejects(panel('decision', binding, 'old', true));
  await assert.rejects(panel('policy', binding, 'release-026', 'alice', 'admin', true));
  await panel('policy', binding, s.revision, 'alice', 'admin', true);
  await f.world.stop();
  await restart();
  const next = await panel();
  assert.equal(next.adminCount, 1);
  assert.equal(next.reviewAdmin, false);
  assert.ok(next.peers[0].admin && next.peers[0].computer && next.peers[0].payment);
  assert.equal(f.sent.length, 0);
});
