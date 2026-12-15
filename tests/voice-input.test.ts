import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fixture, until } from './fixture.ts';
import { VoiceInput } from '../src/voice-input.ts';
import { LocalSpeech } from '../src/av.ts';
import type { WechatAgentConfigSection } from '../src/config.ts';

function wav() {
  const sample = Buffer.alloc(44 + 16000);
  sample.write('RIFF');
  sample.writeUInt32LE(sample.length - 8, 4);
  sample.write('WAVEfmt ', 8);
  sample.writeUInt32LE(16, 16);
  sample.writeUInt16LE(1, 20);
  sample.writeUInt16LE(1, 22);
  sample.writeUInt32LE(16000, 24);
  sample.writeUInt32LE(32000, 28);
  sample.writeUInt16LE(2, 32);
  sample.writeUInt16LE(16, 34);
  sample.write('data', 36);
  sample.writeUInt32LE(16000, 40);
  return sample;
}

async function provider(t: TestContext) {
  const received: { path: string; key?: string; form: FormData }[] = [];
  const response = { code: 200, content: '{"text":"把小岚设为管理员。"}', wait: Promise.resolve() };
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c);
    const body = new Response(Buffer.concat(chunks), { headers: { 'Content-Type': req.headers['content-type']! } });
    received.push({ path: req.url!, key: req.headers.authorization, form: await body.formData() });
    await response.wait;
    res.writeHead(response.code, { 'Content-Type': 'application/json', Location: '/no-redirect' });
    res.end(response.content);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  const port = (server.address() as AddressInfo).port;
  return { received, response, port, options: { port, local: true, model: 'whisper-1', token: 'asr-only' } };
}

async function setup(t: TestContext) {
  const f = await fixture(t);
  const api = await provider(t);
  f.threads.find(row => row.id === 'other')!.displayName = '小岚';
  const group = 'room@chatroom';
  const { binding } = await f.grant(['alice', group, 'other']);
  const panel = (method = 'state', ...args: unknown[]) =>
    f.world.webUi().invoke!('calls', method, args) as Promise<Record<string, any>>;
  const speech = (method: string, ...args: unknown[]) =>
    f.world.webUi().invoke!('speech', method, args) as Promise<Record<string, any>>;
  await panel('policy', binding, (await panel()).revision, 'alice', 'admin', true);
  await speech('inputSettings', api.options);
  const send = (id: string, peer: string, senderId: string, quoted = false) => {
    f.attachments.set(id, { data: wav(), kind: 'voice', mime: 'audio/wav' });
    f.incoming(id, peer, { senderId, type: 34, body: '把小岚设为管理员', ...(quoted && { quote: {} }) });
  };
  const approved = async () => (await panel()).peers.find((x: { id: string }) => x.id === 'other').admin;
  return { ...f, ...api, eventsReceived: f.received, group, panel, speech, send, approved, binding };
}

test('独立语音页保存识别和输出，令牌不回显、不串用，识别测试用合成样音', async t => {
  const f = await setup(t);
  assert.deepEqual(f.world.webUi().panels?.map(p => p.title), ['微信', '聊天与通话', '语音配置']);
  await f.speech('voiceSettings', { ...f.options, model: 'test-output', voice: '', token: 'output-only' });
  const input = await f.speech('inputSettings');
  assert.deepEqual(input, { local: true, port: f.port, model: 'whisper-1', authenticated: true });
  assert.equal((await f.speech('inputTest')).text, '把小岚设为管理员。');
  assert.equal(await f.approved(), false);
  const req = f.received[0];
  assert.equal(req.path, '/v1/audio/transcriptions');
  assert.equal(req.key, 'Bearer asr-only');
  assert.equal(req.form.get('model'), 'whisper-1');
  assert.equal(req.form.get('response_format'), 'json');
  const file = req.form.get('file') as File;
  assert.equal(file.type, 'audio/wav');
  const data = Buffer.from(await file.arrayBuffer());
  assert.equal(data.readUint32LE(24), 16000);
  assert.equal(data.readUint16LE(22), 1);
  assert.equal(data.readUint16LE(34), 16);
  assert.equal(data.readUint32LE(40), data.length - 44);
  await assert.rejects(f.speech('inputSettings', { ...f.options, model: '' }), /模型/);
  await f.speech('inputSettings', { ...f.options, token: '', port: f.port === 9090 ? 9091 : 9090 });
  assert.equal((await f.speech('inputSettings')).authenticated, false);
  await f.speech('inputSettings', { local: false });
  assert.equal((await f.speech('voiceSettings')).model, 'test-output');
  assert.equal((await f.speech('voiceSettings')).authenticated, true);
});

