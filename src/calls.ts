import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { BlobInput, ToolDef } from 'cortico/core/types.ts';
import type { CallConferenceInvitation, CallOffer, CallSnapshot, CallType, CallView } from './vendor/calls-types.ts';
import { NativeCallError, NativeCallsClient, type NativeCallMediaClient } from './vendor/native-calls.ts';
import { NativeClient, personId, segment, senderKey } from './native.ts';
import type { ChatHost } from './media.ts';
import type { Speech } from './av.ts';
import { memberFilter, memberIds, type GroupMembers } from './group-members.ts';
import { CallAudio } from './call-audio.ts';
import { cameras, RemoteVideo, VideoStage, type SceneInputs } from './video.ts';

const callRef = { type: 'string', description: '微信通话事件中的通话编号' };
const rect = { type: 'array', items: { type: 'number', minimum: 0, maximum: 1 }, minItems: 4, maxItems: 4 };
export const CALL_TOOLS: Omit<ToolDef, 'handler'>[] = [
  {
    name: 'wechatagent_invitation', tags: ['act'],
    description: '决定接听、忽略、明确拒接好友来电、加入群通话，或结束当前通话。使用对应邀请编号或通话编号。群邀请默认语音加入，需要展示画面时才选 video。',
    parameters: { type: 'object', additionalProperties: false, required: ['ref', 'action'],
      properties: { ref: { type: 'string' }, action: { type: 'string', enum: ['join', 'ignore', 'reject', 'leave'] },
        kind: { type: 'string', enum: ['voice', 'video'] } } },
  },
  {
    name: 'wechatagent_call', tags: ['act'],
    description: '通话控制。status 查当前通话和在场成员，members 查本群可邀请成员，invite 邀请本群成员。mute 控制自己是否静音，video 仅控制本次视频的外发画面，watch 控制接收视频。不会授予桌面或设备权限。',
    parameters: { type:'object', additionalProperties:false, required:['action'], properties:{
      callRef, action:{ type:'string',enum:['status','members','invite','mute','video','watch'] },
      invitees:{type:'array',items:{type:'string'},minItems:1,maxItems:100,description:'成员的微信编号，不是通话临时编号。'},
      enabled:{type:'boolean'},trackId:{type:'integer', minimum:1},search:{type:'string'},offset:{type:'integer',minimum:0},
      wechatId:{type:'string',description:'members 按微信账号精确查找。结果的 id 是微信账号标识，参与者编号仅用于本次通话。'},
    }},
  },
  {
    name: 'wechatagent_say', tags: ['speak'], interruptible: true,
    description: '在已接通的微信通话中开口说话。每次讲一小段，听到对方说话时让对方先说。',
    parameters: { type: 'object', additionalProperties: false, required: ['callRef', 'text'],
      properties: { callRef, text: { type: 'string', maxLength: 600 } } },
  },
  {
    name: 'wechatagent_look', tags: ['read', 'snapshot'],
    description: '查看本次视频通话的对方画面或自己的外发画面。读取当前帧。',
    parameters: { type: 'object', additionalProperties: false, required: ['callRef', 'view'],
      properties: { callRef, view: { type: 'string', enum: ['peer', 'outgoing'] },
        participant: { type: 'string', description: '可选，群视频中要观察的成员编号。' } } },
  },
  {
    name: 'wechatagent_scene', tags: ['act'],
    description: '自由编排微信视频图层，按从底到顶的顺序叠加。省略 layers 可查看来源。传 layers 直接选择本次视频画面，cameraIndex 对应摄像头序号。rect 为摆放位置，crop 为取景区域，均用 [左,上,宽,高] 的 0 到 1 比例，默认完整画面。',
    parameters: { type: 'object', additionalProperties: false, required: ['callRef'], properties: {
      callRef, cameraIndex:{type:'integer',minimum:1}, layers: { type: 'array', minItems: 1, maxItems: 6, items: {
        type: 'object', additionalProperties: false, required: ['source'],
        properties: { source: { type: 'string', description: '从本次可用来源中选择，pet 桌宠、desktop 桌面、camera 摄像头或查询到的 window: 编号' }, rect, crop: rect },
      } },
    } },
  },
];

