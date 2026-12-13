import { setTimeout as delay } from 'node:timers/promises';
import { type Speech, pcm16 } from './av.ts';
import type { NativeCallMediaClient } from './vendor/native-calls.ts';

// 16 kHz mono signed PCM. Keep the beginning of each utterance and flush on a pause,
// including when the sender stops transmitting frames entirely during silence.
export class Utterances {
  private lead: Buffer[] = [];
  private frames: Buffer[] = [];
  private silence = 0;
  private voiced = 0;
  private buffer = Buffer.alloc(0);
  private timeout?: NodeJS.Timeout;
  constructor(private readonly start: () => void, private readonly complete: (audio: Buffer) => void) {}

  add(data: Uint8Array) {
    this.buffer = Buffer.concat([this.buffer, data]);
    while (this.buffer.length >= 640) {
      const frame = this.buffer.subarray(0, 640);
      this.buffer = this.buffer.subarray(640);
      let sum = 0;
      for (let i = 0; i < 640; i += 2) sum += frame.readInt16LE(i) ** 2;
      const sound = sum > 320 * 330 ** 2;
      if (sound) this.voiced++;
      if (!this.frames.length) {
        this.lead.push(frame);
        if (this.lead.length > 12) this.lead.shift();
        if (!sound) this.voiced = 0;
        if (this.voiced < 4) continue;
        this.frames = this.lead;
        this.lead = [];
        this.start();
      } else {
        this.frames.push(frame);
      }
      this.silence = sound ? 0 : this.silence + 1;
      clearTimeout(this.timeout);
      if (this.silence >= 25 || this.frames.length >= 750) this.flush();
      else this.timeout = setTimeout(() => this.flush(), 600);
    }
  }

  private flush() {
    const samples = this.voiced >= 7 ? Buffer.concat(this.frames) : null;
    this.frames = [];
    this.voiced = this.silence = 0;
    if (samples) this.complete(samples);
  }

  stop() {
    clearTimeout(this.timeout);
    this.frames = this.lead = [];
    this.buffer = Buffer.alloc(0);
  }
}

export class CallAudio {
  private playing?: AbortController;
  private readonly detectors = new Map<number, { generation: number; speaker?: string; contact?: string; detector: Utterances }>();
  private readonly newDetector: (speaker?: string, contact?: string) => Utterances;
  private backlog = Promise.resolve();
  private waiting = 0;
  private readonly closing = new AbortController();
  private interrupt = Promise.resolve();

  constructor(private readonly media: NativeCallMediaClient, private readonly clear: () => Promise<void>,
    private readonly speech: Speech, private readonly identify: (speaker?: string) => string | undefined,
    heard: (text: string, started: number, speaker?: string, contact?: string) => Promise<void>, fail: (message: string) => void) {
    this.newDetector = (speaker, contact) => {
      let start = 0;
      return new Utterances(() => { start = Date.now(); this.cut(); }, pcm => {
        const started = start;
        if (this.waiting >= 4) {
          fail('语音识别繁忙，部分语音未处理。');
          return;
        }
        this.waiting++;
        this.backlog = this.backlog.then(async () => {
          const text = await speech.decode(pcm, this.closing.signal);
          if (text && !this.closing.signal.aborted) {
            await heard(text, started, speaker, contact && identify(speaker) === contact ? contact : undefined);
          }
        }).catch(() => {
          if (!this.closing.signal.aborted) fail('通话转写失败，请检查「语音配置」中的识别服务。');
        }).finally(() => { this.waiting--; });
      });
    };
  }

  async listen() {
    for await (const frame of this.media.frames()) {
      if (this.closing.signal.aborted) break;
      const track = this.media.tracks().receiveTracks.find(t => t.id === frame.trackId);
      if (!track || track.generation !== frame.generation) continue;
      const speaker = track.participantId;
      const contact = this.identify(speaker);
      let lane = this.detectors.get(frame.trackId);
      if (!lane || lane.generation !== track.generation || lane.speaker !== speaker || lane.contact !== contact) {
        lane?.detector.stop();
        lane = { generation: track.generation, speaker, contact, detector: this.newDetector(speaker, contact) };
        this.detectors.set(frame.trackId, lane);
      }
      lane.detector.add(frame.payload);
    }
  }

  private cut() {
    if (!this.playing) return;
    this.playing.abort();
    this.playing = undefined;
    this.interrupt = this.clear().catch(() => {});
  }

  silence() { this.cut(); }

  remove(trackId: number) {
    this.detectors.get(trackId)?.detector.stop();
    this.detectors.delete(trackId);
  }

  async say(text: string, caller: AbortSignal) {
    this.cut();
    const speaking = new AbortController();
    this.playing = speaking;
    const signal = AbortSignal.any([this.closing.signal, speaking.signal, caller]);
    try {
      const pcm = await pcm16(await this.speech.synthesize(text, signal), signal);
      await this.interrupt;
      const track = this.media.tracks().sendTrack;
      const start = performance.now();
      for (let offset = 0; offset < pcm.length; offset += 3200) {
        const wait = offset / 32 - (performance.now() - start) - 160;
        if (wait > 0) await delay(wait, undefined, { signal });
        signal.throwIfAborted();
        const samples = new Int16Array(1600);
        for (let i = 0; i < samples.length && offset + i * 2 < pcm.length; i++) {
          samples[i] = pcm.readInt16LE(offset + i * 2);
        }
        this.media.sendPcm(samples, track.generation);
      }
      await delay(Math.max(0, pcm.length / 32 - (performance.now() - start)), undefined, { signal });
      return '已向本次微信通话发送语音。';
    } finally {
      if (this.playing === speaking) {
        if (caller.aborted) this.cut();
        this.playing = undefined;
      }
    }
  }

  stop() {
    this.closing.abort();
    this.playing?.abort();
    this.playing = undefined;
    for (const lane of this.detectors.values()) lane.detector.stop();
    this.detectors.clear();
  }
}
