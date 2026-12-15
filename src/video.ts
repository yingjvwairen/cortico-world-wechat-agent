import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { join } from 'node:path';
import { inflate } from 'node:zlib';
import { promisify } from 'node:util';
import WebSocket from 'ws';
import { ffmpeg, runBytes } from './av.ts';
import type { CallVideoFormat, NativeCallVideoFrame } from './vendor/native-calls.ts';

const unzip = promisify(inflate);
const prefix = ['-nostdin', '-hide_banner', '-loglevel', 'error', '-threads', '2'];
type Rect = [number, number, number, number];
export interface Layer { source: string; rect?: Rect; crop?: Rect }
export interface Frame { width: number; height: number; bgra: Buffer }
export interface Capture { stop(): void }
export interface Encoded { bytes: Buffer; keyframe: boolean }
type OnError = (reason: string) => void;

export function validateLayers(input: unknown, allowed: Set<string>): Layer[] {
  if (!Array.isArray(input) || !input.length || input.length > 6) throw new Error('请提供 1 到 6 个画面图层。');
  return input.map(layer => {
    if (!layer || !allowed.has(layer.source)) throw new Error('本次通话中找不到该画面来源。');
    for (const rect of [layer.rect, layer.crop]) {
      if (rect === undefined) continue;
      if (!Array.isArray(rect) || rect.length !== 4 ||
          !rect.every(n => Number.isFinite(n) && n >= 0 && n <= 1) ||
          rect[2] <= 0 || rect[3] <= 0 || rect[0] + rect[2] > 1.00001 || rect[1] + rect[3] > 1.00001) {
        throw new Error('图层位置或裁剪区域超出画面。');
      }
    }
    return { source: layer.source, rect: layer.rect, crop: layer.crop };
  });
}

// The transparent pet overlay uses premultiplied BGRA. Device frames are fully opaque.
export function compose(width: number, height: number, frames: Map<string, Frame>, layers: Layer[]) {
  const pixels = Buffer.alloc(width * height * 4, Buffer.from([61, 42, 32, 255]));
  for (const layer of layers) {
    const src = frames.get(layer.source);
    if (!src) continue;
    const [x, y, w, h] = layer.rect ?? [0, 0, 1, 1];
    const [cx, cy, cw, ch] = layer.crop ?? [0, 0, 1, 1];
    const aspect = (src.width * cw) / (src.height * ch);
    const dw = Math.max(1, Math.floor(Math.min(width * w, height * h * aspect)));
    const dh = Math.max(1, Math.floor(Math.min(height * h, width * w / aspect)));
    const left = Math.floor(x * width + (width * w - dw) / 2);
    const top = Math.floor(y * height + (height * h - dh) / 2);
    for (let j = 0; j < dh; j++) {
      const sy = Math.floor((cy + j * ch / dh) * src.height);
      for (let i = 0; i < dw; i++) {
        const sx = Math.floor((cx + i * cw / dw) * src.width);
        const from = (sy * src.width + sx) * 4;
        const to = ((top + j) * width + left + i) * 4;
        const alpha = src.bgra[from + 3];
        if (!alpha) continue;
        const scale = (255 - alpha) / 255;
        for (let k = 0; k < 3; k++) pixels[to + k] = Math.min(255, src.bgra[from + k] + pixels[to + k] * scale);
      }
    }
  }
  return pixels;
}

function processVideo(args: string[], fail: OnError, message: string) {
  const child = spawn(ffmpeg, [...prefix, ...args], { windowsHide: true, stdio: 'pipe' });
  let stopped = false;
  const failed = () => {
    if (!stopped) fail(message);
    stopped = true;
  };
  child.on('error', failed);
  child.on('close', failed);
  child.stderr.resume();
  child.stdin.on('error', () => {});
  return {
    child, stop() {
      stopped = true;
      child.stdin.destroy();
      child.stdout.destroy();
      if (child.exitCode === null) child.kill();
    },
  };
}

