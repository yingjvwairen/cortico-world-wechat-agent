import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { BlobInput, ToolDef } from 'cortico/core/types.ts';
import type { CallConferenceInvitation, CallOffer, CallSnapshot, CallType, CallView } from './vendor/calls-types.ts';
import { NativeCallsClient, type NativeCallMediaClient } from './vendor/native-calls.ts';
import { NativeClient, segment, senderKey } from './native.ts';
import type { ChatHost } from './media.ts';
import type { Speech } from './av.ts';
import { memberIds, type GroupMembers } from './group-members.ts';
import { CallAudio } from './call-audio.ts';
import { purposeScope, type ComputerRequests, type ShareRequest } from './computer-requests.ts';
import { cameras, RemoteVideo, VideoStage } from './video.ts';

const callRef = { type: 'string', description: '微信通话事件中的通话编号' };
const rect = { type: 'array', items: { type: 'number', minimum: 0, maximum: 1 }, minItems: 4, maxItems: 4 };
export const CALL_TOOLS: Omit<ToolDef, 'handler'>[] = [
  {
    name: 'wechatagent_call_settings', tags: ['write'],
    description: '管理人物与群聊记忆中的授权和通话偏好。查某人或群的有效权限用 mode=list、chat 和管理员本次发言的 ref。无参只查聊天。仅 ref 核验电脑请求。mode=scope 核验当前发言人的限定约定。阅读公开网页不调用。',
    parameters: { type: 'object', additionalProperties: false,
      properties: { chat: { type: 'string', description: '聊天编号、唯一名称，或本轮真实发言对应的“我”“本群”' },
        mode: { type: 'string', enum: ['apply','ask','reject','list','scope'], description: 'list、apply、reject 都必须传管理员本轮 ref。scope 传受托人本轮 ref。ask 只提议待批。' },
        scope: { type:'string',maxLength:560,description:'管理员用 apply 写入一项自然语言约定。明确资源、允许用途、限制和接收范围。' },
        until: { type:'string',description:'约定截止时间，ISO 8601 带时区。仅限时授权填写。' },
        removeScope: {type:'string',description:'管理员撤销一条约定，用 list 加 chat 查询对应编号。'},
        grant: {type:'string',description:'mode=scope 可选。只核验本轮该发言人的指定约定，省略返回本次有效约定。'},
        filter: { type: 'string', enum: ['admin','computer','payment','voice','video'], description: '仅 list 可用，筛选开启该权限的聊天。' },
        voice: { type: 'boolean' }, video: { type: 'boolean' },
        ref: { type: 'string', description: '发起人本次回复编号或通话发言编号。查询授权时使用提问者的编号，不能用被查询人的编号。' },
        computer: { type: 'boolean', description: '单独管理好友或全群的电脑权限。群授权仅限本群，含新成员。微信申请需管理员 ref，本机申请不传 ref，须在本机确认。' },
        payment: { type: 'boolean', description: '支付权限，需有电脑权限。' },
        admin: { type: 'boolean', description: '给已接入好友授予或撤销全部权限，含支付和管理其他管理员。不能给群设置管理员。' } } },
  },
  {
    name: 'wechatagent_invitation', tags: ['act'],
    description: '决定是否接听已授权的微信来电、加入群通话，或结束当前通话。使用对应邀请编号或通话编号。群邀请默认语音加入，需要展示画面时才选 video。',
    parameters: { type: 'object', additionalProperties: false, required: ['ref', 'action'],
      properties: { ref: { type: 'string' }, action: { type: 'string', enum: ['join', 'ignore', 'leave'] },
        kind: { type: 'string', enum: ['voice', 'video'] } } },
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
    description: '自由编排微信视频图层，按从底到顶的顺序叠加。省略 layers 可查询本次获准来源和当前布局。rect 为摆放位置，crop 为取景区域，均用 [左,上,宽,高] 的 0 到 1 比例，默认完整画面。',
    parameters: { type: 'object', additionalProperties: false, required: ['callRef'], properties: {
      callRef, layers: { type: 'array', minItems: 1, maxItems: 6, items: {
        type: 'object', additionalProperties: false, required: ['source'],
        properties: { source: { type: 'string', description: '从本次可用来源中选择，pet 桌宠、desktop 桌面、camera 摄像头或查询到的 window: 编号' }, rect, crop: rect },
      } },
    } },
  },
];