interface Peer { id: string; name: string; kind: string }
interface Invitation {
  ref: string;
  peer: Peer;
  caller: string;
  id: string;
  revision: number;
  kind?: CallType;
  ignored?: boolean;
}
interface Active {
  connectedAt?: number;
  shareRevision?: number;
  ref: string;
  peer: Peer;
  kind: CallType;
  control: NativeCallsClient;
  abort: AbortController;
  id?: string;
  view?: CallView;
  media?: NativeCallMediaClient;
  audio?: CallAudio;
  stage?: VideoStage;
  remote?: RemoteVideo;
  conferenceVideo?: Map<string, RemoteVideo>;
  videoSpeakers?: Map<number, string>;
  phase: string;
  attaching?: boolean;
  mute: boolean;
  videoOn?: boolean;
  watchTrack?: Map<number,boolean>;
  watching?: boolean;
  inviting?: boolean;
  invited?: Set<string>;
  inviteResults?: Map<string, string>;
  peerStatus?: string;
  camera?: string;
  switching?: boolean;
  videoGeneration?: number;
  cameraNames?: string[];
  error?: string;
}

const fresh = () => randomUUID();
const supported = (s: CallSnapshot, type: CallType) => type === 'video' ? s.capabilities.directVideo : s.capabilities.directAudio;
function matches(offer: CallOffer | null, id: string, peer: string) {
  return !!offer && offer.kind === 'direct' && offer.callId === id && offer.callerId === peer;
}

function matchesConference(inv: CallConferenceInvitation, offer: Invitation) {
  return inv.invitationId === offer.id && inv.revision === offer.revision &&
    inv.groupId === offer.peer.id && inv.callerId === offer.caller;
}

export class Calls {
  private active?: Active;
  private invitations: Invitation[] = [];
  private readonly route: string;
  private stopped = false;
  private error = '';
  private readonly signal = new AbortController();
  private pollTask?: Promise<void>;
  private timer?: NodeJS.Timeout;
  private features?: CallSnapshot['capabilities'];

  constructor(private readonly api: NativeClient, private readonly account: string,
    private readonly peers: () => Peer[], private readonly host: ChatHost,
    private readonly speech: Speech, private readonly petPort: number,
    private readonly chatContext: (peer:Peer, sender?:string)=>object,
    private readonly members: GroupMembers,
    private readonly sources?: SceneInputs) {
    this.route = '/accounts/' + segment(account) + '/calls/current';
  }

  start() {
    void this.poll();
    this.timer = setInterval(() => void this.poll(), 2000);
    this.timer.unref();
  }

  async poll() {
    if (this.stopped || this.active || !this.peers().length) return;
    if (this.pollTask) return this.pollTask;
    this.pollTask = this.api.json<CallSnapshot>(this.route, this.signal.signal).then(async snapshot => {
      if (this.stopped || this.active) return;
      this.features = snapshot.capabilities;
      const next: Invitation[] = [];
      const previous = this.invitations;
      const direct = snapshot.currentOffer ?? snapshot.currentPendingOffer;
      const peers = this.peers();
      if (direct?.kind === 'direct') {
        const peer = peers.find(p => p.kind !== 'group' && p.id === direct.callerId);
        if (peer) next.push({ ref: fresh(), peer, caller: direct.callerId, id: direct.callId,
          revision: direct.revision, kind: direct.callType });
      }
      for (const inv of snapshot.conferenceInvitations ?? []) {
        const peer = peers.find(p => p.kind === 'group' && p.id === inv.groupId);
        if (peer) next.push({ ref: fresh(), peer, caller: inv.callerId, id: inv.invitationId, revision: inv.revision });
      }
      this.invitations = next;
      for (const invitation of next) {
        const old = previous.find(i => i.id === invitation.id && i.peer.id === invitation.peer.id &&
          i.caller === invitation.caller && i.kind === invitation.kind);
        if (old) {
          invitation.ref = old.ref;
          invitation.ignored = old.ignored;
          continue;
        }
        await this.emit(invitation.peer, invitation.kind ? '来电' : '群通话邀请', {
          会话: invitation.peer.name, inviterWechatId: personId(invitation.caller) ?? null, 类型: invitation.kind ?? '群语音或视频',
          邀请编号: invitation.ref,
          提示: '结合关系、当前场合和意愿决定是否通过 wechatagent_invitation 参加或忽略。',
        }, undefined, personId(invitation.caller));
      }
    }).catch(() => { this.invitations = []; }).finally(() => { this.pollTask = undefined; });
    return this.pollTask;
  }

  private async emit(peer: Peer, kind: string, data: object, blobs?: BlobInput[], sender?: string) {
    if (this.stopped) return;
    await this.host.pushEvent({
      type: 'wechatagent.call', source: 'wechatagent', origin: 'external',
      senderKey: sender ? senderKey(this.account, sender) : undefined, ts: new Date().toISOString(),
      text: JSON.stringify({ 微信通话: kind, ...this.chatContext(peer,sender), ...data }), blobs,
    }, { trigger: kind === '对方说话' ? 'preempt' : 'debounce' });
  }