export async function cameras(): Promise<string[]> {
  const p = spawn(ffmpeg, ['-hide_banner', '-list_devices', 'true', '-f', 'dshow', '-i', 'dummy'],
    { windowsHide: true, timeout: 6000, stdio: ['ignore', 'ignore', 'pipe'] });
  let text = '';
  p.stderr.setEncoding('utf8').on('data', data => { text += data; });
  await new Promise<void>((resolve, reject) => {
    p.once('error', reject);
    p.once('close', () => resolve());
  });
  return [...new Set([...text.matchAll(/"([^"\r\n]+)" \(video\)/g)].map(match => match[1]))];
}

interface WindowSource { source: string; title: string }

// Enumerated on demand for the current video call. Merely listing sources starts no capture.
async function listWindows(signal: AbortSignal): Promise<WindowSource[]> {
  const shell = join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const script = [
    '[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)',
    '$rows=@(Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle } |',
    "Select-Object -First 50 | ForEach-Object { [pscustomobject]@{source=('window:'+$_.Id+':'+$_.MainWindowHandle.ToInt64());title=$_.MainWindowTitle} })",
    'ConvertTo-Json -InputObject $rows -Compress',
  ].join('\n');
  const bytes = await runBytes(shell, ['-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(script, 'utf16le').toString('base64')], Buffer.alloc(0), signal, 256 * 1024, 5000);
  const windows: WindowSource[] = JSON.parse(bytes.toString('utf8').trim());
  return windows.filter(w => /^window:\d+:\d+$/.test(w.source))
    .map(w => ({ source: w.source, title: w.title.replace(/[\x00-\x1f]/g, ' ').slice(0, 100) }));
}

export function petFeed(port: number, frame: (picture: Frame) => void, fail: OnError): Capture {
  const socket = new WebSocket('ws://127.0.0.1:' + port + '/socket?role=overlay',
    { maxPayload: 20 * 1024 * 1024, handshakeTimeout: 4000 });
  let busy = false, stopped = false;
  const failed = () => {
    if (!stopped) fail('桌宠画面不可用，请在桌宠设置中开启「OBS 画面」。');
    stopped = true;
  };
  socket.on('error', failed);
  socket.on('close', failed);
  socket.on('message', async (bytes: Buffer, binary) => {
    if (!binary || bytes.length < 32 || busy || stopped) return;
    const width = bytes.readUInt32LE(16), height = bytes.readUInt32LE(20);
    const size = width * height * 4;
    if (!size || size > 32 * 1024 * 1024) return;
    busy = true;
    try {
      const bgra = await unzip(bytes.subarray(32), { maxOutputLength: size });
      if (bgra.length === size && !stopped) frame({ width, height, bgra });
    } catch { failed(); } finally { busy = false; }
  });
  return { stop() { stopped = true; socket.terminate(); } };
}

function deviceFeed(source: string, camera: string, frame: (picture: Frame) => void, fail: OnError) {
  const target = source.startsWith('window:') ? 'hwnd=' + source.split(':')[2] : 'desktop';
  const input = source === 'camera'
    ? ['-f', 'dshow', '-i', 'video=' + camera]
    : ['-f', 'gdigrab', '-framerate', '10', '-i', target];
  const stream = processVideo([...input, '-an', '-vf',
    'fps=10,scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2',
    '-pix_fmt', 'bgra', '-f', 'rawvideo', 'pipe:1'], fail, '无法采集所选画面，已退回桌宠。');
  const size = 1280 * 720 * 4;
  let buf = Buffer.allocUnsafe(size), used = 0;
  stream.child.stdout.on('data', (bytes: Buffer) => {
    let offset = 0;
    while (offset < bytes.length) {
      const n = bytes.copy(buf, used, offset, offset + size - used);
      used += n;
      offset += n;
      if (used === size) {
        frame({ width: 1280, height: 720, bgra: buf });
        buf = Buffer.allocUnsafe(size);
        used = 0;
      }
    }
  });
  return stream;
}

// One complete Annex-B access unit per WebSocket packet, regardless of stdout chunk boundaries.
export class AccessUnits {
  private tail: Buffer = Buffer.alloc(0);
  constructor(private readonly h265: boolean, private readonly emit: (unit: Encoded) => void) {}

  feed(chunk: Buffer) {
    const data = Buffer.concat([this.tail, chunk]);
    let start = 0, haveAud = false, keyframe = false;
    for (let at = 0; at + 4 <= data.length;) {
      const code = data.indexOf(Buffer.from([0, 0, 1]), at);
      if (code < 0 || code + 3 >= data.length) break;
      const kind = this.h265 ? (data[code + 3] >> 1) & 63 : data[code + 3] & 31;
      if (kind === (this.h265 ? 35 : 9)) {
        if (haveAud) {
          const end = code > 0 && data[code - 1] === 0 ? code - 1 : code;
          if (end - start <= 512 * 1024) this.emit({ bytes: data.subarray(start, end), keyframe });
          start = end;
          keyframe = false;
        }
        haveAud = true;
      }
      if (this.h265 ? kind >= 16 && kind <= 21 : kind === 5) keyframe = true;
      at = code + 4;
    }
    this.tail = data.length - start > 1024 * 1024 ? Buffer.alloc(0) : data.subarray(start);
  }
}

export function encoder(format: CallVideoFormat, emit: (unit: Encoded) => void, fail: OnError) {
  const h265 = format.codec === 'h265';
  const width = Math.min(640, format.maxWidth) & ~1;
  const height = Math.min(480, format.maxHeight) & ~1;
  const fps = Math.max(1, Math.min(10, format.maxFps));
  if (!width || !height || !['h264', 'h265'].includes(format.codec)) throw new Error('本次通话没有协商出可编码的视频格式。');
  const options = 'aud=1:repeat-headers=1:scenecut=0:keyint=' + fps;
  const out = processVideo([
    '-f', 'rawvideo', '-pix_fmt', 'bgra', '-s', width + 'x' + height, '-r', String(fps), '-i', 'pipe:0',
    '-an', '-c:v', h265 ? 'libx265' : 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency',
    '-threads', '2', '-bf', '0', '-pix_fmt', 'yuv420p', '-b:v', Math.min(format.bitrateKbps || 420, 600) + 'k',
    ...(h265 ? ['-x265-params', options + ':pools=2:frame-threads=1'] : ['-x264-params', options]),
    '-flush_packets', '1', '-f', h265 ? 'hevc' : 'h264', 'pipe:1',
  ], fail, '本机视频编码失败。');
  const units = new AccessUnits(h265, emit);
  out.child.stdout.on('data', (data: Buffer) => units.feed(data));
  return { ...out, width, height, fps };
}

function writeLatest(child: ChildProcessWithoutNullStreams, data: Uint8Array) {
  if (child.stdin.writable && !child.stdin.writableNeedDrain) child.stdin.write(data);
}

export class RemoteVideo {
  private decoder?: ReturnType<typeof processVideo>;
  private generation = '';
  private last?: { jpeg: Buffer; time: number };
  constructor(private readonly fail: OnError) {}

  take(frame: NativeCallVideoFrame) {
    const stamp = [frame.trackId, frame.generation, frame.codec, frame.rotationDegrees].join('/');
    if (stamp !== this.generation) {
      this.stop();
      this.generation = stamp;
    }
    if (frame.codec === 'jpeg') {
      this.last = { jpeg: Buffer.from(frame.payload), time: Date.now() };
      return;
    }
    if (!this.decoder) {
      const rotate = { 0: '', 90: 'transpose=clock,', 180: 'hflip,vflip,', 270: 'transpose=cclock,' }[frame.rotationDegrees];
      const decoder = processVideo(['-probesize', '32', '-analyzeduration', '0', '-flags', 'low_delay',
        '-f', frame.codec === 'h265' ? 'hevc' : 'h264', '-i', 'pipe:0', '-an',
        '-vf', rotate + 'fps=2,scale=480:-2', '-f', 'image2pipe', '-c:v', 'mjpeg', '-flush_packets', '1', 'pipe:1'],
        this.fail, '暂时无法解码对方画面。');
      this.decoder = decoder;
      let bytes: Buffer = Buffer.alloc(0);
      decoder.child.stdout.on('data', (chunk: Buffer) => {
        if (this.decoder !== decoder) return;
        bytes = Buffer.concat([bytes, chunk]);
        for (;;) {
          const end = bytes.indexOf(Buffer.from([255, 217]));
          if (end < 0) break;
          this.last = { jpeg: bytes.subarray(0, end + 2), time: Date.now() };
          bytes = bytes.subarray(end + 2);
        }
        if (bytes.length > 2 * 1024 * 1024) bytes = Buffer.alloc(0);
      });
    }
    writeLatest(this.decoder.child, frame.payload);
  }

  snapshot() {
    if (this.last && Date.now() - this.last.time < 4500) return this.last.jpeg;
  }

  stop() {
    this.decoder?.stop();
    this.decoder = undefined;
    this.last = undefined;
  }
}

export interface SceneInputs {
  cameras: typeof cameras;
  windows: typeof listWindows;
  feed: (...args: Parameters<typeof deviceFeed>) => Capture;
}

export class VideoStage {
  private readonly inputs = new Map<string, Capture>();
  private readonly frames = new Map<string, Frame>();
  private output?: ReturnType<typeof encoder>;
  private tick?: NodeJS.Timeout;
  private current: Layer[] = [{ source: 'pet' }];
  private camera = '';
  private desktop = false;
  private windows: WindowSource[] = [];
  private epoch = 0;
  private closed = false;
  private revision = 0;
  constructor(private readonly petPort: number, private readonly fail: OnError,
    private readonly sources:SceneInputs = { cameras, windows:listWindows, feed:deviceFeed }) {}

  describe() {
    const available = ['pet'];
    if (this.desktop) available.push('desktop', ...this.windows.map(w => w.source));
    if (this.camera) available.push('camera');
    return { available, layers: this.current, windows: this.windows };
  }

  async discover(signal: AbortSignal) {
    const revision = this.revision;
    const [devices, windows] = await Promise.all([
      this.sources.cameras().catch(() => []), this.sources.windows(signal).catch(() => []),
    ]);
    if (this.closed || this.revision !== revision) throw new Error('本次通话的画面范围已变化。');
    this.windows = windows;
    return { ...this.describe(), windows, devices:devices.map((name,i)=>({cameraIndex:i+1,name})),
      available:['pet','desktop',...windows.map(w=>w.source),...(devices.length?['camera']:[])] };
  }

  // Validate the entire composition before opening any feed. A camera or
  // window is only enumerated when the model actually selects that source.
  async plan(input: unknown, index: unknown, signal: AbortSignal) {
    if (!Array.isArray(input)) throw new Error('请选择画面图层。');
    const revision = this.revision;
    const needsCamera = input.some(l=>l?.source==='camera');
    const windowsRequested = input.some(l=>String(l?.source).startsWith('window:'));
    const [devices,windows] = await Promise.all([
      needsCamera ? this.sources.cameras() : Promise.resolve([]),
      windowsRequested ? this.sources.windows(signal) : Promise.resolve([]),
    ]);
    signal.throwIfAborted();
    if (this.closed || revision!==this.revision) throw new Error('通话画面已变化。');
    const slot = index ?? 1;
    if (needsCamera && (typeof slot!=='number' || !Number.isInteger(slot) || !devices[slot-1])) {
      throw new Error('找不到所选摄像头，可查询当前设备列表。');
    }
    const sources = new Set(['pet','desktop',...windows.map(w=>w.source),...(devices.length?['camera']:[])]);
    const layers = validateLayers(input,sources);
    this.windows=windows;
    return {layers, desktop:windowsRequested || layers.some(l=>l.source==='desktop'),
      camera:needsCamera ? devices[Number(slot)-1] : ''};
  }

  grant(desktop: boolean, camera: string) {
    const revoked = (this.camera && camera !== this.camera) || (this.desktop && !desktop);
    this.camera = camera;
    this.desktop = desktop;
    if (!desktop) this.windows = [];
    if (revoked) this.select([{ source: 'pet' }]);
    return Boolean(revoked);
  }

  select(input: unknown) {
    if (this.closed) throw new Error('视频已结束。');
    const layers = validateLayers(input, new Set(this.describe().available));
    this.clear();
    this.current = layers;
    const revision = ++this.revision;
    for (const source of new Set(layers.map(l => l.source))) {
      const accept = (frame: Frame) => {
        if (!this.closed && this.revision === revision) this.frames.set(source, frame);
      };
      const failed = (message: string) => {
        if (this.closed || this.revision !== revision) return;
        this.fail(message);
        if (source !== 'pet') {
          this.select([{ source: 'pet' }]);
          this.onFallback?.();
        }
        else this.frames.delete('pet');
      };
      const feed = source === 'pet' ? petFeed(this.petPort, accept, failed)
        : this.sources.feed(source, this.camera, accept, failed);
      this.inputs.set(source, feed);
    }
  }

  onFallback?: () => void;

  pause() { this.clear(); }

  encode(format: CallVideoFormat, emit: (frame: Encoded) => void) {
    this.stopEncoder();
    if (this.closed) return;
    if (!this.inputs.size) this.select(this.current);
    const epoch = this.epoch;
    const out = encoder(format, unit => {
      if (!this.closed && this.epoch === epoch) emit(unit);
    }, this.fail);
    this.output = out;
    this.tick = setInterval(() => {
      if (!out.child.stdin.writableNeedDrain) writeLatest(out.child, compose(out.width, out.height, this.frames, this.current));
    }, Math.ceil(1000 / out.fps));
  }

  async preview(signal: AbortSignal) {
    if (!this.output) throw new Error('当前没有外发视频。');
    const { width, height } = this.output;
    const revision = this.revision;
    const jpeg = await runBytes(ffmpeg, [...prefix, '-f', 'rawvideo', '-pix_fmt', 'bgra', '-s', width + 'x' + height,
      '-i', 'pipe:0', '-frames:v', '1', '-c:v', 'mjpeg', '-f', 'image2pipe', 'pipe:1'],
      compose(width, height, this.frames, this.current), signal);
    if (this.closed || revision !== this.revision) throw new Error('画面已切换。');
    return jpeg;
  }

  private stopEncoder() {
    this.epoch++;
    clearInterval(this.tick);
    this.output?.stop();
    this.output = undefined;
  }

  private clear() {
    this.revision++;
    this.stopEncoder();
    for (const input of this.inputs.values()) input.stop();
    this.inputs.clear();
    this.frames.clear();
  }

  stop() {
    this.closed = true;
    this.clear();
    this.camera = '';
    this.desktop = false;
    this.windows = [];
  }
}