interface Peer { id: string; name: string; kind: string; voice: boolean; video: boolean; admin?: boolean; computer?: boolean }
interface Invitation {
  ref: string;
  peer: Peer;
  caller: string;
  id: string;
  revision: number;
  kind?: CallType;
  ignored?: boolean;
}
interface Manager { id: string; grantId: string; since: number; name: string; pending?: number }
interface Active {
  connectedAt?: number;
  shared?: { desktop?: { sender: string; current: () => boolean }; camera?: { sender: string; current: () => boolean } };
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
    private readonly identify?: (peer: Peer, sender: string) => Manager | undefined,
    private readonly handleSpeech?: (peer: Peer, sender: string, text: string, started: number) => Promise<boolean>,
    private readonly computer?: ComputerRequests,
    private readonly noteRefs?: (peer:Peer, sender?:string)=>object,
    private readonly members?: GroupMembers) {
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
        if (peer?.[direct.callType]) next.push({ ref: fresh(), peer, caller: direct.callerId, id: direct.callId,
          revision: direct.revision, kind: direct.callType });
      }
      for (const inv of snapshot.conferenceInvitations ?? []) {
        const peer = peers.find(p => p.kind === 'group' && p.id === inv.groupId);
        if (peer && (peer.voice || peer.video)) next.push({ ref: fresh(), peer, caller: inv.callerId, id: inv.invitationId, revision: inv.revision });
      }
      this.invitations = next;
      for (const invitation of next) {
        const old = previous.find(i => i.id === invitation.id && i.peer.id === invitation.peer.id &&
          i.caller === invitation.caller && i.kind === invitation.kind &&
          i.peer.voice === invitation.peer.voice && i.peer.video === invitation.peer.video);
        if (old) {
          invitation.ref = old.ref;
          invitation.ignored = old.ignored;
          continue;
        }
        await this.emit(invitation.kind ? '来电' : '群通话邀请', {
          ...this.noteRefs?.(invitation.peer,invitation.caller),
          会话: invitation.peer.name, 邀请人标识: invitation.caller, 类型: invitation.kind ?? '群语音或视频',
          邀请人匹配管理员账号: this.identify?.(invitation.peer, invitation.caller)?.name,
          允许自主决定: true, 邀请编号: invitation.ref,
          允许语音: invitation.peer.voice, 允许视频: invitation.peer.video,
          提示: '结合关系、当前场合和意愿决定是否通过 wechatagent_invitation 参加或忽略。',
        }, undefined, invitation.caller);
      }
    }).catch(() => { this.invitations = []; }).finally(() => { this.pollTask = undefined; });
    return this.pollTask;
  }

  private async emit(kind: string, data: object, blobs?: BlobInput[], sender?: string, computerRef?: string) {
    if (this.stopped) return;
    const friend = sender && this.peers().find(p => p.kind === 'direct' && p.id === sender);
    await this.host.pushEvent({
      type: 'wechatagent.call', source: 'wechatagent', origin: 'external',
      senderKey: sender ? senderKey(this.account, sender) : undefined, ts: new Date().toISOString(),
      ...(computerRef && { meta: { computerRef } }),
      text: JSON.stringify({ 微信通话: kind, ...data, ...(friend && { 已接入好友: friend.name }) }), blobs,
    }, { trigger: kind === '对方说话' ? 'preempt' : 'debounce' });
  }

  private valid(active: Active) {
    return this.active === active && !this.stopped && !active.abort.signal.aborted &&
      this.peers().some(peer => peer.id === active.peer.id && peer[active.kind]);
  }

  private requireActive(ref: unknown) {
    const active = this.active;
    if (!active || active.ref !== ref || !this.valid(active)) throw new Error('通话已结束或授权已变化。');
    return active;
  }

  snapshot() {
    const a = this.active;
    const peers = this.peers();
    const invitations = a ? [] : this.invitations.filter(i => !i.ignored && peers.some(p => p.id === i.peer.id))
      .map(i => ({ name: i.peer.name, id: i.ref, kind: i.kind ?? 'group', voice: i.peer.voice, video: i.peer.video }));
    return {
      peers, error: a?.error || this.error, speech: this.speech.available,
      voice: this.features?.directAudio, video: this.features?.directVideo,
      conferenceCreate: this.features?.conferenceCreate, conferenceAudio: this.features?.conferenceAudio,
      conferenceVideo: this.features?.conferenceVideo, invitations, incoming: invitations[0] ?? null,
      active: a ? { ref: a.ref, name: a.peer.name, kind: a.kind, phase: a.phase, mute: a.mute,
        canShare: !this.computer?.managed || !!this.audience(a),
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
      else if (method === 'mute' && a.id && typeof args[1] === 'boolean') {
        if (args[1]) a.audio?.silence();
        await a.control.setMute(fresh(), a.id, args[1]);
        a.mute = args[1];
      } else if (method === 'cameras' && a.stage) {
        a.cameraNames = await cameras();
        return a.cameraNames;
      } else if (method === 'allow' && a.stage && typeof args[1] === 'boolean' && typeof args[2] === 'string') {
        const camera = args[2];
        const audience = this.audience(a);
        if ((args[1] || camera) && this.computer?.managed && !audience) throw new Error('当前好友或群聊没有电脑操作权限。');
        if (camera && camera !== a.camera && !a.cameraNames?.includes(camera)) throw new Error('请选择本机摄像头。');
        if (this.computer?.managed && audience) {
          const shared = a.shared ??= {};
          const current = () => this.valid(a) && this.audience(a) === audience;
          if (args[1] && !shared.desktop) shared.desktop = { sender: '', current };
          if (camera && camera !== a.camera) shared.camera = { sender: '', current };
        }
        a.shareRevision = (a.shareRevision ?? 0) + 1;
        if (a.shared && !args[1]) delete a.shared.desktop;
        if (a.shared && camera !== a.camera) delete a.shared.camera;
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

  private async notice(a: Active, kind: string, extra: object = {}, blobs?: BlobInput[], sender?: string,
    computerRef?: string) {
    if (!this.valid(a)) return;
    await this.emit(kind, { 会话: a.peer.name, 群通话: a.peer.kind === 'group', 类型: a.kind,
      通话编号: a.ref, 画面: a.stage?.describe(), ...extra }, blobs, sender, computerRef);
  }

  private invitation(ref: unknown) {
    const item = this.invitations.find(inv => !inv.ignored && inv.ref === ref);
    if (!item || !this.peers().some(peer => peer.id === item.peer.id &&
        (item.kind ? peer[item.kind] : peer.voice || peer.video))) {
      throw new Error('邀请已失效或未授权自主参与。');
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
    if (!peer[kind]) throw new Error('这个聊天的' + (kind === 'video' ? '视频' : '语音') + '通话已关闭。');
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
    if (a.peer.kind === 'direct' && a.view?.kind === 'direct') return a.peer.id;
    if (!speaker || a.view?.kind !== 'conference' || a.view.groupId !== a.peer.id) return;
    const matches = a.view.participants?.filter(p => p.participantId === speaker && p.membership === 'joined');
    if (matches?.length === 1) return matches[0].contactId;
  }

  private dropDeparted(a: Active) {
    this.checkSharing(a);
    this.computer?.recheck();
  }

  private async attach(a: Active) {
    const media = await a.control.attachMedia(a.id!);
    if (!this.valid(a)) { media.close(); return; }
    a.media = media;
    const failed = (error: string) => { if (this.valid(a)) a.error = error; };
    if (a.kind === 'video') {
      a.stage = new VideoStage(this.petPort, failed);
      a.stage.onFallback = () => void this.resetVideo(a).catch(() => this.broken(a));
      a.remote = new RemoteVideo(failed);
      this.encode(a);
      void this.receiveVideo(a, media).catch(() => this.broken(a));
      void this.keyframes(a, media).catch(() => this.broken(a));
    }
    a.audio = new CallAudio(media, async () => {
      await a.control.clearAudio(fresh(), a.id!);
    }, this.speech, speaker => this.contact(a, speaker), async (text, started, speaker, contact) => {
      if (!this.valid(a)) return;
      const manager = contact ? this.identify?.(a.peer, contact) : undefined;
      // Verify the actual speaker's permissions for each utterance, independently of the caller.
      if (contact && this.handleSpeech) {
        if (await this.handleSpeech(a.peer, contact, text, started)) return;
        if (!this.valid(a) || this.contact(a, speaker) !== contact) return;
      }
      const speechRef = 'call:' + fresh();
      const computer = contact && this.computer?.offer(speechRef, a.peer, contact, started,
        () => this.valid(a) && a.phase === 'connected' && this.contact(a, speaker) === contact, undefined, text, a.ref);
      const bytes = a.peer.kind === 'group' ? (speaker && a.conferenceVideo?.get(speaker)?.snapshot()) : a.remote?.snapshot();
      await this.notice(a, '对方说话', { 转写: text, 发言人: contact || '未确认', 参与者编号: speaker,
        管理员账号: manager?.name, 待确认申请数: manager?.pending, 发言编号: computer ? speechRef : undefined,
        ...this.noteRefs?.(a.peer,contact), ...(this.computer?.scopeFields(computer ? speechRef : undefined) ?? purposeScope(false)), 可申请名单变更: !!computer && !!manager && started >= manager.since }, bytes ? [
        { bytes, mime: 'image/jpeg', fallbackText: '对方说话时的视频画面' },
      ] : undefined, contact, computer ? speechRef : undefined);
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
    if (!track?.active) { a.stage.pause(); return; }
    a.videoGeneration = track.generation;
    a.stage.encode(track.format, unit => {
      if (!this.valid(a) || a.switching || a.videoGeneration !== track.generation) return;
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

  private audience(a: Active, sender?: string) {
    if (a.peer.kind === 'direct') {
      if (sender && a.peer.id !== sender) return null;
      return a.view?.kind === 'direct' && this.computer?.canReceive(a.peer, a.peer.id) ? a.peer.id : null;
    }
    if (a.view?.kind !== 'conference' || a.view.groupId !== a.peer.id) return null;
    const since = this.computer?.groupAccess(a.peer);
    if (!since) return null;
    if (sender && !a.view.participants?.some(p => p.contactId === sender && p.membership === 'joined')) return null;
    return a.peer.id + ':' + since;
  }

  async prepareShare(callRef: unknown, kind: 'desktop' | 'camera', peerId: string, sender: string,
    cameraIndex: unknown, authorized: () => boolean): Promise<ShareRequest> {
    const a = this.requireActive(callRef);
    const stage = a.stage;
    const audience = this.audience(a, sender);
    if (!stage || a.peer.id !== peerId || !audience || a.phase !== 'connected') {
      throw new Error('须由本次视频通话的在场发言人申请。群视频需管理员已明确授权该群。');
    }
    const revision = a.shareRevision ?? 0;
    const current = () => this.valid(a) && a.phase === 'connected' && this.audience(a) === audience &&
      (a.peer.kind === 'group' || authorized());
    const valid = () => current() && this.audience(a, sender) === audience && authorized() && (a.shareRevision ?? 0) === revision;
    let device = '';
    let needsChoice = false;
    if (kind === 'camera') {
      const devices = await cameras();
      needsChoice = devices.length > 1 && cameraIndex == null;
      const index = cameraIndex ?? 1;
      if (typeof index !== 'number' || !Number.isInteger(index) || !devices[index - 1]) {
        throw new Error('摄像头不可用，请检查设备编号。');
      }
      device = devices[index - 1];
    }
    if (!valid()) throw new Error('通话或授权已变化。');
    const target = (a.peer.kind === 'group' ? '群通话全体成员（含后来加入者）' : '视频通话对方') +
      '「' + a.peer.name + '」 (' + a.peer.id + ')';
    const subject = kind === 'desktop' ? '整个桌面及窗口' : '摄像头「' + device + '」';
    const description = ('允许本次通话向' + target + '展示' + subject +
      '。桌宠可切换和组合已获准画面。挂断或收回授权时结束。')
      .replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, ' ');
    return { description, needsChoice, valid, enable: () => {
      if (!valid()) throw new Error('通话或授权已变化。');
      const shared = a.shared ??= {};
      shared[kind] = { sender, current };
      a.shareRevision = revision + 1;
      if (device) a.camera = device;
      const revoked = stage.grant(kind === 'desktop' || stage.describe().available.includes('desktop'), a.camera ?? '');
      if (revoked) void this.resetVideo(a).catch(() => this.broken(a));
      void this.notice(a, '画面授权变化').catch(() => {});
    } };
  }

  private checkSharing(a: Active, stop?: string) {
    if (!a.stage) return false;
    const blocked = this.computer?.managed && !this.audience(a);
    const desktop = (blocked && a.stage.describe().available.includes('desktop')) ||
      (a.shared?.desktop && (stop === '*' || stop === a.shared.desktop.sender || !a.shared.desktop.current()));
    const camera = (blocked && a.camera) ||
      (a.shared?.camera && (stop === '*' || stop === a.shared.camera.sender || !a.shared.camera.current()));
    if (!desktop && !camera) return false;
    if (desktop) delete a.shared?.desktop;
    if (camera) { delete a.shared?.camera; a.camera = ''; }
    a.shareRevision = (a.shareRevision ?? 0) + 1;
    const revoked = a.stage.grant(!desktop && a.stage.describe().available.includes('desktop'), a.camera ?? '');
    if (revoked) void this.resetVideo(a).catch(() => this.broken(a));
    return true;
  }

  stopSharing(sender: string, manager: boolean) {
    const a = this.active;
    if (a) a.shareRevision = (a.shareRevision ?? 0) + 1;
    return !!a && this.checkSharing(a, manager ? '*' : sender);
  }

  private async changeScene(a: Active, layers: unknown) {
    if (a.switching || !a.stage) throw new Error('请等画面切换完成。');
    if (Array.isArray(layers) && layers.some(layer => String(layer?.source).startsWith('window:'))) {
      await a.stage.discover(a.abort.signal);
      this.requireActive(a.ref);
    }
    a.stage.select(layers);
    a.error = '';
    await this.resetVideo(a);
  }

  async tool(name: string, args: Record<string, unknown>, signal: AbortSignal) {
    signal.throwIfAborted();
    if (name === 'wechatagent_invitation') {
      if (args.action === 'leave') {
        this.requireActive(args.ref);
        await this.end();
        return '已离开微信通话。';
      }
      const invitation = this.invitation(args.ref);
      if (args.action === 'ignore') {
        invitation.ignored = true;
        return '已忽略本次邀请。';
      }
      if (args.action !== 'join') throw new Error('请选择参加或忽略。');
      const kind = args.kind ?? (invitation.peer.voice ? 'voice' : 'video');
      if (kind !== 'video' && kind !== 'voice') throw new Error('请选择语音或视频。');
      await this.begin(invitation.peer.id, invitation.kind ?? kind, invitation);
      return '正在连接，收到接通事件后可以说话。';
    }
    const a = this.requireActive(args.callRef);
    if (a.phase !== 'connected' || !a.audio) throw new Error('请等通话接通。');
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
    await this.changeScene(a, args.layers);
    return JSON.stringify(a.stage.describe());
  }

  private broken(a: Active) {
    if (!this.valid(a)) return;
    this.error = '微信通话连接已中断。';
    this.close(a);
  }

  private releaseMedia(a: Active) {
    a.abort.abort();
    this.computer?.recheck();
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
    if (this.active) this.checkSharing(this.active);
    this.invitations = this.invitations.filter(i => this.peers().some(p => p.id === i.peer.id &&
      p.voice === i.peer.voice && p.video === i.peer.video));
  }

  async stop() {
    this.stopped = true;
    clearInterval(this.timer);
    this.signal.abort();
    await this.end().catch(() => {});
  }
}