  private valid(active: Active) {
    return this.active === active && !this.stopped && !active.abort.signal.aborted &&
      this.peers().some(peer => peer.id === active.peer.id);
  }

  private requireActive(ref: unknown) {
    const active = this.active;
    if (!active || active.ref !== ref || !this.valid(active)) throw new Error('通话已结束或聊天已移除。');
    return active;
  }

  snapshot() {
    const a = this.active;
    const peers = this.peers();
    const invitations = a ? [] : this.invitations.filter(i => !i.ignored && peers.some(p => p.id === i.peer.id))
      .map(i => ({ name: i.peer.name, id: i.ref, kind: i.kind ?? 'group' }));
    return {
      peers, error: a?.error || this.error, speech: this.speech.available,
      voice: this.features?.directAudio, video: this.features?.directVideo,
      conferenceInvite:this.features?.conferenceInvite, conferenceCreate: this.features?.conferenceCreate, conferenceAudio: this.features?.conferenceAudio,
      conferenceVideo: this.features?.conferenceVideo, invitations, incoming: invitations[0] ?? null,
      active: a ? { ref: a.ref, threadId:a.peer.id, group:a.peer.kind==='group', videoOn:a.videoOn, name: a.peer.name, kind: a.kind, phase: a.phase, mute: a.mute,
        unavailable: a.peer.kind === 'group' ? [...new Set([...(a.invited ?? []),
          ...(a.view?.participants ?? []).filter(p => p.membership === 'joined' || p.membership === 'invited').map(p => p.contactId)])] : [],
        scene: a.stage?.describe(), camera: a.camera || '', hasFrame: !!a.remote?.snapshot() ||
          !!a.conferenceVideo && [...a.conferenceVideo.values()].some(decoder => !!decoder.snapshot()) } : null,
    };
  }

  async invoke(method: string, args: unknown[]) {
    if (method === 'state') {
      if (!this.features) await this.poll();
    } else if (method === 'dial') {
      if (args[1] !== 'voice' && args[1] !== 'video') throw new Error('请选择语音或视频。');
      await this.dial(String(args[0]), args[1], args[3]);
    } else if (method === 'answer' || method === 'reject') {
      const offer = this.invitation(args[0]);
      if (!offer.kind && method === 'reject') offer.ignored = true;
      else await this.begin(offer.peer.id, offer.kind ?? (args[1] === 'video' ? 'video' : 'voice'),
        offer, method === 'reject');
    } else {
      const a = this.requireActive(args[0]);
      if (method === 'end') await this.end();
      else if (method === 'invite') await this.invite(a,args[1],a.abort.signal);
      else if (method === 'video') await this.control(a,{action:'video',enabled:args[1]},a.abort.signal);
      else if (method === 'mute' && a.id && typeof args[1] === 'boolean') {
        if (args[1]) a.audio?.silence();
        await a.control.setMute(fresh(), a.id, args[1]);
        a.mute = args[1];
      } else if (method === 'cameras' && a.stage) {
        a.cameraNames = await cameras();
        return a.cameraNames;
      } else if (method === 'allow' && a.stage && typeof args[1] === 'boolean' && typeof args[2] === 'string') {
        const camera = args[2];
        if (camera && camera !== a.camera && !a.cameraNames?.includes(camera)) throw new Error('请选择本机摄像头。');
        a.shareRevision = (a.shareRevision ?? 0) + 1;
        a.camera = camera;
        const revoked = a.stage.grant(args[1], camera);
        if (revoked) await this.resetVideo(a);
        await this.notice(a, '画面授权变化');
      } else if (method === 'show' && a.stage) {
        await this.changeScene(a, [{ source: args[1] }]);
      } else if (method === 'preview' && a.stage) {
        const jpg = await a.stage.preview(a.abort.signal);
        return { jpeg: jpg.toString('base64') };
      } else throw new Error('当前通话无法执行此操作。');
    }
    return this.snapshot();
  }

  private async notice(a: Active, kind: string, extra: object = {}, blobs?: BlobInput[], sender?: string) {
    if (!this.valid(a)) return;
    await this.emit(a.peer, kind, { 会话: a.peer.name, 群通话: a.peer.kind === 'group', 类型: a.kind,
      通话编号: a.ref, 画面: a.stage?.describe(), ...extra }, blobs, sender);
  }

  private invitation(ref: unknown) {
    const item = this.invitations.find(inv => !inv.ignored && inv.ref === ref);
    if (!item || !this.peers().some(peer => peer.id === item.peer.id)) {
      throw new Error('邀请已失效或聊天已移除。');
    }
    return item;
  }

