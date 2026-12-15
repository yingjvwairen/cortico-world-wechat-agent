import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture, until } from './fixture.ts';

test('退出只作用于已确认的在线账号，核对最终回执，重启仍停在扫码选择页', async t => {
  const f = await fixture(t);
  const { binding } = await f.grant(['alice']);
  f.incoming('old');
  await until(() => !!f.received.length);
  await assert.rejects(f.invoke('logout', 'stale'), /账号已变化/);
  assert.equal(f.auth.logout.length, 0);
  const starting = await f.invoke('logout', binding);
  assert.equal(starting.phase, 'signout');
  assert.equal(starting.binding, undefined);
  await assert.rejects(f.invoke('logout', binding));
  await f.phase('signin');
  const signedOut = await f.invoke('state');
  assert.equal(signedOut.problem, '');
  assert.equal(signedOut.grants, undefined);
  assert.deepEqual(signedOut.profiles, [{ id:'test', name:'owner' }]);
  assert.deepEqual(f.auth.logout, ['test']);
  assert.equal(f.auth.checks, 1);
  assert.equal(f.streams.size, 0);
  await assert.rejects(f.reply(f.ref()), /登录/);
  await f.world.stop();
  await f.world.start(f.host);
  await f.phase('signin');
  assert.deepEqual(f.auth.login, []);
  assert.equal(f.sent.length, 0);
});

test('另号使用独立记录，取消未扫码的任务后复用空档，切回旧账号恢复原有选择', async t => {
  const f = await fixture(t);
  const { binding } = await f.grant(['alice']);
  f.incoming('one');
  await until(() => !!f.received.length);
  await f.invoke('logout', binding);
  await f.phase('signin');
  await f.invoke('login', '');
  await f.phase('waiting');
  assert.equal(f.accounts.length, 2);
  assert.deepEqual(f.auth.login, ['slot-1']);
  await f.invoke('cancelLogin', 'stale');
  assert.equal(f.auth.cancel, 0);
  await f.invoke('cancelLogin', (await f.invoke('state')).loginId);
  await f.phase('signin');
  assert.equal(f.auth.cancel, 1);
  assert.equal((await f.invoke('state')).qr, undefined);
  await f.invoke('login', '');
  await f.phase('waiting');
  assert.deepEqual(f.auth.login, ['slot-1', 'slot-1']);
  Object.assign(f.accounts[1], { authenticated:true, connection:'online', ownUsername:'second' });
  await f.phase('online');
  const other = await f.invoke('state');
  assert.deepEqual(other.grants, []);
  assert.equal(other.send, false);
  assert.notEqual(other.binding, binding);
  await assert.rejects(f.reply(f.ref()));
  await assert.rejects(f.invoke('save', binding, ['alice'], true));
  await assert.rejects(f.invoke('logout', binding));
  await f.invoke('logout', other.binding);
  await f.phase('signin');
  assert.equal((await f.invoke('state')).profiles.length, 2);
  await f.invoke('login', 'test');
  await f.phase('waiting');
  assert.equal((await f.invoke('state')).loginTarget, 'owner');
  Object.assign(f.account, { authenticated:true, connection:'online' });
  await f.phase('online');
  const restored = await f.invoke('state');
  assert.equal(restored.binding, binding);
  assert.equal(restored.send, true);
  assert.equal(restored.grants[0].id, 'alice');
  assert.deepEqual(f.auth.logout, ['test', 'slot-1']);
  assert.equal(f.sent.length, 0);
});

test('退出期间身份变化时不向新账号提交请求', async t => {
  const f = await fixture(t);
  const { binding } = await f.grant(['alice']);
  f.account.ownUsername = 'changed';
  await f.invoke('logout', binding);
  await f.phase('online');
  assert.deepEqual(f.auth.logout, []);
  assert.notEqual((await f.invoke('state')).binding, binding);
  assert.equal((await f.invoke('state')).send, false);
});

for (const outcome of ['unknown', 'lost', 'reject']) {
  test('退出结果 ' + outcome + ' 按实际连接状态提示，绝不重发', async t => {
    const f = await fixture(t);
    const { binding } = await f.grant(['alice']);
    f.auth.result = outcome;
    await f.invoke('logout', binding);
    await f.phase(outcome === 'reject' ? 'online' : 'signin');
    const state = await f.invoke('state');
    assert.match(state.problem, outcome === 'reject' ? /未确认退出/ : /本机已退出，微信端未确认/);
    assert.equal(state.send, outcome === 'reject' ? true : undefined);
    assert.deepEqual(f.auth.logout, ['test']);
    assert.equal(f.native.loginRequests, 0);
  });
}