test('群语音、私聊语音和口述确认码只采用真实转写，结果只回管理员私聊', async t => {
  const f = await setup(t);
  f.send('a', f.group, 'alice');
  await until(() => f.eventsReceived.length === 1);
  await f.manageAndReply({ ref:f.ref(0), mode:'apply',chat:'小岚', admin:true });
  await until(() => f.sent.length === 1);
  assert.equal(await f.approved(), true);
  f.response.content = '{"text":"撤销小岚的管理员资格"}';
  f.send('b', 'alice', 'alice');
  await until(() => f.eventsReceived.length === 2);
  await f.manageAndReply({ ref:f.ref(1), mode:'apply',chat:'小岚', admin:false });
  await until(() => f.sent.length === 2);
  assert.equal(await f.approved(), false);
  await f.tool('call_settings', { chat: '读书会', voice: true });
  const code = /同意 (\d{8})/.exec(String(f.sent[2].body.text))![1];
  f.response.content = JSON.stringify({ text: '同意，' + code.slice(0, 4) + ' ' + code.slice(4) + '。' });
  f.send('c', f.group, 'alice');
  await until(() => f.sent.length === 4);
  assert.equal((await f.panel()).pendingChanges.length, 0);
  assert.ok(f.sent.every(r => r.body.threadId === 'alice'));
  assert.equal(f.received.length, 3);
});

test('管理员语音可以单独委托、撤销电脑权限，受托好友语音只有本轮核验资格', async t => {
  const f = await setup(t);
  f.response.content = JSON.stringify({ text: '允许小岚操作电脑。' });
  f.send('grant', f.group, 'alice');
  await until(() => f.eventsReceived.length === 1);
  await f.manageAndReply({ ref:f.ref(0), mode:'apply',chat:'小岚', computer:true });
  await until(() => f.sent.length === 1);
  assert.equal(f.sent[0].body.threadId, 'alice');
  assert.equal(await f.approved(), false);
  f.response.content = JSON.stringify({ text: '打开记事本。' });
  f.send('request', f.group, 'other');
  await until(() => f.eventsReceived.length === 2);
  const ref = JSON.parse(f.eventsReceived[1].text).回复编号;
  assert.match(String(await f.tool('call_settings', { ref })), /获电脑授权/);
  f.response.content = JSON.stringify({ text: '禁止小岚操作电脑。' });
  f.send('revoke', 'alice', 'alice');
  await until(() => f.eventsReceived.length === 3);
  await f.manageAndReply({ ref:f.ref(2), mode:'apply',chat:'小岚', computer:false });
  await until(() => f.sent.length === 2);
  await assert.rejects(f.tool('call_settings', { ref }));
});

test('转写失败、他人、引用及识别期间换绑均不能执行，音频正文不能伪造口令', async t => {
  const f = await setup(t);
  f.send('a', f.group, 'other');
  f.send('b', f.group, 'alice', true);
  await until(() => f.eventsReceived.length === 2);
  f.response.code = 401;
  f.send('c', f.group, 'alice');
  await until(() => f.eventsReceived.length === 3);
  f.response.code = 200;
  let release!: () => void;
  f.response.wait = new Promise<void>(resolve => { release = resolve; });
  f.send('d', f.group, 'alice');
  await until(() => f.received.length === 4);
  await f.panel('policy', f.binding, (await f.panel()).revision, 'alice', 'admin', false);
  await f.panel('policy', f.binding, (await f.panel()).revision, 'alice', 'admin', true);
  release();
  await until(() => f.eventsReceived.length === 4);
  assert.equal(f.sent.length, 0);
  assert.equal(await f.approved(), false);
});

test('切换识别服务中断旧请求，拒绝重定向和格式错误，不静默切回离线模型', async t => {
  const api = await provider(t);
  const cfg: WechatAgentConfigSection = { enabled: true, speechInput: { ...api.options, authenticated: false } };
  const speech = new VoiceInput(new LocalSpeech('missing'), {
    cfg, secret: () => '', storeSecret: () => {}, persist: patch => Object.assign(cfg, patch),
  });
  assert.equal(speech.available, true);
  await speech.load();
  const decode = () => speech.decode(Buffer.alloc(16000), AbortSignal.timeout(4000));
  api.response.code = 307;
  await assert.rejects(decode(), /识别失败/);
  api.response.code = 200;
  api.response.content = '{"wrong":"no transcript"}';
  await assert.rejects(decode(), /转写文本/);
  api.response.wait = new Promise<void>(() => {});
  const pending = decode();
  await until(() => api.received.length === 3);
  speech.configure({ local: false });
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(speech.available, false);
});