  async dial(peerId: string, kind: CallType, invitees?: unknown, beforeDial?: () => void) {
    const peer = this.peers().find(p => p.id === peerId);
    if (!peer) throw new Error('请选择已接入且允许回复的好友或群聊。');
    if (kind !== 'voice' && kind !== 'video') throw new Error('请选择语音或视频。');
    if (peer.kind !== 'group' && invitees !== undefined) throw new Error('私聊通话不能再指定群成员。');
    const targets = peer.kind === 'group' ? memberIds(invitees, 100) : undefined;
    return this.begin(peerId, kind, undefined, false, targets, beforeDial);
  }

  private async begin(peerId: string, kind: CallType, offer?: Invitation, reject = false,
    invitees?: string[], beforeDial?: () => void) {
    const peer = this.peers().find(p => p.id === peerId);
    if (!peer || this.active || this.stopped) throw new Error('请先选择已允许回复的聊天，或结束当前通话。');
    const group = peer.kind === 'group';
    if (group && !offer && (!invitees || !this.members)) throw new Error('请选择本群受邀成员。');
    const offerId = group ? undefined : offer?.id;
    const control = this.api.calls(this.account);
    const a: Active = {
      peer, control, kind, ref: fresh(), abort: new AbortController(), phase: 'starting', mute: false,
    };
    this.active = a;
    this.error = '';
    try {
      const hello = await control.connect();
      this.requireActive(a.ref);
      if (!offer && (hello.availability?.busy || hello.currentCall || hello.currentOffer || hello.currentPendingOffer)) {
        throw new Error('微信已有通话或来电，请先处理。');
      }
      const caps = hello.capabilities;
      this.features = caps;
      const capable = group ? (offer ? caps.conferenceJoin : caps.conferenceCreate) && caps.conferenceAudio &&
        (kind === 'voice' || caps.conferenceVideo) : supported(hello, kind);
      if (!capable) throw new Error('微信当前没有提供所选通话能力。');
      const party = group && offer ? hello.conferenceInvitations.find(i => matchesConference(i, offer)) : undefined;
      if (group && offer && !party) throw new Error('群通话邀请已更换或过期。');
      const candidate = hello.currentOffer ?? hello.currentPendingOffer;
      if (offerId && !matches(candidate, offerId, peerId)) throw new Error('来电已更换或过期。');
      if (!reject) await this.speech.load();
      this.requireActive(a.ref);
      const video = kind === 'video' ? hello.videoCapabilities : undefined;
      if (kind === 'video' && !video) throw new Error('本次连接缺少视频编码能力。');
      await control.ready(fresh(), true, hello.audioFormat, offerId
        ? { kind: 'offer', callId: offerId, expectedRevision: candidate!.revision } : { kind: 'outgoing' }, video);
      this.requireActive(a.ref);
      if (party) {
        const joined = await control.joinConference(fresh(), party.invitationId, party.revision,
          { cameraEnabled: kind === 'video', muted: false });
        a.id = joined.callId ?? undefined;
      } else if (offerId) {
        let offer = hello.currentOffer;
        const deadline = Date.now() + 12000;
        while (!offer && Date.now() < deadline) {
          const snapshot = await this.api.json<CallSnapshot>(this.route, a.abort.signal);
          offer = snapshot.currentOffer;
          if (!offer) await delay(250, undefined, { signal: a.abort.signal });
        }
        if (!offer || !matches(offer, offerId, peerId) || offer.callType !== kind) throw new Error('来电未能接通。');
        this.requireActive(a.ref);
        this.invitations = [];
        if (reject) {
          await control.end('call.reject', fresh(), offerId, offer.revision);
          this.close(a);
          return;
        }
        const answer = await control.answer(fresh(), offerId, offer.revision, { cameraEnabled: kind === 'video' });
        a.id = answer.callId ?? undefined;
      } else {
        if (invitees) await this.members!.verify(peerId, invitees, a.abort.signal);
        this.requireActive(a.ref);
        beforeDial?.();
        const options = { callType: kind, cameraEnabled: kind === 'video' };
        const dial = invitees ? await control.startConference(fresh(), peerId, invitees, options)
          : await control.dial(fresh(), peerId, options);
        a.id = dial.callId ?? undefined;
      }
      if (!a.id) throw new Error('微信未返回通话编号。');
      if (invitees) a.invited = new Set(invitees);
      if (kind === 'video') a.videoOn = true;
      if (offer) offer.ignored = true;
      this.requireActive(a.ref);
      a.phase = 'connecting';
      void this.events(a).catch(() => this.broken(a));
      return a.ref;
    } catch (error) {
      this.close(a);
      this.error = error instanceof Error && /^[\u4e00-\u9fff]/.test(error.message)
        ? error.message : '微信未能建立通话，请检查设备、账号和网络。';
      throw new Error(this.error);
    }
  }

