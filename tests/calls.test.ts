import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import type { AddressInfo } from 'node:net';
import { deflateSync } from 'node:zlib';
import { WebSocketServer, type WebSocket } from 'ws';
import { GroupMembers } from '../src/group-members.ts';
import type { SceneInputs } from '../src/video.ts';
import { Calls } from '../src/calls.ts';
import { NativeClient } from '../src/native.ts';
import { LocalSpeech } from '../src/av.ts';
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

async function setup(t: TestContext, incoming: boolean, group = false, sources?:SceneInputs) {
  const commands: string[] = [];
  const traffic: Array<Record<string,unknown>> = [];
  const outgoing: Array<{ target:unknown; callType:string; cameraEnabled:boolean }> = [];
  const events: string[] = [];
  const packets: Buffer[] = [];
  const offer = { callId: 'call-1', kind: 'direct', callType: 'voice', revision: 1, callerId: 'alice' };
  const snapshot = {
    capabilities: { directAudio: true, directVideo: true, conferenceCreate: true, conferenceInvite:true, conferenceJoin: true, conferenceAudio: true, conferenceVideo: true },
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
      traffic.push(command);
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
      if (command.type === 'track.start' || command.type === 'video.request_keyframe') return;
      const establish = ['call.dial', 'call.answer', 'call.join'].includes(command.type);
      if (command.type === 'call.join') {
        assert.equal(command.invitationId, 'invite-a');
        assert.equal(command.invitationRevision, 3);
        assert.equal(command.cameraEnabled, !incoming);
      }
      send({ type: 'command.result', requestId: command.requestId, status: 'accepted', code: null,
        ownerToken: establish ? 'fixture' : null, callId: establish ? 'call-1' : null });
      if (command.type==='call.invite') send({ type:'call.invitation_result', callId:'call-1',requestId:command.requestId,
        results:command.contactIds.map((id:string)=>({contactId:id,status:'submitted',verificationRequired:false})) });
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
  const manager = new Calls(new NativeClient(port, 'fixture'), 'fixture', () =>
    authorized ? [{id:group?'room@chatroom':'alice',name:'小鱼',kind:group?'group':'direct'}] : [], {
    async pushEvent(e) {
      events.push(e.text);
      return { cursor: events.length, source: e.source, ts: e.ts, type: e.type, text: e.text, origin: 'external' };
    },
  }, speech, port, (peer,sender)=>({
    会话编号:peer.kind==='group'?'room':'alice-chat',
    已接入好友:peer.kind==='group' && sender==='alice'?'青禾':undefined,
  }), new GroupMembers(new NativeClient(port, 'fixture'), 'fixture', 'owner'), sources ?? {
    cameras:async()=>[],windows:async()=>[],
    feed(){throw new Error('隔离测试不允许启动真实画面采集');},
  });
  t.after(async () => {
    await manager.stop();
    for (const socket of ws.clients) socket.terminate();
    ws.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  return { manager, packets, events, traffic, outgoing, commands, snapshot, speech, send: (data: Buffer) => upstream!.send(data),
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
  assert.equal(spoken.wechatId,'alice');
  assert.equal(spoken.会话编号,'alice-chat');
  assert.equal(spoken.通话编号,callRef);
  await f.manager.invoke('end', [callRef]);
  assert.ok(f.commands.includes('call.hangup'));
  assert.equal(f.manager.snapshot().active, null);
  await assert.rejects(f.manager.tool('wechatagent_say', { callRef, text: '再见' }, AbortSignal.timeout(500)));
});

for (const kind of ['voice', 'video']) {
  test(kind + ' 群通话按独立音轨识别成员，邀请人不能代替说话人，更换成员后更新身份', async t => {
    const f = await setup(t, kind === 'voice', true);
    await f.manager.poll();
    const ref = f.manager.snapshot().incoming!.id;
    await f.manager.tool('wechatagent_invitation', { ref, action: 'join', kind }, AbortSignal.timeout(7500));
    await until(() => f.manager.snapshot().active?.phase === 'connected');
    let seq = 0;
    const say = async () => {
      const offset = f.events.length;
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
      await until(() => f.events.slice(offset).some(e => e.includes(f.speech.text)));
      return JSON.parse(f.events.slice(offset).find(e => e.includes(f.speech.text))!);
    };
    const unknown=await say();
    assert.equal(unknown.wechatId,null);
    assert.equal(unknown.已接入好友,undefined);
    f.member(3, 'alice', 'joined');
    await delay(60);
    const spoken = await say();
    assert.equal(spoken.wechatId, 'alice');
    assert.equal(spoken.已接入好友,'青禾');
    assert.equal(spoken.会话编号,'room');
    f.speech.text='同意 12345678';
    assert.equal((await say()).转写,f.speech.text);
    f.member(4, 'alice', 'left');
    await delay(100);
    f.member(5, 'other', 'joined');
    await delay(60);
    f.speech.text = '撤销小岚的管理员资格。';
    const other = await say();
    assert.equal(other.wechatId,'other');
    assert.equal(other.已接入好友,undefined);
    assert.equal(other.会话编号,'room');
  });
}

test('未登记语音或视频偏好的群也会收到邀请事件，由模型决定是否加入', async t=>{
  const f = await setup(t,true,true);
  await f.manager.poll();
  assert.equal(f.events.length,1);
  const info=JSON.parse(f.events[0]);
  assert.equal(info.会话编号,'room');
  assert.equal(info.inviterWechatId,'alice');
  assert.equal(info.wechatId,undefined);
  assert.equal(f.manager.snapshot().active,null);
  assert.deepEqual(f.commands,[]);
  await f.manager.tool('wechatagent_invitation',{action:'ignore',ref:info.邀请编号},AbortSignal.timeout(500));
  assert.equal(f.manager.snapshot().incoming,null);
});

for (const variant of ['好友语音', '群语音', '群视频']) {
  test(variant + ' · 模型凭一次邀请参加、离开，不能复用邀请或发起额外呼叫', async t => {
    const f = await setup(t, variant !== '群视频', variant !== '好友语音');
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
  const f = await setup(t, true, true);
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
  await assert.rejects(f.manager.tool('wechatagent_scene', { callRef, layers: [{ source: 'window:9:991' }] }, signal));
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

test('可加入群通话不代表可以创建，缺少底层能力或准备中取消均不发起', async t => {
  const f = await setup(t, false, true);
  f.snapshot.conferenceInvitations = [];
  f.snapshot.capabilities.conferenceCreate = false;
  await assert.rejects(f.manager.dial('room@chatroom', 'video', ['alice']), /通话能力/);
  await assert.rejects(f.manager.dial('room@chatroom', 'voice', ['alice']), /通话能力/);
  f.snapshot.capabilities.conferenceCreate = true;
  await assert.rejects(f.manager.dial('room@chatroom', 'video', ['alice'], () => { throw new Error('授权已撤销'); }), /撤销/);
  assert.equal(f.outgoing.length, 0);
});

test('群通话中途追加邀请，只有本群未参与者可加入，模型与面板共享已邀状态', async t=>{
  const f=await setup(t,true,true);
  await f.manager.poll();
  const signal=AbortSignal.timeout(7000);
  await f.manager.invoke('answer',[f.manager.snapshot().incoming!.id]);
  await until(()=>f.manager.snapshot().active?.phase==='connected');
  const callRef=f.manager.snapshot().active!.ref;
  const control=(action:string,options={})=>f.manager.tool('wechatagent_call',{action,callRef,...options},signal);
  f.member(3,'alice','joined');
  await until(()=>f.manager.snapshot().active?.unavailable.includes('alice')===true);
  assert.equal(JSON.parse(String(await control('members'))).members[0].id,'member');
  assert.equal(JSON.parse(String(await control('members',{wechatId:'member'}))).members[0].id,'member');
  assert.deepEqual(JSON.parse(String(await control('members',{wechatId:'mem'}))).members,[]);
  await assert.rejects(control('invite',{invitees:['alice']}));
  await assert.rejects(control('invite',{invitees:['not-here']}));
  await control('invite',{invitees:['member']});
  assert.deepEqual(f.traffic.find(c=>c.type==='call.invite')?.contactIds,['member']);
  await assert.rejects(f.manager.invoke('invite',[callRef,['member']]));
  assert.equal(f.traffic.filter(c=>c.type==='call.invite').length,1);
  await control('mute',{enabled:true});
  assert.equal(JSON.parse(String(await control('status'))).current.invitationResults.member,'submitted');
  assert.ok(f.manager.snapshot().active?.mute);
  await assert.rejects(control('video',{enabled:true}));
  await control('mute',{enabled:false});
  await f.manager.invoke('end',[callRef]);
  await assert.rejects(control('invite',{invitees:['member']}));
});

test('视频通话可独立控制进出画面，不会开启设备授权，通话结束后旧编号失效', async t=>{
  const f=await setup(t,false);
  await f.manager.invoke('dial',['alice','video']);
  await until(()=>f.manager.snapshot().active?.phase==='connected');
  const callRef=f.manager.snapshot().active!.ref;
  const control=(action:string,options={})=>f.manager.tool('wechatagent_call',{action,callRef,...options},AbortSignal.timeout(5000));
  await control('video',{enabled:false});
  assert.equal(f.manager.snapshot().active?.videoOn,false);
  await f.manager.invoke('video',[callRef,true]);
  assert.equal(f.manager.snapshot().active?.videoOn,true);
  await control('watch',{enabled:false});
  await assert.rejects(control('watch',{enabled:true,trackId:27}));
  await control('watch',{enabled:true,trackId:4});
  const current=JSON.parse(String(await control('status'))).current;
  assert.equal(current.tracks[0].watching,true);
  await until(() => f.commands.includes('video.request_keyframe'));
  assert.deepEqual(f.traffic.filter(m=>m.type==='call.camera').map(c=>c.enabled),[false,true]);
  assert.deepEqual(f.traffic.filter(m=>m.type==='call.watch').map(c=>c.enabled),[false,true]);
  assert.equal(f.manager.snapshot().active?.camera,'');
  await assert.rejects(control('invite',{invitees:['member']}));
  await f.manager.end();
  await assert.rejects(control('video',{enabled:true}));
});

test('模型可明确拒接好友来电，不会接听或建立媒体',async t=>{
  const f=await setup(t,true);
  await f.manager.poll();
  await f.manager.tool('wechatagent_invitation',{action:'reject',ref:f.manager.snapshot().incoming!.id},AbortSignal.timeout(3000));
  assert.ok(f.commands.includes('call.reject'));
  assert.ok(!f.commands.includes('call.answer') && !f.commands.includes('media.attach'));
});

test('自主判断仅在实际视频会话按所选图层启动来源，查询无采集；停止、挂断与失效引用可清理',async t=>{
  const feeds=new Map<string,string>();
  const sources:SceneInputs={
    cameras:async()=>['测试相机1','测试相机2'],
    windows:async()=>[{source:'window:1:4',title:'模拟窗口'}],
    feed(source,device){ feeds.set(source,device); return {stop(){feeds.delete(source);}}; },
  };
  const f=await setup(t,false,true,sources);
  await f.manager.poll();
  const ref=f.manager.snapshot().incoming!.id;
  const signal=AbortSignal.timeout(9000);
  await f.manager.tool('wechatagent_invitation',{ref,action:'join',kind:'video'},signal);
  await until(()=>f.manager.snapshot().active?.phase==='connected');
  const callRef=f.manager.snapshot().active!.ref;
  const scene=(args:object)=>f.manager.tool('wechatagent_scene',{callRef,...args},signal);
  const info=JSON.parse(String(await scene({})));
  assert.equal(info.devices.length,2);
  assert.equal(info.windows.length,1);
  assert.equal(feeds.size,0);
  await assert.rejects(scene({layers:[{source:'window:9:999'}]}));
  await assert.rejects(scene({layers:[{source:'camera'}],cameraIndex:3}));
  assert.equal(feeds.size,0);
  await scene({layers:[{source:'window:1:4'},{source:'camera'}],cameraIndex:2});
  assert.equal(feeds.get('camera'),'测试相机2');
  assert.deepEqual([...feeds.keys()],['window:1:4','camera']);
  await scene({layers:[{source:'desktop'}]});
  assert.deepEqual([...feeds.keys()],['desktop']);
  await f.manager.invoke('allow',[callRef,false,'']);
  assert.equal(feeds.size,0);
  await scene({layers:[{source:'camera'}]});
  assert.equal(feeds.size,1);
  await f.manager.end();
  assert.equal(feeds.size,0);
  await assert.rejects(scene({layers:[{source:'desktop'}]}));
});

test('未单独接入好友的群成员发言也能识别来源，离开后不冒充在场',async t=>{
  const f=await setup(t,true,true,{cameras:async()=>[],windows:async()=>[],feed(){throw new Error('禁止采集');}});
  await f.manager.poll();
  await f.manager.invoke('answer',[f.manager.snapshot().incoming!.id]);
  await until(()=>f.manager.snapshot().active?.phase==='connected');
  f.member(3,'stranger','joined');
  await until(()=>f.manager.snapshot().active!.unavailable.includes('stranger'));
  for(let i=1;i<=9;i++){
    const packet=Buffer.alloc(36+3200);
    packet.write('WXCM');packet[4]=3;packet[5]=1;
    packet.writeUInt32BE(2,8);packet.writeUInt32BE(1,12);
    packet.writeBigUInt64BE(BigInt(i),16);packet.writeBigUInt64BE(BigInt(i*100000),24);
    packet.writeUInt32BE(3200,32);
    packet.fill(i<=3?8:0,36);
    f.send(packet);
  }
  await until(()=>f.events.some(e=>e.includes('你能看到我吗')));
  const spoken=JSON.parse(f.events.find(e=>e.includes('你能看到我吗'))!);
  assert.equal(spoken.wechatId,'stranger');
  assert.equal(spoken.已接入好友,undefined);
  f.member(4,'stranger','left');
  await until(()=>!f.manager.snapshot().active!.unavailable.includes('stranger'));
});
