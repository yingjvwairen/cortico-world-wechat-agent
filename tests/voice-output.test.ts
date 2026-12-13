import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { VoiceOutput } from '../src/voice-output.ts';
import type { WechatAgentConfigSection } from '../src/config.ts';
import { Media } from '../src/media.ts';
import { LocalSpeech } from '../src/av.ts';
import { NativeClient } from '../src/native.ts';
import { CallAudio } from '../src/call-audio.ts';
import type { NativeCallMediaClient } from '../src/vendor/native-calls.ts';

function sample() {
  const wav = Buffer.alloc(44 + 3200);
  wav.write('RIFF');
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16000, 24);
  wav.writeUInt32LE(32000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(3200, 40);
  wav.writeInt16LE(567, 44);
  return wav;
}

async function fixture(t: TestContext) {
  const requests: { path?: string; auth?: string; data: object }[] = [];
  const server = createServer(async (req, res) => {
    let data = '';
    for await (const chunk of req) data += chunk;
    const body = JSON.parse(data);
    requests.push({ path: req.url, auth: req.headers.authorization, data: body });
    if (body.input === '无效') return res.end('not a wave');
    if (body.input === '跳转') return res.writeHead(307, { location: '/unexpected' }).end();
    if (body.input === '等待') return;
    if (body.input === '拒绝') return res.writeHead(401).end('secret');
    res.writeHead(200, { 'content-type': 'audio/wav' });
    res.end(sample());
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  const port = (server.address() as AddressInfo).port;
  let secret = '';
  const cfg: WechatAgentConfigSection = { enabled: true };
  const voice = new VoiceOutput(async () => Buffer.from('system'), {
    cfg, secret: () => secret, storeSecret: (_, v) => { secret = v; },
    persist: patch => { Object.assign(cfg, patch); },
  });
  const options = { port, local: true, model: 'demo', token: 'secret', voice: '' };
  voice.configure(options);
  return { requests, voice, options, cfg };
}

test('本机语音服务可替换，令牌不回显、不随端口迁移，切换系统语音立即生效', async t => {
  const { voice, options, requests, cfg } = await fixture(t);
  const signal = AbortSignal.timeout(3000);
  voice.configure({ ...options, token: '', voice: 'ocean' });
  assert.ok(!JSON.stringify([voice.settings(), cfg]).includes('secret'));
  assert.deepEqual(await voice.synthesize('问好', signal), sample());
  assert.deepEqual(requests[0], { path: '/v1/audio/speech', auth: 'Bearer secret',
    data: { model: 'demo', voice: 'ocean', input: '问好', response_format: 'wav' } });
  voice.configure({ ...options, port: options.port === 8080 ? 8181 : 8080, token: '' });
  assert.equal(voice.settings().authenticated, false);
  assert.throws(() => voice.configure({ ...options, port: -1 }));
  voice.configure({ local: false });
  assert.equal((await voice.synthesize('你好', signal)).toString(), 'system');
  assert.equal(requests.length, 1);
});

test('错误音频、令牌错误、重定向和中断都不会改用其他声音或重发', async t => {
  const { voice, requests } = await fixture(t);
  const signal = AbortSignal.timeout(3000);
  await assert.rejects(voice.synthesize('无效', signal), /WAV/);
  await assert.rejects(voice.synthesize('拒绝', signal), /令牌/);
  await assert.rejects(voice.synthesize('跳转', signal), /无法合成/);
  await assert.rejects(voice.synthesize('等待', AbortSignal.timeout(200)), { name: 'TimeoutError' });
  assert.equal(requests.length, 4);
});

test('语音消息与通话共用外部合成音频，分别交付 WAV 和 16 kHz PCM', async t => {
  const { voice, requests } = await fixture(t);
  const signal = AbortSignal.timeout(5000);
  const speech = new LocalSpeech('.', undefined, voice.synthesize);
  const client = new NativeClient(1, 'test');
  client.upload = async (_, bytes) => { assert.deepEqual(bytes, sample()); return 'uploaded'; };
  const media = new Media(client, 'test', speech, { async pushEvent() { throw new Error(); } });
  assert.deepEqual(await media.prepare({ kind: 'voice', text: '语音条' }, new Set(), signal),
    { kind: 'voice', sourceId: 'uploaded' });
  const packets: Int16Array[] = [];
  const channel = { tracks: () => ({ sendTrack: { generation: 2 } }),
    sendPcm: (pcm: Int16Array) => packets.push(pcm) } as unknown as NativeCallMediaClient;
  const call = new CallAudio(channel, async () => {}, speech, () => undefined, async () => {}, assert.fail);
  await call.say('语音通话', signal);
  call.stop();
  assert.equal(packets[0][0], 567);
  assert.deepEqual(requests.map(r => r.data), ['语音条', '语音通话'].map(input =>
    ({ input, model: 'demo', response_format: 'wav' })));
});