  private async events(a: Active) {
    for await (const event of a.control.events()) {
      if (!this.valid(a)) break;
      if (event.type === 'call.invitation_result' && event.callId === a.id && a.peer.kind === 'group') {
        const results = a.inviteResults ??= new Map<string,string>();
        for (const row of event.results) {
          if (!a.invited?.has(row.contactId)) continue;
          results.set(row.contactId,row.status);
          if (row.status === 'rejected') a.invited.delete(row.contactId);
        }
        const failed = [...results.values()].filter(s => s !== 'submitted').length;
        if (failed) a.error = failed + ' 位成员的邀请被拒绝或结果未确认。';
      }
      if (event.type === 'call.peer_status' && event.callId === a.id) a.peerStatus = event.status.kind;
      if (event.type === 'call.error') a.error = '微信通话状态异常（' + event.code + '）。';
      if (event.type === 'call.state' && event.call.callId === a.id) {
        if (a.view && event.call.revision < a.view.revision) continue;
        a.view = event.call;
        this.dropDeparted(a);
        const state = event.call.state;
        if (['ended', 'ending', 'uncertain'].includes(state)) {
          this.close(a);
          return;
        }
        if (!a.media) a.phase = state === 'connected' ? 'connecting' : state;
        if (state === 'connected' && event.call.ownedByThisClient && !a.media && !a.attaching) {
          a.attaching = true;
          void this.attach(a).catch(() => this.broken(a));
        }
      }
      if (event.type === 'participant.updated' && event.callId === a.id && a.view?.kind === 'conference' &&
          event.revision >= a.view.revision) {
        const participants = (a.view.participants ?? []).filter(p => p.participantId !== event.participant.participantId);
        a.view = { ...a.view, revision: event.revision, participants: [...participants, event.participant] };
        this.dropDeparted(a);
      }
      if (event.type === 'track.updated' && event.callId === a.id && event.track.media === 'video' &&
          event.track.direction === 'send' && a.stage && !a.switching) this.encode(a);
      if (event.type === 'track.removed' && event.callId === a.id) {
        a.watchTrack?.delete(event.trackId);
        a.audio?.remove(event.trackId);
        const speaker = a.videoSpeakers?.get(event.trackId);
        if (speaker) {
          a.conferenceVideo?.get(speaker)?.stop();
          a.conferenceVideo?.delete(speaker);
          a.videoSpeakers?.delete(event.trackId);
        } else a.remote?.stop();
      }
    }
    if (this.valid(a)) this.broken(a);
  }

  private contact(a: Active, speaker?: string) {
    if (a.peer.kind === 'direct' && a.view?.kind === 'direct') return personId(a.peer.id);
    if (!speaker || a.view?.kind !== 'conference' || a.view.groupId !== a.peer.id) return;
    const matches = a.view.participants?.filter(p => p.participantId === speaker && p.membership === 'joined');
    if (matches?.length === 1) return personId(matches[0].contactId);
  }

  private dropDeparted(a: Active) {
    for (const p of a.view?.participants ?? []) {
      if (p.membership === 'left') a.invited?.delete(p.contactId);
    }
  }

  private async attach(a: Active) {
    const media = await a.control.attachMedia(a.id!);
    if (!this.valid(a)) { media.close(); return; }
    a.media = media;
    const failed = (error: string) => { if (this.valid(a)) a.error = error; };
    if (a.kind === 'video') {
      a.stage = new VideoStage(this.petPort, failed,this.sources);
      a.stage.onFallback = () => void this.resetVideo(a).catch(() => this.broken(a));
      a.remote = new RemoteVideo(failed);
      this.encode(a);
      void this.receiveVideo(a, media).catch(() => this.broken(a));
      void this.keyframes(a, media).catch(() => this.broken(a));
    }
    a.audio = new CallAudio(media, async () => {
      await a.control.clearAudio(fresh(), a.id!);
    }, this.speech, speaker => this.contact(a, speaker), async (text, _started, speaker, contact) => {
      if (!this.valid(a)) return;
      // A speaker can leave or change tracks while transcription is in flight.
      if (this.contact(a,speaker)!==contact) return;
      const bytes = a.peer.kind === 'group' ? (speaker && a.conferenceVideo?.get(speaker)?.snapshot()) : a.remote?.snapshot();
      await this.notice(a, '对方说话', { 转写: text, wechatId: contact ?? null, 参与者编号: speaker }, bytes ? [
        { bytes, mime: 'image/jpeg', fallbackText: '对方说话时的视频画面' },
      ] : undefined, contact);
    }, failed);
    a.connectedAt = Date.now();
    a.phase = 'connected';
    void a.audio.listen().then(() => this.broken(a), () => this.broken(a));
    await this.notice(a, '已接通', { 提示: a.peer.kind === 'group'
      ? '这是群通话，结合每个人的发言判断何时参与，发言用 wechatagent_say。'
      : '请用 wechatagent_say 直接说话，可以先简短打招呼。' });
  }

