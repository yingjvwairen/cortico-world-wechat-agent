import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import type { AddressInfo } from 'node:net';
import { deflateSync } from 'node:zlib';
import { WebSocketServer, type WebSocket } from 'ws';
import { GroupMembers } from '../src/group-members.ts';
import { Calls } from '../src/calls.ts';
import { NativeClient } from '../src/native.ts';
import { LocalSpeech } from '../src/av.ts';
import { CallPolicy, type PolicyState } from '../src/call-policy.ts';
import { ComputerRequests } from '../src/computer-requests.ts';
import { until } from './fixture.ts';

class MockSpeech extends LocalSpeech {
  text = '你能看到我吗';
  override get available() { return true; }
  override async load() {
    return { createStream: () => ({ acceptWaveform() {} }), decodeAsync: async () => ({ text: this.text }) };
  }
}

const format = { sampleRate: 16000, channels: 1, frameMs: 20 };
const audio = { media: 'audio', generation: 1, format };
const video = { media: 'video', generation: 1, active: true, format: {
  codec: 'h264', mode: 'passthrough', maxWidth: 320, maxHeight: 240, maxFps: 10,
} };

async function setup(t: TestContext, incoming: boolean, group = false, enabled = true) {
  const commands: string[] = [];
  const outgoing: Array<{ target:unknown; callType:string; cameraEnabled:boolean }> = [];
  const events: string[] = [];
  const packets: Buffer[] = [];
  const offer = { callId: 'call-1', kind: 'direct', callType: 'voice', revision: 1, callerId: 'alice' };
  const snapshot = {
    capabilities: { directAudio: true, directVideo: true, conferenceCreate: true, conferenceJoin: true, conferenceAudio: true, conferenceVideo: true },
    conferenceInvitations: group ? [{ invitationId: 'invite-a', groupId: 'room@chatroom', revision: 3, callerId: 'alice' }] : [],
    availability: { busy: false, ownedByThisClient: false },
    audioFormat: format, currentCall: null, currentOffer: incoming && !group ? offer : null,
    videoCapabilities: { sendCodecs: ['h264'], receiveCodecs: ['h264'] },
  };
  const server = createServer((req, res) => {
    if (req.url?.includes('/members?')) {
      return res.end(JSON.stringify({items:['alice','member','owner'].map(username => ({username}))}));
    }
    res.end(JSON.stringify(snapshot));
  });
  const ws = new WebSocketServer({ server });
  let upstream: WebSocket | undefined;
  let control: WebSocket | undefined;
  ws.on('connection', (socket, req) => {
    const url = req.url!;
    if (url.includes('role=overlay')) {
      const header = Buffer.alloc(32);
      header.writeUInt32LE(2, 16);
      header.writeUInt32LE(2, 20);
      socket.send(Buffer.concat([header, deflateSync(Buffer.alloc(16, 255))]));
      return;
    }
    const send = (data: object) => socket.send(JSON.stringify(data));
    socket.on('message', (data, binary) => {
      if (binary) { packets.push(Buffer.from(data as Buffer)); return; }
      const command = JSON.parse(data.toString());
      commands.push(command.type);
      if (command.type === 'call.dial') outgoing.push(command);
      if (command.type === 'call.hello') {
        control = socket;
        return send({ ...snapshot, type: 'hello', protocolVersion: 4, clientId: 'client' });
      }
      if (command.type === 'media.attach') {
        upstream = socket;
        assert.equal(command.ownerToken, 'fixture');
        return send({ type: 'media.ready', protocolVersion: 4, sendTracks: [
          { ...audio, id: 1, direction: 'send' }, ...(!incoming ? [{ ...video, id: 3, direction: 'send' }] : []),
        ], receiveTracks: [{ ...audio, id: 2, direction: 'receive', ...(group && { participantId: 'p1' }) },
          ...(!incoming ? [{ ...video, id: 4, direction: 'receive' }] : [])] });
      }
      if (command.type === 'track.start') return;
      const establish = ['call.dial', 'call.answer', 'call.join'].includes(command.type);
      if (command.type === 'call.join') {
        assert.equal(command.invitationId, 'invite-a');
        assert.equal(command.invitationRevision, 3);
        assert.equal(command.cameraEnabled, !incoming);
      }
      send({ type: 'command.result', requestId: command.requestId, status: 'accepted', code: null,
        ownerToken: establish ? 'fixture' : null, callId: establish ? 'call-1' : null });
      if (establish) send({ type: 'call.state', call: { callId: 'call-1', kind: group ? 'conference' : 'direct', revision: 2,
        ...(group && { groupId: 'room@chatroom' }),
        direction: command.type === 'call.dial' ? 'outgoing' : 'incoming', callType: incoming ? 'voice' : 'video',
        state: 'connected', ownedByThisClient: true } });
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  let authorized = true;
  const speech = new MockSpeech('.');
  const notices: string[] = [];
  let state: PolicyState = { version: 2, revision: '0', pending: [],
    rules: [{ id: 'alice', voice: true, video: true, adminGrant: {id: 'a', since: 1} }] };
  const policy = new CallPolicy(() => [
    { id: 'alice', name: '青禾', kind: 'direct' },
    { id: 'other', name: '小岚', kind: 'direct' },
    { id: 'room@chatroom', name: '读书会', kind: 'group' },
  ], () => state, next => { state = next; });
  const computer = new ComputerRequests(policy);
  const manager = new Calls(new NativeClient(port, 'fixture'), 'fixture', () =>
    authorized ? [{ id: group ? 'room@chatroom' : 'alice', name: '小鱼', kind: group ? 'group' : 'direct',
      voice: enabled && incoming, video: enabled && !incoming }] : [], {
    async pushEvent(e) {
      events.push(e.text);
      computer.settle([{ type: e.type, ts: e.ts, source: e.source, text: e.text, cursor: events.length,
        origin: 'external', meta: e.meta }], 'delivered');
      return { cursor: events.length, source: e.source, ts: e.ts, type: e.type, text: e.text, origin: 'external' };
    },
  }, speech, port, (peer, sender) => policy.identify(peer, sender), async (peer, sender, text, started) => {
    const result = policy.fromChat(peer, sender, text, new Date(started).toISOString(), true);
    if (result) notices.push(result);
    return !!result;
  }, computer, undefined, new GroupMembers(new NativeClient(port, 'fixture'), 'fixture', 'owner'));
  t.after(async () => {
    await manager.stop();
    for (const socket of ws.clients) socket.terminate();
    ws.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  return { manager, packets, events, outgoing, commands, snapshot, speech, notices, policy, computer, send: (data: Buffer) => upstream!.send(data),
    member: (revision: number, contactId: string, membership: string, participantId = 'p1') =>
      control!.send(JSON.stringify({ type: 'participant.updated', callId: 'call-1', revision,
        participant: { contactId, participantId, membership } })),
    revoke: async () => { authorized = false; await manager.recheck(); } };
}

test('微信语音来电由面板接听，收音、分句、向 Coo 投递、语音回复和挂断走真实 WebSocket', async t => {
  const f = await setup(t, true);
  await f.manager.poll();
  assert.equal(f.manager.snapshot().incoming?.name, '小鱼');
  await assert.rejects(f.manager.invoke('answer', ['stale']));
  await assert.rejects(f.manager.invoke('dial', ['alice', 'video']));
  await f.manager.invoke('answer', [f.manager.snapshot().incoming!.id]);
  await until(() => f.manager.snapshot().active?.phase === 'connected');
  const callRef = f.manager.snapshot().active!.ref;
  const command = f.manager.tool('wechatagent_say', { callRef, text: '你好' }, AbortSignal.timeout(10000));
  await until(() => f.packets.some(p => p[5] === 1));
  await command;
  const pcm = f.packets.find(p => p[5] === 1)!;
  assert.equal(pcm.toString('ascii', 0, 4), 'WXCM');
  const fake = Buffer.from(pcm);
  fake.writeUInt32BE(2, 8);
  for (let i = 1; i <= 9; i++) {
    fake.writeBigUInt64BE(BigInt(i), 16);
    fake.fill(i <= 3 ? 8 : 0, 36);
    f.send(fake);
  }
  await until(() => f.events.some(e => e.includes('你能看到我吗')));
  const spoken = JSON.parse(f.events.find(e => e.includes('你能看到我吗'))!);
  assert.equal(spoken.管理员账号, '青禾');
  assert.equal((await f.computer.manager(spoken.发言编号, AbortSignal.timeout(1000))).actor.id, 'alice');
  await assert.rejects(f.computer.manager(callRef, AbortSignal.timeout(1000)));
  assert.equal(spoken.可核验电脑操作, true);
  assert.match(await f.computer.verify(spoken.发言编号, AbortSignal.timeout(1000)), /管理员/);
  await f.manager.invoke('end', [callRef]);
  await assert.rejects(f.computer.verify(spoken.发言编号, AbortSignal.timeout(1000)));
  await assert.rejects(f.computer.manager(spoken.发言编号, AbortSignal.timeout(1000)));
  assert.ok(f.commands.includes('call.hangup'));
  assert.equal(f.manager.snapshot().active, null);
  await assert.rejects(f.manager.tool('wechatagent_say', { callRef, text: '再见' }, AbortSignal.timeout(500)));
});

for (const kind of ['voice', 'video']) {
  test(kind + ' 群通话按独立音轨识别成员，邀请人不能代替说话人，离开即撤销', async t => {
    const f = await setup(t, kind === 'voice', true);
    await f.manager.poll();
    const ref = f.manager.snapshot().incoming!.id;
    await f.manager.tool('wechatagent_invitation', { ref, action: 'join', kind }, AbortSignal.timeout(7500));
    await until(() => f.manager.snapshot().active?.phase === 'connected');
    let seq = 0;
    const say = async (consumed = false) => {
      const offset = f.events.length;
      const before = f.notices.length;
      for (let i = 0; i < 9; i++) {
        const buf = Buffer.alloc(36 + 3200);
        buf.write('WXCM');
        buf[4] = 3;
        buf[5] = 1;
        buf.writeUInt32BE(2, 8);
        buf.writeUInt32BE(1, 12);
        buf.writeBigUInt64BE(BigInt(++seq), 16);
        buf.writeBigUInt64BE(BigInt(seq * 100000), 24);
        buf.writeUInt32BE(3200, 32);
        if (i < 3) buf.fill(8, 36);
        f.send(buf);
      }
      if (consumed) {
        await until(() => f.notices.length > before);
        assert.equal(f.events.length, offset);
        return;
      }
      await until(() => f.events.slice(offset).some(e => e.includes(f.speech.text)));
      return JSON.parse(f.events.slice(offset).find(e => e.includes(f.speech.text))!);
    };
    assert.equal((await say()).可申请名单变更, false);
    f.member(3, 'alice', 'joined');
    await delay(60);
    const spoken = await say();
    assert.equal(spoken.发言人, 'alice');
    assert.equal(spoken.管理员账号, '青禾');
    assert.equal(spoken.可核验电脑操作, true);
    assert.equal((await f.computer.manager(spoken.发言编号, AbortSignal.timeout(1000))).actor.id, 'alice');
    f.speech.text = '把小岚设为管理员。';
    const appoint = await say();
    const owner = await f.computer.manager(appoint.发言编号, AbortSignal.timeout(1000));
    owner.consume();
    f.policy.manage(owner.actor, owner.origin, 'apply', {chat:'小岚',admin:true});
    assert.equal(f.policy.peers().find(p => p.id === 'other')?.admin, true);
    const proposal = f.policy.propose({ chat: '读书会', video: true });
    const code = /同意 (\d{8})/.exec(proposal.message!)![1];
    f.speech.text = '同意，' + code + '。';
    await say(true);
    assert.equal(f.policy.peers().find(p => p.kind === 'group')?.video, true);
    f.member(4, 'alice', 'left');
    await delay(100);
    await assert.rejects(f.computer.manager(spoken.发言编号, AbortSignal.timeout(1000)));
    await assert.rejects(f.computer.verify(spoken.发言编号, AbortSignal.timeout(1000)));
    f.policy.update(f.policy.snapshot().revision, 'other', 'admin', false);
    f.member(5, 'other', 'joined');
    await delay(60);
    f.speech.text = '撤销小岚的管理员资格。';
    const other = await say();
    assert.equal(f.policy.peers().find(p => p.id === 'other')?.admin, false);
    assert.equal(other.发言人, 'other');
    assert.equal(other.可申请名单变更, false);
    assert.equal(other.可核验电脑操作, undefined);
    f.policy.update(f.policy.snapshot().revision, 'other', 'computer', true);
    f.speech.text = '请帮我打开记事本';
    const delegated = await say();
    assert.equal(delegated.可申请名单变更, false);
    assert.equal(delegated.可核验电脑操作, true);
    await assert.rejects(f.computer.manager(delegated.发言编号, AbortSignal.timeout(1000)));
    assert.match(await f.computer.verify(delegated.发言编号, AbortSignal.timeout(1000)), /获电脑授权/);
    f.policy.update(f.policy.snapshot().revision, 'other', 'computer', false);
    await assert.rejects(f.computer.verify(delegated.发言编号, AbortSignal.timeout(1000)));
  });
}

test('群视频须单独授权群。新成员加入不打断已有画面权限，撤销后收回，测试不采集桌面', async t => {
  const f = await setup(t, false, true);
  await f.manager.poll();
  const signal = AbortSignal.timeout(7000);
  await f.manager.tool('wechatagent_invitation', {
    ref: f.manager.snapshot().incoming!.id, action: 'join', kind: 'video',
  }, signal);
  await until(() => f.manager.snapshot().active?.phase === 'connected');
  const ref = f.manager.snapshot().active!.ref;
  const group = 'room@chatroom';
  f.member(3, 'alice', 'joined');
  await delay(40);
  const prepare = () => f.manager.prepareShare(ref, 'desktop', group, 'alice', undefined, () => true);
  await assert.rejects(prepare());
  await assert.rejects(f.manager.invoke('allow', [ref, true, '']));
  f.policy.update(f.policy.snapshot().revision, group, 'computer', true);
  const share = await prepare();
  assert.match(share.description, /后来加入/);
  share.enable();
  assert.equal(share.valid(), false);
  assert.ok(f.manager.snapshot().active?.scene?.available.includes('desktop'));
  f.member(4, 'new-member', 'joined', 'p2');
  f.member(5, 'alice', 'left');
  await delay(70);
  assert.ok(f.manager.snapshot().active?.scene?.available.includes('desktop'));
  assert.deepEqual(f.manager.snapshot().active?.scene?.layers.map(layer => layer.source), ['pet']);
  f.policy.update(f.policy.snapshot().revision, group, 'computer', false);
  await f.manager.recheck();
  assert.deepEqual(f.manager.snapshot().active?.scene?.available, ['pet']);
});

test('语音和视频均未开放时，群邀请不唤醒模型，也不能主动拨号', async t => {
  const f = await setup(t, true, true, false);
  await f.manager.poll();
  assert.equal(f.manager.snapshot().incoming, null);
  assert.deepEqual(f.events, []);
  await assert.rejects(f.manager.invoke('dial', ['room@chatroom', 'voice']));
  assert.deepEqual(f.commands, []);
});

for (const variant of ['好友语音', '群语音', '群视频']) {
  test(variant + ' · 模型凭一次邀请参加、离开，不能复用邀请或发起额外呼叫', async t => {
    const f = await setup(t, variant !== '群视频', variant !== '好友语音', true);
    await f.manager.poll();
    await f.manager.poll();
    assert.equal(f.events.length, 1);
    const ref = JSON.parse(f.events[0]).邀请编号;
    assert.ok(ref);
    const signal = AbortSignal.timeout(7500);
    await f.manager.tool('wechatagent_invitation', { ref, action: 'join', kind: variant === '群视频' ? 'video' : 'voice' }, signal);
    await until(() => f.manager.snapshot().active?.phase === 'connected');
    assert.ok(f.commands.includes(variant === '好友语音' ? 'call.answer' : 'call.join'));
    assert.ok(!f.commands.includes('call.dial'));
    await f.manager.tool('wechatagent_invitation', { ref: f.manager.snapshot().active!.ref, action: 'leave' }, signal);
    await assert.rejects(f.manager.tool('wechatagent_invitation', { ref, action: 'join' }, signal));
    assert.equal(f.manager.snapshot().active, null);
  });
}

test('群邀请可被忽略，群或版本变更后的旧邀请不会导致误接', async t => {
  const f = await setup(t, true, true, true);
  await f.manager.poll();
  const ref = f.manager.snapshot().incoming!.id;
  f.snapshot.conferenceInvitations[0].revision++;
  await assert.rejects(f.manager.tool('wechatagent_invitation', { ref, action: 'join' }, AbortSignal.timeout(3000)));
  assert.ok(!f.commands.includes('call.join'));
  await f.manager.poll();
  await f.manager.tool('wechatagent_invitation', { ref: f.manager.snapshot().incoming!.id, action: 'ignore' }, AbortSignal.timeout(3000));
  await f.manager.poll();
  assert.equal(f.manager.snapshot().incoming, null);
});

test('视频拨出、桌宠画面编码、模型取景、接收远端视频、授权撤销', async t => {
  const f = await setup(t, false);
  await assert.rejects(f.manager.invoke('dial', ['unapproved', 'video']));
  await f.manager.invoke('dial', ['alice', 'video']);
  await until(() => f.manager.snapshot().active?.phase === 'connected');
  const callRef = f.manager.snapshot().active!.ref;
  const signal = AbortSignal.timeout(15000);
  assert.equal(f.manager.videoRefFor('alice', Date.now()), callRef);
  assert.equal(f.manager.videoRefFor('alice', Date.now() - 60000), undefined);
  assert.equal(f.manager.videoRefFor('other', Date.now()), undefined);
  await assert.rejects(f.manager.tool('wechatagent_scene', { callRef, layers: [{ source: 'camera' }] }, signal));
  await assert.rejects(f.manager.tool('wechatagent_scene', { callRef, layers: [{ source: 'desktop' }] }, signal));
  await f.manager.tool('wechatagent_scene', { callRef, layers: [{ source: 'pet', rect: [0, 0, 0.5, 0.5] }] }, signal);
  await until(() => f.packets.filter(p => p[5] === 3).length > 20, 7000);
  for (const packet of f.packets.filter(p => p[5] === 3)) {
    const simulatedRemote = Buffer.from(packet);
    simulatedRemote.writeUInt32BE(4, 8);
    f.send(simulatedRemote);
    await delay(20);
  }
  await until(() => Boolean(f.manager.snapshot().active?.hasFrame));
  for (const view of ['peer', 'outgoing']) {
    const result = await f.manager.tool('wechatagent_look', { callRef, view }, signal);
    assert.ok(typeof result !== 'string' && result.blobs[0].bytes.readUInt16BE(0) === 0xffd8);
  }
  await f.revoke();
  assert.equal(f.manager.snapshot().active, null);
  assert.equal(f.manager.videoRefFor('alice', Date.now()), undefined);
  assert.ok(f.commands.includes('call.hangup'));
});

for (const type of ['voice', 'video'] as const) {
  test('主动发起群' + type + '通过指定成员创建会议，无需来电邀请', async t => {
    const f = await setup(t, type === 'voice', true);
    f.snapshot.conferenceInvitations = [];
    f.snapshot.capabilities.conferenceJoin = false;
    await f.manager.poll();
    await assert.rejects(f.manager.dial('room@chatroom', type, []));
    await assert.rejects(f.manager.dial('room@chatroom', type, ['owner']));
    await assert.rejects(f.manager.dial('room@chatroom', type, ['left']));
    assert.equal(f.outgoing.length, 0);
    await f.manager.invoke('dial', ['room@chatroom', type, 'binding', ['alice','member']]);
    await until(() => f.manager.snapshot().active?.phase === 'connected');
    assert.equal(f.outgoing.length, 1);
    assert.deepEqual(f.outgoing[0].target, { kind:'conference', groupId:'room@chatroom', invitees:['alice','member'] });
    assert.equal(f.outgoing[0].callType, type);
    assert.equal(f.outgoing[0].cameraEnabled, type === 'video');
    assert.ok(!f.commands.includes('call.join'));
    await assert.rejects(f.manager.dial('room@chatroom', type, ['member']));
    await f.manager.end();
    assert.equal(f.manager.snapshot().active, null);
    assert.ok(f.commands.includes('call.hangup'));
  });
}

test('可加入群通话不代表可以创建，关闭对应类型或准备时撤权均不发起', async t => {
  const f = await setup(t, false, true);
  f.snapshot.conferenceInvitations = [];
  f.snapshot.capabilities.conferenceCreate = false;
  await assert.rejects(f.manager.dial('room@chatroom', 'video', ['alice']), /通话能力/);
  f.snapshot.capabilities.conferenceCreate = true;
  await assert.rejects(f.manager.dial('room@chatroom', 'voice', ['alice']), /已关闭/);
  await assert.rejects(f.manager.dial('room@chatroom', 'video', ['alice'], () => { throw new Error('授权已撤销'); }), /撤销/);
  assert.equal(f.outgoing.length, 0);
});
