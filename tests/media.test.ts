import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture, until } from './fixture.ts';
import { Utterances } from '../src/call-audio.ts';
import { validateLayers, compose, encoder, RemoteVideo } from '../src/video.ts';
import { pcm16, speak, ffmpeg, runBytes, prepareVideo } from '../src/av.ts';
import { normalizeReceipt } from '../src/media.ts';
import { setTimeout as delay } from 'node:timers/promises';

test('群聊接收图片后用同一群的原件回复，好友聊天不能使用这个附件', async t => {
  const f = await fixture(t);
  await f.grant(['alice', 'room@chatroom']);
  f.attachments.set('pic', { data: Buffer.from('group image'), mime: 'image/png', kind: 'image' });
  f.incoming('pic', 'room@chatroom', { type: 3 });
  await until(() => f.received.length === 1);
  const handle = f.received[0].blobs?.[0].handle;
  assert.ok(handle);
  f.incoming('private');
  await until(() => f.received.length === 2);
  await assert.rejects(f.tool('send_media', { kind: 'image', handle, ref: f.ref(1) }));
  await f.tool('send_media', { kind: 'image', handle, ref: f.ref() });
  assert.equal(f.sent[0].body.threadId, 'room@chatroom');
});

test('表情任务只有微信服务器接受并返回消息编号才标记成功', () => {
  const job = { id: 'sticker', accountId: 'test', threadId: 'alice', kind: 'sticker_send', state: 'available' };
  assert.equal(normalizeReceipt(job).state, 'needs_review');
  const result = { serverAcceptance: 'accepted', serverMessageId: '90071992547409931' };
  assert.equal(normalizeReceipt({ ...job, result }).state, 'accepted');
  assert.equal(normalizeReceipt({ ...job, result: { ...result, serverMessageId: '0' } }).state, 'needs_review');
});

test('带音频起始偏移的分片 MP4 在提交前规整时间轴', async () => {
  const signal = AbortSignal.timeout(12000);
  const raw = await runBytes(ffmpeg, ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=320x192:r=12:d=2',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-c:a', 'aac', '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
    '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1'], Buffer.alloc(0), signal);
  assert.ok(raw.includes(Buffer.from('moof')));
  const fixed = await prepareVideo(raw, 'video/mp4', signal);
  assert.ok(!fixed.includes(Buffer.from('moof')));
  assert.equal(await prepareVideo(fixed, 'video/mp4', signal), fixed);
});

for (const [kind, type, mime] of [
  ['image', 3, 'image/png'], ['sticker', 47, 'image/gif'], ['file', 49, 'text/plain'],
  ['video', 43, 'video/mp4'], ['voice', 34, 'audio/wav'],
] as const) {
  test(kind + ' 附件绑定原聊天，回传原件并按同一投递号核实', async t => {
    const f = await fixture(t);
    await f.grant(['alice', 'room@chatroom']);
    const data = Buffer.from('聊天媒体夹具-' + kind);
    f.attachments.set('one', { data, kind, mime });
    f.incoming('one', 'alice', { type, appMessageType: type === 49 ? 6 : undefined });
    await until(() => f.received.length === 1);
    const handle = f.received[0].blobs?.[0].handle;
    assert.ok(handle);
    f.incoming('other', 'room@chatroom');
    await until(() => f.received.length === 2);
    await assert.rejects(f.tool('send_media', { ref: f.ref(1), kind, handle }), /本聊天/);
    const args = { ref: f.ref(), kind, handle };
    f.native.loseResponse = true;
    assert.match(String(await f.tool('send_media', args)), /已接受/);
    assert.match(String(await f.tool('send_media', args)), /已接受/);
    assert.deepEqual(f.uploads, [data]);
    assert.equal(f.sent.length, 1);
    assert.deepEqual(f.sent[0].body, kind === 'sticker'
      ? { threadId: 'alice', kind, source: { kind: 'prepared', preparationId: 'prep' } }
      : { threadId: 'alice', kind, sourceId: 'upload-1' });
  });
}