  private async receiveVideo(a: Active, media: NativeCallMediaClient) {
    for await (const frame of media.videoFrames()) {
      if (!this.valid(a)) return;
      if (!(a.watchTrack?.get(frame.trackId) ?? a.watching ?? true)) continue;
      const speaker = media.videoTracks().receiveTracks.find(t => t.id === frame.trackId)?.participantId;
      if (a.peer.kind === 'group' && speaker) {
        (a.videoSpeakers ??= new Map()).set(frame.trackId, speaker);
        const videos = a.conferenceVideo ??= new Map<string, RemoteVideo>();
        let decoder = videos.get(speaker);
        if (!decoder) {
          if (videos.size >= 4) {
            const first = videos.keys().next().value!;
            videos.get(first)?.stop();
            videos.delete(first);
          }
          decoder = new RemoteVideo(error => { a.error = error; });
          videos.set(speaker, decoder);
        }
        decoder.take(frame);
      } else a.remote?.take(frame);
    }
  }

  private async keyframes(a: Active, media: NativeCallMediaClient) {
    for await (const req of media.keyframeRequests()) {
      if (!this.valid(a)) return;
      if (req.generation === a.videoGeneration && !a.switching) this.encode(a);
    }
  }

  private encode(a: Active) {
    const media = a.media;
    const track = media?.videoTracks().sendTrack;
    if (!media || !a.stage || !this.valid(a)) return;
    if (!track?.active || a.videoOn === false) { a.stage.pause(); return; }
    a.videoGeneration = track.generation;
    a.stage.encode(track.format, unit => {
      if (!this.valid(a) || !a.videoOn || a.switching || a.videoGeneration !== track.generation) return;
      try {
        media.sendVideo(unit.bytes, track.generation, { keyframe: unit.keyframe,
          timestampMicros: Math.floor(performance.now() * 1000) });
      } catch {
        a.error = '视频轨道暂不可用。';
      }
    });
  }

  private async resetVideo(a: Active) {
    a.switching = true;
    try {
      if (a.control.supportsSyntheticMedia()) await a.control.clearVideo(fresh(), a.id!);
    } finally {
      a.switching = false;
      if (this.valid(a)) this.encode(a);
    }
  }

  videoRefFor(threadId: string, receivedAt: number) {
    const a = this.active;
    return a?.peer.id === threadId && a.phase === 'connected' && a.stage && a.connectedAt !== undefined &&
      receivedAt >= a.connectedAt && this.valid(a) ? a.ref : undefined;
  }

  private async changeScene(a: Active, layers: unknown, planned = false) {
    if (a.switching || !a.stage) throw new Error('请等画面切换完成。');
    if (!planned && Array.isArray(layers) && layers.some(layer => String(layer?.source).startsWith('window:'))) {
      await a.stage.discover(a.abort.signal);
      this.requireActive(a.ref);
    }
    a.stage.select(layers);
    a.error = '';
    await this.resetVideo(a);
  }

  private async invite(a: Active, input: unknown, signal: AbortSignal) {
    if (!a.id || a.peer.kind !== 'group' || a.view?.groupId !== a.peer.id || !a.view.ownedByThisClient ||
        !this.features?.conferenceInvite || a.phase !== 'connected' || !this.members) {
      throw new Error('当前通话不支持追加群成员。');
    }
    if (a.inviting) throw new Error('正在提交本次邀请。');
    const ids = memberIds(input,100);
    a.inviting = true;
    try {
      await this.members.verify(a.peer.id,ids,AbortSignal.any([a.abort.signal,signal]));
      this.requireActive(a.ref);
      signal.throwIfAborted();
      if (a.phase !== 'connected' || !a.view.ownedByThisClient) throw new Error('当前通话已变化。');
      if (ids.some(id => a.invited?.has(id) || a.view?.participants?.some(p =>
        p.contactId === id && (p.membership === 'joined' || p.membership === 'invited')))) {
        throw new Error('有人已在通话中或已收到邀请，请只选择新成员。');
      }
      const sent = a.invited ??= new Set<string>();
      for (const id of ids) sent.add(id);
      try {
        await a.control.invite(fresh(), a.id, ids);
      } catch (error) {
        if (error instanceof NativeCallError && !error.outcomeUnknown) {
          for (const id of ids) sent.delete(id);
          throw new Error('微信未接受邀请，请核对通话状态和成员。');
        }
        throw new Error('邀请结果尚未确认，请先查看通话状态，勿重复邀请。');
      }
      return '邀请请求已交给微信，是否送达和加入请看通话状态。';
    } finally { a.inviting = false; }
  }

