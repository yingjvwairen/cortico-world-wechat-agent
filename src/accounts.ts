import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { segment, type Account, type Logout, type NativeClient } from './native.ts';

// A native account keeps its WeChat identity and history after logout.
// Only a profile with no identity can be used for a new WeChat account.
export function connectedProfile(profiles: Account[]): Account | undefined {
  const active = profiles.filter(p => p.authenticated || p.connection === 'reconnecting' || p.connection === 'online');
  if (active.length > 1) throw new Error('有多个微信账号正在连接。请先在手机上退出多余的登录设备，再重新连接。');
  return active[0];
}

export async function chooseProfile(api: NativeClient, profiles: Account[], selected: string | undefined, signal: AbortSignal) {
  if (selected) {
    const found = profiles.find(p => p.id === selected && p.ownUsername);
    if (!found) throw new Error('已保存的账号发生变化，请重新选择。');
    return found;
  }
  // Older panels had no account selector. Never guess between two known identities.
  if (selected === undefined && profiles.length === 1) return profiles[0];
  if (selected === undefined && profiles.length > 1) throw new Error('请选择要登录的微信账号。');
  const empty = profiles.find(p => !p.ownUsername);
  if (empty) return empty;
  const created = await api.json<{ id: string }>('/accounts', signal, profiles.length ? {} : { alias: 'Coopanion' });
  if (!created.id) throw new Error('没有取得新账号的本机记录。');
  return { id: created.id, ownUsername: null, authenticated: false, connection: 'disconnected' };
}

// A 202 response acknowledges a task. Even a failed remote request may already have
// suppressed local auto-login. Poll the exact operation, then re-read /accounts separately.
export async function signOut(api: NativeClient, profile: Account, signal: AbortSignal) {
  const id = profile.id;
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(30000)]);
  let op = await api.signOut(id, randomUUID(), deadline);
  const operationId = op.id;
  for (;;) {
    if (!operationId || op.id !== operationId || op.accountId !== id || op.kind !== 'logout') {
      throw new Error('退出回执与当前账号不匹配。');
    }
    if (!['queued', 'running', 'submitting', 'starting'].includes(op.state)) break;
    await delay(450, undefined, { signal: deadline });
    op = await api.json<Logout>('/accounts/' + segment(id) + '/account-operations/' + segment(operationId), deadline);
  }
  return op.state === 'succeeded' && op.result?.localCommitted === true && op.result.remoteOutcome === 'confirmed';
}