test('延迟文件就绪只入站一次，不转发校验失败的数据', async t => {
  const f = await fixture(t);
  await f.grant(['alice']);
  f.attachments.set('one', { kind: 'file', data: Buffer.from('内容'), mime: 'text/plain', invalid: true });
  f.incoming('one', 'alice', { type: 49, appMessageType: 74 });
  await delay(50);
  assert.equal(f.received.length, 0);
  f.messages.get('one')!.appMessageType = 6;
  f.push({ threadId: 'alice', messageId: 'one', origin: 'live', change: 'file_upload_completed' }, 'message.updated');
  await until(() => f.received.length === 1);
  assert.equal(f.blobs.size, 0);
  await assert.rejects(f.tool('attachment', { ref: f.ref() }), /不一致/);
  await assert.rejects(f.tool('send_media', { ref: f.ref(), kind: 'file', handle: 'mem:PARTNER.md' }));
  await assert.rejects(f.tool('send_media', { ref: f.ref(), kind: 'file', handle: 'mem:blobs/wechat/../secret' }));
  await assert.rejects(f.tool('send_media', { ref: f.ref(), kind: 'file', name: '../secret', text: '内容' }));
  assert.equal(f.uploads.length, 0);
});

test('微信收藏表情与中文文件名原生发送', async t => {
  const f = await fixture(t);
  await f.grant(['alice']);
  f.incoming('one');
  f.incoming('two');
  await until(() => f.received.length === 2);
  assert.match(String(await f.tool('stickers', { ref: f.ref() })), /高兴/);
  await f.tool('send_media', { ref: f.ref(), kind: 'sticker', stickerId: 'saved' });
  await f.tool('send_media', { ref: f.ref(1), kind: 'file', text: '文档📝', name: '资料.txt' });
  assert.deepEqual(f.sent[0].body.source, { kind: 'saved', stickerId: 'saved' });
  assert.equal(f.uploads[0].toString(), '文档📝');
});

test('通话语音在静音处分句，允许发送途中的插话，关闭后清空残留', async () => {
  let starts = 0;
  const results: Buffer[] = [];
  const vad = new Utterances(() => starts++, frame => results.push(frame));
  const frame = Buffer.alloc(640, 8);
  vad.add(Buffer.alloc(640 * 10));
  vad.add(Buffer.concat(Array(12).fill(frame)));
  vad.add(Buffer.alloc(640 * 27));
  assert.equal(starts, 1);
  assert.equal(results.length, 1);
  vad.add(Buffer.concat(Array(12).fill(frame)));
  vad.stop();
  await delay(650);
  assert.equal(results.length, 1);
});

test('仅组合当前通话授权的来源，支持裁剪、叠加和透明度', () => {
  const allowed = new Set(['pet', 'camera']);
  assert.throws(() => validateLayers([{ source: 'desktop' }], allowed));
  assert.throws(() => validateLayers([{ source: 'camera', crop: [0, 0, 3, 1] }], allowed));
  const layers = validateLayers([{ source: 'camera', crop: [0.5, 0, 0.5, 1] },
    { source: 'pet', rect: [0, 0, 0.5, 0.5] }], allowed);
  const frame = compose(2, 2, new Map([
    ['camera', { width: 2, height: 1, bgra: Buffer.from([11, 1, 1, 255, 120, 0, 0, 255]) }],
    ['pet', { width: 1, height: 1, bgra: Buffer.from([0, 0, 100, 128]) }],
  ]), layers);
  assert.equal(frame[2], 100);
  assert.equal(frame[4], 120);
});

test('本机中文合成输出可用的微信音频', { skip: process.platform !== 'win32' }, async () => {
  const signal = AbortSignal.timeout(15000);
  const wav = await speak('你好，我是星河。', signal);
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.ok((await pcm16(wav, signal)).length > 8000);
});

for (const codec of ['h264', 'h265'] as const) {
  test(codec + ' 本机合成画面经过视频编码后可解码成模型观察帧', async () => {
    const errors: string[] = [];
    const remote = new RemoteVideo(reason => errors.push(reason));
    let keyframes = 0;
    const stream = encoder({ maxWidth: 320, maxHeight: 240, maxFps: 10, mode: 'passthrough', codec }, unit => {
      if (unit.keyframe) keyframes++;
      remote.take({ payload: unit.bytes, codec, keyframe: unit.keyframe, codecConfig: false, flags: 0,
        generation: 1, sequence: 1, trackId: 2, timestampMicros: 0, rotationDegrees: 0 });
    }, reason => errors.push(reason));
    try {
      for (let i = 0; i < 35; i++) {
        stream.child.stdin.write(compose(320, 240, new Map(), []));
        await delay(20);
      }
      await until(() => !!remote.snapshot());
      assert.equal(remote.snapshot()!.readUInt16BE(0), 0xffd8);
      assert.ok(keyframes > 1);
      assert.deepEqual(errors, []);
    } finally {
      stream.stop();
      remote.stop();
    }
  });
}
