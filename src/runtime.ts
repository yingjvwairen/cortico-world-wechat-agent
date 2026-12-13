import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { delimiter, dirname, join } from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { NativeClient, type HubStatus } from './native.ts';
import { MediaTools } from './media-tools.ts';

export const RELEASE = '4.7.1';
export const BINARY = 'wx-v' + RELEASE + '-win32-x64.exe';
const SHA256 = 'e5bd410d6e58b46e7b0b2d610f8d17bc1f3bbd33a23f36d0797a3b7cad377151';
const ASSET_URL = 'https://github.com/thisnick/agent-wechat/releases/download/v' + RELEASE + '/' + BINARY;

async function verify(file: string, signal: AbortSignal) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file, { signal })) hash.update(chunk);
  if (hash.digest('hex') !== SHA256) throw new Error('微信服务校验失败，请重新准备运行文件。');
}

async function download(file: string, signal: AbortSignal) {
  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    const res = await fetch(ASSET_URL, { signal: AbortSignal.any([signal, AbortSignal.timeout(240000)]) });
    if (!res.ok || !res.body) throw new Error('无法下载微信服务，请检查 GitHub 连接。');
    await pipeline(res.body as unknown as AsyncIterable<Uint8Array>, createWriteStream(temporary, { flags: 'wx' }), { signal });
    await verify(temporary, signal);
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

export interface Runtime {
  media?: MediaTools;
  ready(): boolean;
  open(signal: AbortSignal): Promise<{ api: NativeClient; serverId: string }>;
  close(): Promise<void>;
}

export class ManagedRuntime implements Runtime {
  readonly media: MediaTools;
  private child?: ChildProcess;
  private closed?: Promise<void>;
  private client?: NativeClient;
  private identity?: HubStatus;
  private readonly cached: string;
  private readonly local = fileURLToPath(new URL('../runtime/' + BINARY, import.meta.url));

  constructor(private readonly directory: string) {
    this.media = new MediaTools(directory);
    this.cached = join(directory, BINARY);
  }

  ready() {
    return existsSync(this.cached) || existsSync(this.local);
  }

  async open(signal: AbortSignal) {
    if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('当前版本支持 Windows x64。');
    if (this.child) throw new Error('微信服务正在运行');
    await mkdir(this.directory, { recursive: true });
    const file = existsSync(this.local) ? this.local : this.cached;
    if (!existsSync(file)) await download(file, signal);
    await verify(file, signal);
    signal.throwIfAborted();
    // wx creates this directory with its own private Windows ACL.
    const data = join(this.directory, 'profile');
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^AGENT_WECHAT_/i.test(name)));
    const pathKey = Object.keys(env).find(key => key.toLowerCase() === 'path') ?? 'Path';
    const media = this.media.state === 'error' ? undefined : this.media.directory;
    env[pathKey] = [media, dirname(file), dirname(this.local), env[pathKey]].filter(Boolean).join(delimiter);
    const child = spawn(file, ['serve', '--exit-with-parent', '--listen', '127.0.0.1:0', '--data-dir', data], {
      windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'], env,
    });
    this.child = child;
    this.closed = new Promise(resolve => child.once('close', () => resolve()));
    try {
      const port = await new Promise<number>((resolve, reject) => {
        const startup = AbortSignal.any([signal, AbortSignal.timeout(20000)]);
        let banner = '';
        const fail = () => reject(new Error('微信服务未能启动，请检查运行目录和其他实例。'));
        const data = (chunk: Buffer) => {
          banner = (banner + chunk.toString()).slice(-2048);
          const match = /Daemon ready on 127\.0\.0\.1:(\d+) \(server ID /.exec(banner);
          if (match) {
            child.stderr.off('data', data);
            startup.removeEventListener('abort', fail);
            resolve(Number(match[1]));
          }
        };
        child.on('error', fail);
        child.once('exit', fail);
        child.stderr.on('data', data);
        startup.addEventListener('abort', fail, { once: true });
        if (startup.aborted) fail();
      });
      const token = (await readFile(join(data, 'api-token'), 'utf8')).trim();
      const api = new NativeClient(port, token);
      const status = await api.json<HubStatus>('/status', signal);
      if (!token || status.pid !== child.pid || !status.serverId || !status.ownershipGeneration ||
          status.version.product !== 'agent-wechat' || status.version.version !== RELEASE) {
        throw new Error('微信服务身份校验失败');
      }
      this.client = api;
      this.identity = status;
      return { api, serverId: status.serverId };
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  async close() {
    const child = this.child;
    if (!child) return;
    if (this.client && this.identity && child.exitCode === null && child.signalCode === null) {
      const { pid, serverId, ownershipGeneration } = this.identity;
      await this.client.json('/daemon/shutdown', AbortSignal.timeout(3000),
        { pid, serverId, ownershipGeneration }).catch(() => {});
      await Promise.race([this.closed, delay(3000, undefined, { ref: false })]);
    }
    if (child.exitCode === null && child.signalCode === null && child.pid) child.kill();
    await this.closed;
    this.child = undefined;
    this.identity = undefined;
    this.client = undefined;
  }
}