  private async control(a: Active, args: Record<string,unknown>, signal: AbortSignal) {
    const {action,enabled,trackId} = args;
    if (!a.id || a.phase !== 'connected' || !a.view?.ownedByThisClient) throw new Error('请等当前通话接通。');
    if (action === 'invite') return this.invite(a,args.invitees,signal);
    if (action === 'members') {
      if (!this.members || a.peer.kind !== 'group') throw new Error('当前不是群通话。');
      const page = await this.members.list(a.peer.id,AbortSignal.any([a.abort.signal,signal]));
      this.requireActive(a.ref);
      const matches=memberFilter(args);
      const offset=Number(args.offset ?? 0);
      if (!Number.isSafeInteger(offset) || offset<0) throw new Error('分页位置无效。');
      const rows=page.items.filter(m => !a.invited?.has(m.id) &&
        !a.view?.participants?.some(p => p.contactId===m.id && p.membership!=='left') &&
        matches(m));
      return JSON.stringify({members:rows.slice(offset,offset+30),nextOffset:offset+30<rows.length?offset+30:null,partial:page.partial});
    }
    if (typeof enabled !== 'boolean') throw new Error('请指定 enabled。');
    if (action === 'mute') {
      await this.invoke('mute',[a.ref,enabled]);
      return enabled ? '已静音。' : '已解除静音。';
    }
    if (!a.stage) throw new Error('当前是语音通话。');
    if (action === 'video') {
      await a.control.setCamera(fresh(),a.id,enabled);
      this.requireActive(a.ref);
      a.videoOn = enabled;
      if (enabled) this.encode(a); else a.stage.pause();
      return enabled ? '已恢复发送当前获准的画面。' : '已暂停发送画面。';
    }
    if (action !== 'watch') throw new Error('未知通话操作。');
    if (trackId !== undefined && (typeof trackId !== 'number' ||
        !a.media?.videoTracks().receiveTracks.some(t => t.id === trackId))) throw new Error('请选择当前接收的视频轨道。');
    await a.control.setWatching(fresh(), a.id, enabled, trackId as number | undefined);
    this.requireActive(a.ref);
    if (trackId === undefined) {
      a.watching = enabled;
      a.watchTrack?.clear();
    } else {
      (a.watchTrack ??= new Map()).set(trackId as number,enabled);
    }
    if (enabled) {
      // A resumed decoder needs a new keyframe, not the last frame from before the pause.
      for (const t of a.media?.videoTracks().receiveTracks ?? []) {
        if (trackId === undefined || trackId === t.id) a.media?.requestKeyframe(t.id);
      }
    } else {
      // Do not let a paused stream return the previous frame as a live image.
      for (const t of a.media?.videoTracks().receiveTracks ?? []) {
        if (trackId !== undefined && trackId !== t.id) continue;
        if (t.participantId) {
          a.conferenceVideo?.get(t.participantId)?.stop();
          a.conferenceVideo?.delete(t.participantId);
        } else {
          a.remote?.stop();
          a.remote = new RemoteVideo(error => {a.error = error;});
        }
      }
    }
    return enabled ? '已恢复接收视频。' : '已暂停接收视频。';
  }

