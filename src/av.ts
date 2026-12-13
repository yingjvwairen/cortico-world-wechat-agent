import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { ffmpeg } from './media-tools.ts';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import type { Synthesizer } from './voice-output.ts';
import { mkdtemp, rm, rmdir, writeFile, readFile, stat } from 'node:fs/promises';

export { ffmpeg };
const tools = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

export function runBytes(executable: string, args: string[], input: Buffer, signal: AbortSignal,
  limit = 16 * 1024 * 1024, timeout = 30000): Promise<Buffer> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
      windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    });
    const parts: Buffer[] = [];
    let total = 0;
    child.on('error', reject);
    child.stderr.resume();
    child.stdout.on('data', (buf: Buffer) => {
      total += buf.length;
      if (total <= limit) parts.push(buf);
      else child.kill();
    });
    child.stdin.on('error', () => {}); // A decoder may close stdin after the first frame.
    child.stdin.end(input);
    child.once('close', code => {
      if (code !== 0 || total > limit || !total) reject(new Error('音视频处理失败，请检查文件格式与本机组件。'));
      else resolve(Buffer.concat(parts));
    });
  });
}

const ttsScript = [
  "$ErrorActionPreference='Stop'",
  'Add-Type -AssemblyName System.Speech',
  '$text=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::ReadLine()))',
  '$voice=New-Object System.Speech.Synthesis.SpeechSynthesizer',
  '$stream=New-Object IO.MemoryStream',
  'try {',
  '$cn=$voice.GetInstalledVoices() | Where-Object { $_.Enabled -and $_.VoiceInfo.Culture.Name -eq "zh-CN" } | Select-Object -First 1',
  'if ($cn) { $voice.SelectVoice($cn.VoiceInfo.Name) }',
  '$voice.SetOutputToWaveStream($stream)',
  '$voice.Speak($text)',
  '$voice.SetOutputToNull()',
  '$audio=$stream.ToArray()',
  '[Console]::OpenStandardOutput().Write($audio,0,$audio.Length)',
  '} finally { $voice.Dispose(); $stream.Dispose() }',
].join('\n');

