import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { delimiter, isAbsolute, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const archive = 'https://github.com/GyanD/codexffmpeg/releases/download/9.1/ffmpeg-9.1-essentials_build.zip';
const digest = 'b9bbbb3acece000cbeec994f856649354e52c773807841e78908374b24d658fd';
const files = {
  'ffmpeg.exe': 'ed8f66cb877087a96f5bbb40a2944f0e764f2ad8870d5cb647360d912e62bc07',
  'ffprobe.exe': 'df0199f606faa88e9ad192732a7c3987acfb647663534c297772e17730611a08',
};
const names = Object.keys(files);
const bundled = fileURLToPath(new URL('../runtime/', import.meta.url));
const search = [bundled, ...(process.env.PATH ?? '').split(delimiter)]
  .map(p => p.replace(/^"|"$/g, '')).filter(isAbsolute);
const external = search.find(dir => names.every(name => existsSync(join(dir, name))));
export let ffmpeg = external ? join(external, 'ffmpeg.exe') : 'ffmpeg';

async function check(file: string, expected: string, signal: AbortSignal) {
  const hash = createHash('sha256');
  for await (const part of createReadStream(file, { signal })) hash.update(part);
  if (hash.digest('hex') !== expected) throw new Error('音视频组件校验失败。');
}

async function verifyPair(dir: string, signal: AbortSignal) {
  for (const [name, hash] of Object.entries(files)) await check(join(dir, name), hash, signal);
}

export class MediaTools {
  readonly directory: string;
  private work?: Promise<void>;
  state: 'ready' | 'missing' | 'working' | 'error' = external ? 'ready' : 'missing';
  constructor(private readonly root: string) {
    this.directory = external ?? join(root, 'ffmpeg-9.1');
  }

  async init(signal: AbortSignal) {
    if (external || !existsSync(this.directory)) return;
    try {
      await verifyPair(this.directory, signal);
      ffmpeg = join(this.directory, 'ffmpeg.exe');
      this.state = 'ready';
    } catch {
      this.state = 'error';
    }
  }

  // The optional download only starts after an explicit action in the local panel.
  prepare(signal: AbortSignal) {
    if (this.work || this.state === 'ready') return;
    this.state = 'working';
    this.work = this.install(signal).then(() => { this.state = 'ready'; })
      .catch(() => { this.state = 'error'; }).finally(() => { this.work = undefined; });
  }

  async settled() { await this.work; }

  private async install(signal: AbortSignal) {
    await mkdir(this.root, { recursive: true });
    const tmp = await mkdtemp(join(this.root, 'media-stage-'));
    const zip = join(tmp, 'tools.zip');
    const bin = join(tmp, 'bin');
    try {
      const task = AbortSignal.any([signal, AbortSignal.timeout(600000)]);
      const res = await fetch(archive, { signal: task });
      if (!res.ok || !res.body) throw new Error('下载音视频组件失败。');
      let size = 0;
      await pipeline(res.body as unknown as AsyncIterable<Uint8Array>, async function* (stream) {
        for await (const chunk of stream) {
          size += chunk.length;
          if (size > 119467219) throw new Error('音视频组件大小不符。');
          yield chunk;
        }
      }, createWriteStream(zip, { flags: 'wx' }), { signal: task });
      await check(zip, digest, task);
      await mkdir(bin);
      const tar = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
      await promisify(execFile)(tar, ['-xf', zip, '-C', bin, '--strip-components', '2',
        ...names.map(name => 'ffmpeg-9.1-essentials_build/bin/' + name)], { signal: task, windowsHide: true });
      await verifyPair(bin, task);
      task.throwIfAborted();
      await rename(bin, this.directory);
      ffmpeg = join(this.directory, 'ffmpeg.exe');
    } finally {
      await rm(tmp, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}