  async tool(name: string, args: Record<string, unknown>, signal: AbortSignal) {
    signal.throwIfAborted();
    if (name === 'wechatagent_call' && args.action === 'status') {
      const a = args.callRef ? this.requireActive(args.callRef) : this.active;
      return JSON.stringify({current:a && this.valid(a) ? {callRef:a.ref, chat:a.peer.name, kind:a.kind, phase:a.phase,
        muted:a.mute, video:a.videoOn, peerStatus:a.peerStatus, invitationResults:Object.fromEntries(a.inviteResults ?? []), members:a.view?.participants?.map(({participantId,contactId,membership}) =>
          ({participantId,contactId,membership})), tracks:a.media?.videoTracks().receiveTracks.map(t =>
          ({trackId:t.id, participantId:t.participantId, watching:a.watchTrack?.get(t.id) ?? a.watching ?? true}))} : null,
        invitations:this.snapshot().invitations});
    }
    if (name === 'wechatagent_invitation') {
      if (args.action === 'leave') {
        this.requireActive(args.ref);
        await this.end();
        return '已离开微信通话。';
      }
      const invitation = this.invitation(args.ref);
      if (args.action === 'reject') {
        if (!invitation.kind) throw new Error('群通话邀请可以忽略，不能替全群拒接。');
        await this.begin(invitation.peer.id, invitation.kind, invitation, true);
        return '已拒接本次来电。';
      }
      if (args.action === 'ignore') {
        invitation.ignored = true;
        return '已忽略本次邀请。';
      }
      if (args.action !== 'join') throw new Error('请选择参加或忽略。');
      const kind = args.kind ?? 'voice';
      if (kind !== 'video' && kind !== 'voice') throw new Error('请选择语音或视频。');
      await this.begin(invitation.peer.id, invitation.kind ?? kind, invitation);
      return '正在连接，收到接通事件后可以说话。';
    }
    const a = this.requireActive(args.callRef);
    if (a.phase !== 'connected' || !a.audio) throw new Error('请等通话接通。');
    if (name === 'wechatagent_call') return this.control(a,args,signal);
    if (name === 'wechatagent_say') {
      if (a.mute || typeof args.text !== 'string') throw new Error('请解除静音并提供说话内容。');
      return a.audio.say(args.text, signal);
    }
    if (!a.stage) throw new Error('当前是语音通话。');
    if (name === 'wechatagent_look') {
      const groupImage = args.participant ? a.conferenceVideo?.get(String(args.participant))?.snapshot() :
        [...(a.conferenceVideo?.values() || [])].map(decoder => decoder.snapshot()).find(Boolean);
      const bytes = args.view === 'peer' ? groupImage ?? a.remote?.snapshot()
        : args.view === 'outgoing' ? await a.stage.preview(signal) : null;
      this.requireActive(a.ref);
      if (!bytes) throw new Error('暂无实时画面。');
      return { text: '当前视频帧', blobs: [{ bytes, mime: 'image/jpeg', fallbackText: '微信通话视频帧' }] };
    }
    if (args.layers === undefined) {
      const sources = await a.stage.discover(signal);
      this.requireActive(a.ref);
      return JSON.stringify({ ...sources, 群视频成员编号: [...(a.conferenceVideo?.keys() || [])] });
    }
    if (a.videoOn === false || a.switching) throw new Error('当前视频已暂停或正在切换。');
    const revision = a.shareRevision ?? 0;
    const stage = a.stage;
    const choice = await stage.plan(args.layers,args.cameraIndex,AbortSignal.any([a.abort.signal,signal]));
    signal.throwIfAborted();
    this.requireActive(a.ref);
    if (a.phase!=='connected' || a.stage!==stage || a.switching || !a.videoOn ||
        revision!==(a.shareRevision ?? 0)) throw new Error('本次通话或画面已变化。');
    a.shareRevision = revision+1;
    a.camera = choice.camera;
    stage.grant(choice.desktop,choice.camera);
    await this.changeScene(a,choice.layers,true);
    void this.notice(a,'正在展示的画面已变化').catch(()=>{});
    return JSON.stringify(a.stage.describe());
  }

  private broken(a: Active) {
    if (!this.valid(a)) return;
    this.error = '微信通话连接已中断。';
    this.close(a);
  }

  private releaseMedia(a: Active) {
    a.abort.abort();
    a.audio?.stop();
    a.stage?.stop();
    a.remote?.stop();
    a.conferenceVideo?.forEach(video => video.stop());
    a.conferenceVideo?.clear();
    a.media?.close();
    a.camera = undefined;
    a.cameraNames = undefined;
  }

  private close(a: Active) {
    if (this.active !== a) return;
    this.active = undefined;
    this.releaseMedia(a);
    a.control.close();
  }

  async end() {
    const a = this.active;
    if (!a) return;
    a.phase = 'ending';
    this.releaseMedia(a);
    try {
      if (a.id && a.view?.ownedByThisClient) {
        const cancel = ['dialing', 'ringing'].includes(a.view.state) && a.view.direction === 'outgoing';
        await a.control.end(cancel ? 'call.cancel' : 'call.hangup', fresh(), a.id, a.view.revision);
      }
    } finally {
      this.close(a);
    }
  }

  async recheck() {
    if (this.active && !this.valid(this.active)) await this.end();
    this.invitations = this.invitations.filter(i => this.peers().some(p => p.id === i.peer.id));
  }

  async stop() {
    this.stopped = true;
    clearInterval(this.timer);
    this.signal.abort();
    await this.end().catch(() => {});
  }
}
