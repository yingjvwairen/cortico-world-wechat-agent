import { connect } from 'node:net';
import type { Speech } from './av.ts';
import { audioRequest, configure, settings, tokenFor, type VoiceContext } from './voice-service.ts';

// Both message attachments and live calls arrive as mono 16 kHz signed little-endian PCM.
function wav16(pcm: Buffer) {
  if (!pcm.length || pcm.length % 2 || pcm.length > 120 * 32000) throw new Error('无法识别这段音频。');
  const header = Buffer.alloc(44);
  header.write('RIFF');
  header.writeUInt32LE(pcm.length + 36, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16000, 24);
  header.writeUInt32LE(32000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

export class VoiceInput implements Speech {
  private generation = new AbortController();

  constructor(private readonly offline: Speech & { release(): void }, private readonly ctx?: VoiceContext) {}

  get synthesize() { return this.offline.synthesize; }

  settings() { return settings(this.ctx, 'speechInput'); }

  get available() {
    const s = this.settings();
    return s.local ? !!s.port && !!s.model : this.offline.available;
  }

  configure(value: unknown) {
    configure(this.ctx, 'speechInput', value);
    this.reset();
  }

  reset() {
    this.generation.abort();
    this.generation = new AbortController();
    this.offline.release();
  }

  async load() {
    const s = this.settings();
    if (!s.local) return this.offline.load();
    // Check reachability before accepting a call, without sending real or synthetic audio.
    await new Promise<void>((resolve, reject) => {
      const socket = connect({ host: '127.0.0.1', port: s.port,
        signal: AbortSignal.any([this.generation.signal, AbortSignal.timeout(2000)]) });
      socket.once('connect', () => { socket.destroy(); resolve(); });
      socket.once('error', () => reject(new Error('无法连接本机识别服务，请检查「语音配置」。')));
    });
  }

  async decode(pcm: Buffer, signal: AbortSignal) {
    const task = AbortSignal.any([signal, this.generation.signal]);
    task.throwIfAborted();
    const s = this.settings();
    if (!s.local) return this.offline.decode(pcm, task);
    const token = tokenFor(this.ctx, 'speechInput');
    const form = new FormData();
    form.set('model', s.model);
    form.set('response_format', 'json');
    form.set('file', new Blob([wav16(pcm)], { type: 'audio/wav' }), 'speech.wav');
    const body = new Response(form);
    const data = await audioRequest('transcriptions', s, token, Buffer.from(await body.arrayBuffer()),
      body.headers.get('content-type')!, task);
    task.throwIfAborted();
    let text: unknown;
    try { text = JSON.parse(data.toString('utf8'))?.text; } catch { /* reject invalid provider responses */ }
    if (typeof text !== 'string' || text.length > 12000) throw new Error('识别服务没有返回有效的转写文本。');
    return text.trim();
  }
}
