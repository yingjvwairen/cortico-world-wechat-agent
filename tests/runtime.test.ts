import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import test from 'node:test';
import { BINARY, ManagedRuntime, RELEASE } from '../src/runtime.ts';
import type { Account, HubStatus } from '../src/native.ts';

const local = fileURLToPath(new URL('../runtime/' + BINARY, import.meta.url));
test('真实 wx 在独立目录启动，重启复用服务身份，关闭后端口释放', {
  skip: !existsSync(local) && '需要已校验的 Windows 运行文件',
  timeout: 30000,
}, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wechat-runtime-'));
  const runtime = new ManagedRuntime(dir);
  const signal = AbortSignal.timeout(22000);
  try {
    const { api, serverId } = await runtime.open(signal);
    const status = await api.json<HubStatus>('/status', signal);
    assert.equal(status.version.version, RELEASE);
    assert.deepEqual((await api.json<{ items: Account[] }>('/accounts', signal)).items, []);
    await runtime.close();
    await assert.rejects(api.json('/status', signal));
    const second = await runtime.open(signal);
    assert.equal(second.serverId, serverId);
    const current = await second.api.json<HubStatus>('/status', signal);
    assert.notEqual(current.ownershipGeneration, status.ownershipGeneration);
  } finally {
    await runtime.close();
    if (dirname(resolve(dir)) === resolve(tmpdir())) rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});