export function speak(text: string, signal: AbortSignal) {
  if (!text.trim() || text.length > 600) throw new Error('请提供 1 到 600 字的语音内容。');
  return runBytes(tools, ['-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(ttsScript, 'utf16le').toString('base64')], Buffer.from(Buffer.from(text).toString('base64') + '\n'), signal);
}

const decoderArgs = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-threads', '2'];

export async function pcm16(audio: Buffer, signal: AbortSignal) {
  return runBytes(ffmpeg, [...decoderArgs, '-protocol_whitelist', 'pipe', '-i', 'pipe:0',
    '-vn', '-t', '120', '-ac', '1', '-ar', '16000', '-f', 's16le', 'pipe:1'], audio, signal);
}

// Fragmented MP4 can start the video later than the audio. Remuxing keeps that offset,
// so normalize the timeline and write a seekable container before the native duration check.
export async function prepareVideo(data: Buffer, mime: string, signal: AbortSignal) {
  const mp4 = mime === 'video/mp4';
  if (mp4 && !data.includes(Buffer.from('moof')) && !data.includes(Buffer.from('mvex'))) return data;
  const dir = await mkdtemp(join(tmpdir(), 'coo-video-send-'));
  const file = join(dir, 'input');
  const output = join(dir, 'prepared.mp4');
  try {
    await writeFile(file, data, { signal });
    const codecs = ['-vf', 'fps=30:start_time=0,scale=trunc(iw/2)*2:trunc(ih/2)*2',
      '-c:v', 'libx264', '-preset', 'veryfast', '-threads', '2', '-pix_fmt', 'yuv420p', '-c:a', 'aac'];
    await runBytes(ffmpeg, [...decoderArgs, '-protocol_whitelist', 'file,pipe', '-format_whitelist',
      'mov,matroska,webm,mpeg,mpegts,avi', '-i', file, '-map', '0:v:0', '-map', '0:a:0?',
      ...codecs, '-movflags', '+faststart', '-progress', 'pipe:1', output], Buffer.alloc(0), signal, 1024 * 1024, 120000);
    if ((await stat(output)).size > 50 * 1024 * 1024) throw new Error('转换后的视频超过 50 MiB。');
    return await readFile(output, { signal });
  } finally {
    await rm(file, { force: true });
    await rm(output, { force: true });
    await rmdir(dir);
  }
}

export async function videoPreview(data: Buffer, signal: AbortSignal) {
  // MP4 indexes may be at the end, so the demuxer needs a seekable input.
  const dir = await mkdtemp(join(tmpdir(), 'coo-video-'));
  const file = join(dir, 'input.mp4');
  try {
    await writeFile(file, data, { signal });
    return await runBytes(ffmpeg, [...decoderArgs, '-protocol_whitelist', 'file,pipe', '-f', 'mov',
      '-i', file, '-an', '-vf', 'fps=1/3:start_time=0:round=up,scale=384:-2,tile=2x2:nb_frames=4',
      '-frames:v', '1', '-c:v', 'mjpeg', '-f', 'image2pipe', 'pipe:1'], Buffer.alloc(0), signal);
  } finally {
    await rm(file, { force: true });
    await rmdir(dir);
  }
}

interface Stream {
  acceptWaveform(input: { sampleRate: number; samples: Float32Array }): void;
}
interface Recognizer {
  createStream(): Stream;
  decodeAsync(stream: Stream): Promise<{ text: string }>;
}

export interface Speech {
  readonly available: boolean;
  load(): Promise<unknown>;
  decode(pcm: Buffer, signal: AbortSignal): Promise<string>;
  readonly synthesize: Synthesizer;
}

// Share files with the pet. This World owns one independent recognizer, created on first use.
export class LocalSpeech implements Speech {
  private recognizer?: Promise<Recognizer>;
  private readonly modelDir: string;
  private readonly appRoot: string;

  constructor(dataDir: string, appRoot = join(dirname(process.execPath), 'resources', 'app'),
    readonly synthesize: Synthesizer = speak) {
    this.modelDir = resolve(dataDir, '../../models/desktop-pet/sensevoice-small-int8-2024-07-17');
    this.appRoot = appRoot;
  }

  get available() {
    return existsSync(join(this.modelDir, 'model.int8.onnx')) && existsSync(join(this.modelDir, 'tokens.txt')) &&
      existsSync(join(this.appRoot, 'node_modules/sherpa-onnx-node'));
  }

  release() { this.recognizer = undefined; }

  async load() {
    if (!this.available) throw new Error('请先在桌宠语音输入中安装 SenseVoice。');
    if (!this.recognizer) {
      const sherpa = createRequire(join(this.appRoot, 'package.json'))('sherpa-onnx-node');
      const pending: Promise<Recognizer> = sherpa.OfflineRecognizer.createAsync({
        featConfig: { sampleRate: 16000, featureDim: 80 },
        modelConfig: {
          senseVoice: { model: join(this.modelDir, 'model.int8.onnx'), language: 'auto', useInverseTextNormalization: 1 },
          tokens: join(this.modelDir, 'tokens.txt'), numThreads: 2, provider: 'cpu', debug: 0,
        },
      }).catch(() => {
        if (this.recognizer === pending) this.recognizer = undefined;
        throw new Error('无法加载桌宠语音识别模型。');
      });
      this.recognizer = pending;
    }
    return this.recognizer!;
  }

  async decode(pcm: Buffer, signal: AbortSignal) {
    const recognizer = await this.load();
    signal.throwIfAborted();
    const stream = recognizer.createStream();
    const samples = new Float32Array(Math.floor(pcm.byteLength / 2));
    for (let i = 0; i < samples.length; i++) samples[i] = pcm.readInt16LE(i * 2) / 32768;
    stream.acceptWaveform({ sampleRate: 16000, samples });
    const result = await recognizer.decodeAsync(stream);
    signal.throwIfAborted();
    return result.text.replace(/<\|[^|>]{1,30}\|>/g, '').trim();
  }
}
