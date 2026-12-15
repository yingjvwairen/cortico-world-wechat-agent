import { GroupMembers, memberIds } from './group-members.ts';
import { Timeline } from './timeline.ts';
import { AccessNotes, type StoredPolicy } from './access-notes.ts';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { BlobInput, EventEnvelope } from 'cortico/core/types.ts';
import { Media, labels, mediaKind, normalizeReceipt, type ChatHost, type MediaJob, type MediaRequest } from './media.ts';
import type { Speech } from './av.ts';
import { Calls } from './calls.ts';
import { CallPolicy, migratePolicy, retainPolicy, shortId, type PolicyState } from './call-policy.ts';
import { linkFields, ThreadHistory } from './history.ts';
import { ComputerRequests } from './computer-requests.ts';
import { packetInfo, packetResult, packetUnknown } from './red-packets.ts';
import { SocialTools } from './social.ts';
import { NativeClient, NativeError, segment, senderKey, type Account, type Contact, type Group, type Message, type SendReceipt,
  type Thread, type WechatEvent } from './native.ts';

interface Grant {
  id: string;
  name: string;
  kind: string;
  after: string;
}

interface ReplySource {
  ref: string;
  threadId: string;
  messageId: string;
  serverId: string | null;
  createdAt: number;
  recalled?: boolean;
  replyAllowed: boolean;
  // Origin remains the group for read-back. Management answers go only to its authenticated author.
  privateRecipient?: string;
  packet?: { sender: string; openable: boolean; attempted?: boolean };
  handles?: string[];
  attachmentHashes?: string[];
  pendingMedia?: { cursor: string; createdAt: string; adminGrant?: string };
  attempt?: { digest: string; state: string; id?: string; at?: number; hidden?: boolean;
    problem?: 'unknown'|'unavailable'|'missing'|'mismatch'; checked?: number };
}

interface Checkpoint {
  binding: string;
  cursor: string;
  grants: Grant[];
  sources: ReplySource[];
  send: boolean;
  autonomousCalls?: string[];
  callPolicy?: PolicyState;
}

const hash = (parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const printable = (value: string) => value.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 96);
const isThread = (thread: Thread) => thread.kind === 'direct' || thread.kind === 'group';
const finished = (state: string) => ['accepted', 'failed', 'cancelled', 'partial', 'expired', 'unsupported'].includes(state);

export function messageText(message: Message) {
  if (message.summary?.kind === 'red_packet') return '[微信红包] ' + printable(message.summary.greeting || '');
  if (message.summary?.kind === 'split_bill') return '[群收款] ' + printable(message.summary.title || '');
  if (message.summary?.kind === 'transfer') return '[微信转账] ' +
    printable([message.summary.amountText, message.summary.status, message.summary.memo].filter(Boolean).join(' · '));
  if (message.link && (message.type === 49 || !message.body)) {
    return ['[微信分享]', message.link.title, message.link.description, message.link.url || message.body].filter(Boolean).join(' ');
  }
  const labels: Record<number, string> = {
    3: '图片', 34: '语音', 43: '视频', 47: '表情', 49: '分享或文件', 10000: '微信通知',
  };
  return message.body || message.summary?.displayText || message.summary?.title ||
    '[' + (labels[message.type] ?? '消息类型 ' + message.type) + ']';
}

function receiptText(state: string) {
  switch (state) {
    case 'accepted': return '微信服务器已接受这条回复。';
    case 'failed': return '微信拒绝了这条回复。';
    case 'cancelled': return '发送已取消。';
    case 'partial': return '部分内容已发送，请查看微信，勿重复提交。';
    case 'expired': return '发送任务已过期。';
    case 'unsupported': return '微信组件不支持发送此类型。';
    case 'running':
    case 'preparing':
    case 'uploading':
    case 'queued':
    case 'submitting': return '回复已提交，正在等待微信回执。';
    default: return '发送结果待核对，请查看微信。不要重复发送。';
  }
}

export class ChatSession {
  private state: Checkpoint;
  private readonly file: string;
  private readonly prefix: string;
  private readonly controller = new AbortController();
  private readonly learned = new Map<string, Thread>();
  private readonly sending = new Set<string>();
  private readonly turnMessages = new Set<string>();
  private wechatTurn = false;
  private dialed = false;
  private readonly media: Media;
  private readonly historyReader: ThreadHistory;
  readonly calls: Calls;
  readonly policy: CallPolicy;
  readonly notes: AccessNotes;
  readonly computer: ComputerRequests;
  private readonly social: SocialTools;
  private readonly activeMedia = new Set<string>();
  private readTask?: Promise<void>;
  private stream?: AbortController;
  private changing = false;
  received = 0;
  problem = '';
  expired = false;
  private lastReceipt?: { ref: string; text: string };
  private readonly timeline: Timeline;
  private readonly members: GroupMembers;
  private checking?: Promise<{ time:number; total:number; accepted:number; ended:number; problems:number; review:number }>;

  constructor(
    private readonly api: NativeClient,
    private readonly account: Account,
    serverId: string,
    directory: string,
    private readonly host: ChatHost,
    speech: Speech,
    petPort: number,
    workspace: string,
  ) {
    if (!account.authenticated || !account.ownUsername) throw new Error('等待微信确认账号。');
    this.prefix = '/accounts/' + segment(account.id);
    this.historyReader = new ThreadHistory(api, this.prefix, account.id);
    this.media = new Media(api, account.id, speech, host);
    this.social = new SocialTools(api, account.id);
    const binding = hash([serverId, account.id, account.ownUsername]);
    mkdirSync(directory, { recursive: true });
    this.file = join(directory, binding + '.json');
    this.state = existsSync(this.file)
      ? JSON.parse(readFileSync(this.file, 'utf8'))
      : { binding, cursor: '0', grants: [], sources: [], send: false };
    if (this.state.binding !== binding || !/^\d{1,20}$/.test(this.state.cursor) ||
        !Array.isArray(this.state.grants) || !Array.isArray(this.state.sources) ||
        typeof this.state.send !== 'boolean') throw new Error('微信同步记录损坏，请核对数据目录。');
    const previous = this.state.callPolicy as PolicyState | StoredPolicy | undefined;
    const saved = previous?.version === 3 ? previous : undefined;
    this.notes = new AccessNotes(workspace,binding,saved,()=>{
      const state=this.state.callPolicy!;
      this.save({...this.state,callPolicy:{...state,revision:randomUUID(),pending:[]}});
    });
    if (saved) {
      this.notes.attach(this.state.grants);
      this.state.callPolicy = { version:2, revision:saved.revision, pending:saved.pending,
        reviewAdmin:saved.reviewAdmin, rules:[] };
    } else {
      const ids = this.state.autonomousCalls ?? [];
      const legacy = previous?.version === 2 ? previous : migratePolicy(this.state.callPolicy ?? {
        rules:this.state.grants.filter(g=>ids.includes(g.id)).map(g=>({id:g.id,voice:true,video:true})),
      },this.state.grants);
      this.notes.attach(this.state.grants,legacy.rules);
      this.state.callPolicy = {...legacy, rules:[],pending:[],revision:randomUUID()};
      delete this.state.autonomousCalls;
      this.save(this.state);
    }
    this.timeline = new Timeline(api, account.id, () => this.changing ? [] : this.state.grants, this.signal);
    this.policy = new CallPolicy(() => this.state.send ? this.state.grants : [],
      () => this.notes.view(this.state.callPolicy!, this.state.grants), (callPolicy,by) => {
        const before=this.notes.view(this.state.callPolicy!, this.state.grants);
        this.notes.transaction(() => {
          this.notes.update(this.state.grants, before.rules, callPolicy.rules, by);
          this.save({ ...this.state, callPolicy: {...callPolicy,rules:[]} });
        });
        this.computer.recheck();
      }, id => {
        const peer=this.state.grants.find(p=>p.id===id);
        return peer && this.notes.rule(peer);
      });
    this.computer = new ComputerRequests(this.policy, host.store);
    this.members = new GroupMembers(api, account.id, account.ownUsername);
    this.calls = new Calls(api, account.id, () => this.policy.peers(), host, speech, petPort,
      (peer, sender) => this.policy.identify(peer, sender), async (peer, sender, text, started) => {
        if (this.changing || this.signal.aborted || !this.state.send) return false;
        const response = await this.handleAction(peer, sender, text, started);
        if (response) return true;
        if (this.changing || this.signal.aborted || !this.state.send) return false;
        const result = this.policy.fromChat(peer, sender, text, new Date(started).toISOString(), true);
        if (!result) return false;
        await this.notifyDecision(sender, result, randomUUID());
        return true;
      }, this.computer, (peer, sender) => this.noteRefs(peer.id,sender), this.members);
  }

  private noteRefs(peerId:string, sender?:string) {
    const peer=this.state.grants.find(p=>p.id===peerId);
    const person=this.state.grants.find(p=>p.id===sender && p.kind==='direct');
    return { 人物记忆: person && this.notes.path(person),
      群聊记忆: peer?.kind==='group' ? this.notes.path(peer) : undefined };
  }

  pendingNoteChanges() {
    const peers=this.state.send ? this.state.grants : [];
    return { drafts:this.notes.drafts(peers) };
  }

  private save(next: Checkpoint) {
    const tmp = this.file + '.' + randomUUID() + '.tmp';
    try {
      writeFileSync(tmp, JSON.stringify({ ...next, callPolicy:this.notes.checkpoint(next.callPolicy!) }), { flag: 'wx', mode: 0o600, flush: true });
      renameSync(tmp, this.file);
      this.state = next;
    } finally {
      rmSync(tmp, { force: true });
    }
  }

  snapshot() {
    const { grants, send, binding, sources } = this.state;
    const pending = sources.filter(row => row.attempt && !row.attempt.hidden && !finished(row.attempt.state));
    return {
      binding, send, grants: grants.map(({ id, name, kind }) => ({ id, name, kind })),
      received: this.received, problem: this.problem, expired: this.expired,
      lastReceipt: this.lastReceipt?.text ?? '', pending: pending.length, timelineVersion:this.timeline.version,
      outstanding: pending.map(row => {
        const a=row.attempt!;
        const dest=row.privateRecipient ?? row.threadId;
        const review=a.state==='needs_review';
        const reason = a.problem==='mismatch' ? '回执与账号、聊天或发送编号不一致，未改动发送状态。' :
          a.problem==='missing' ? '微信组件中找不到这条回执，请在微信里核对。' :
          a.problem==='unavailable' ? '本次查询未完成，请稍后重试。' :
          review ? '微信未确认是否发送成功，请对照聊天记录。' : '仍在等待微信返回发送结果。';
        return {ref:row.ref, thread:dest, name:grants.find(g=>g.id===dest)?.name || '已接入会话',
          time:a.at ?? row.createdAt, checked:a.checked, review, reason, canLocate:row.threadId===dest && !row.recalled};
      }).reverse(),
    };
  }

  private get signal() { return this.controller.signal; }

  async records(method:string, args:unknown[]) {
    const [binding,thread,search,cursor,ref]=args;
    const check=()=>{
      this.signal.throwIfAborted();
      if (this.changing || binding!==this.state.binding) throw new Error('账号已变化，请刷新会话。');
    };
    check();
    if (method==='conversations') return this.timeline.conversations();
    if(method!=='messages') throw new Error('未知记录操作。');
    const source=typeof ref==='string'?this.source(ref):undefined;
    if(ref!=null && (!source?.attempt || finished(source.attempt.state) || source.attempt.hidden ||
      (source.privateRecipient && source.privateRecipient!==source.threadId))) throw new Error('这条回执已变化，请刷新。');
    const page=await this.timeline.history(thread,search,cursor,source?{
      thread:source.threadId, message:source.messageId}:undefined);
    check();
    return page;
  }

  acknowledge(binding:unknown,ref:unknown) {
    if(this.changing || binding!==this.state.binding || typeof ref!=='string') throw new Error('请重新打开当前账号。');
    const row=this.sourceForReceipt(ref);
    if(!row || row.attempt?.state!=='needs_review' || this.sending.has(ref)) throw new Error('回执状态已变化，请刷新。');
    row.attempt.hidden=true;
    this.save(this.state);
    if (this.lastReceipt?.ref === ref) this.lastReceipt = undefined;
    this.timeline.changed();
  }

  private sourceForReceipt(ref:string) { return this.state.sources.find(r=>r.ref===ref); }

  settle(events: readonly EventEnvelope[], outcome: 'delivered' | 'discarded') {
    this.computer.settle(events, outcome);
    if (outcome !== 'delivered') return;
    for (const e of events) {
      if (e.source !== 'wechatagent' || e.origin !== 'external') continue;
      this.wechatTurn = true;
      const meta = e.meta as { threadId?: string; messageId?: string } | undefined;
      if (e.type === 'wechatagent.message' && meta?.threadId && meta.messageId) {
        this.turnMessages.add(hash([this.state.binding, meta.threadId, meta.messageId]).slice(0, 24));
      }
    }
  }

  endTurn() {
    this.turnMessages.clear();
    this.wechatTurn = this.dialed = false;
    this.computer.endTurn();
    this.historyReader.endTurn();
    this.social.endTurn();
  }

  async nativeOperation(ref: string, args: Record<string, unknown>, signal: AbortSignal) {
    if (this.changing || this.expired) throw new Error('请先核对微信连接与聊天范围。');
    return this.social.invoke(ref, args, signal, {
      admin: () => this.computer.adminRequest(ref, signal),
      inHistory: id => !!this.historyReader.article(ref, id),
      article: async (id) => {
        const source = this.source(ref);
        const card = id === undefined ? undefined : this.historyReader.article(ref, id);
        const check = () => {
          signal.throwIfAborted();
          if (this.changing || this.source(ref) !== source) throw new Error('消息来源已变化。');
          if (id !== undefined && (!card || card.thread !== source.threadId || card !== this.historyReader.article(ref, id) ||
              this.state.sources.some(row => row.threadId === source.threadId && row.messageId === id && row.recalled))) {
            throw new Error('文章已撤回或来源变化，请重新查看本聊天历史。');
          }
        };
        check();
        const msg = await this.readMessage(id ?? source.messageId, source.threadId, signal);
        check();
        if (msg.recall || (card ? !this.historyReader.matchesArticle(ref, msg)
            : msg.direction !== 'incoming' || msg.serverId !== source.serverId)) throw new Error('文章来源已变化。');
        const kind = linkFields(msg).链接类型;
        if (kind === '文本网址' || kind === '网页分享卡片') {
          throw new Error('此消息是普通网址。阅读公开内容可直接使用浏览器，无需电脑操作核验。若要操作账号或查看私有内容，请按实际任务核验权限。');
        }
        if (msg.type !== 49) throw new Error('此编号没有公众号文章卡片。提到之前的链接时，先查原聊天历史。');
        return { id: msg.id, check };
      },
      stage: (handle, name) => {
        const allowed = new Set(this.state.sources.find(row => row.ref === ref && !row.recalled)?.handles);
        return this.media.stage(handle, name, allowed, signal);
      },
    });
  }

  taskSignal(signal?: AbortSignal) {
    return signal ? AbortSignal.any([this.signal, signal]) : this.signal;
  }

  async setCallPolicy(method: string, args: unknown[]) {
    if (this.changing || !this.state.send || args[0] !== this.state.binding) {
      throw new Error('账号或聊天范围已变化，请重新打开「聊天与通话」页。');
    }
    this.signal.throwIfAborted();
    if (method === 'policy') this.policy.update(args[1], args[2], args[3], args[4]);
    else if (method === 'adopt') {
      const peer=this.state.grants.find(p=>p.id===args[2]);
      if (!peer || this.state.callPolicy!.revision!==args[1]) throw new Error('记录已变化，请重新打开。');
      this.notes.transaction(()=>{
        this.notes.confirm(peer,args[3]);
        this.save({...this.state,callPolicy:{...this.state.callPolicy!,pending:[],revision:randomUUID()}});
      });
      this.computer.recheck();
    } else this.policy.decide(args[1], args[2]);
    await this.calls.recheck();
    return this.calls.snapshot();
  }

  async confirmAction(args: Record<string, unknown>, signal: AbortSignal) {
    if (this.changing || !this.state.send) throw new Error('暂不能确认微信操作。');
    const proposal = await this.computer.propose(args, signal, async (kind, { peer, sender }) => {
      const grant = this.policy.computerFor(peer, sender, Date.now());
      if (!grant) throw new Error('发言人未获授权。');
      return this.calls.prepareShare(args.callRef, kind, peer.id, sender, args.cameraIndex, () => {
        const current = this.policy.computerFor(peer, sender, Date.now());
        return current?.since === grant.since && current.grantId === grant.grantId && current.role === grant.role;
      });
    });
    if (proposal.verified) return proposal.verified;
    signal.throwIfAborted();
    if (!proposal.sender || !proposal.message) throw new Error('未能生成操作确认。');
    const receipt = await this.api.json<SendReceipt>(this.prefix + '/sends', signal,
      { threadId: proposal.sender, text: proposal.message }, hash(['confirm', this.state.binding, args.ref]));
    if (receipt.accountId !== this.account.id || receipt.destination !== proposal.sender ||
        !['queued', 'submitting', 'accepted'].includes(receipt.state)) {
      throw new Error('确认通知发送结果未知，不执行操作。');
    }
    return (proposal.inGroup ? '已在原群提示原发起人确认。' : '已私聊原发起人。') + '请等待确认事件，未确认不得执行。';
  }

  private async handleAction(peer: { id: string; name: string; kind: string }, sender: string, text: string, started: number) {
    const permission = this.policy.computerFor(peer, sender, started);
    if (!permission || !this.state.send || this.changing || this.signal.aborted) return false;
    if (/^(停止共享|停止共享画面|停止共享桌面|停止共享屏幕|关闭摄像头|停止共享摄像头)[。！!]?$/u.test(text.trim())) {
      const stopped = this.calls.stopSharing(sender, permission.role === '管理员');
      if (permission.role !== '获电脑授权的群成员') {
        await this.notifyDecision(sender, stopped ? '已停止微信远程共享。' : '没有可停止的微信远程共享。', randomUUID());
      }
      return true;
    }
    const answer = await this.computer.answer(peer, sender, text, started, this.signal);
    if (!answer) return false;
    if ('ref' in answer && answer.ref) {
      await this.host.pushEvent({
        type: 'wechatagent.confirmation', source: 'wechatagent', origin: 'external',
        ts: new Date().toISOString(), senderKey: senderKey(this.account.id, sender),
        text: JSON.stringify({ 操作确认: '发起人已确认。仅用下列编号调用 wechatagent_call_settings 读取本次范围。',
          核验编号: answer.ref }), meta: { computerRef: answer.ref },
      }, { trigger: 'flush' });
    }
    if (permission.role !== '获电脑授权的群成员') await this.notifyDecision(sender, answer.result, randomUUID());
    return true;
  }

  async proposePolicy(args: Record<string, unknown>, signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.changing || !this.state.send) throw new Error('请先保存接入聊天并允许回复。');
    const { ref, mode, ...request } = args;
    if (typeof ref === 'string' && mode === undefined && !Object.keys(request).length) return this.computer.verify(ref, signal);
    if (ref !== undefined && typeof ref !== 'string') throw new Error('需要有效的管理员原发言编号。');
    if (mode === 'scope') {
      if (typeof ref!=='string' || Object.keys(request).some(k=>k!=='grant')) throw new Error('请使用当前发言编号和约定编号。');
      return this.computer.verifyScope(ref,request.grant,signal);
    }
    const owner = typeof ref === 'string' ? await this.computer.manager(ref, signal) : undefined;
    owner?.check();
    if (mode !== undefined && mode !== 'ask') {
      if (!owner || typeof ref !== 'string') throw new Error('请传入管理员本轮原始发言的 ref。查询权限也需要提问者的回复编号或通话发言编号。');
      const source = this.state.sources.find(s => s.ref === ref);
      if (source?.attempt || this.sending.has(ref)) throw new Error('这条消息已有回复，不能更改管理结果的投递范围。');
      if (mode !== 'list') owner.consume();
      const result = this.policy.manage(owner.actor, owner.origin, mode, request);
      if (source) {
        source.privateRecipient = owner.actor.id;
        this.save(this.state);
        await this.calls.recheck().catch(() => { this.problem = '请核对当前通话状态。'; });
        return JSON.stringify({ 处理结果: result, 私聊通知: '尚未发送',
          提示: '请用 wechatagent_reply、当前 ref 和自己的话回答本人。程序会直接送到发起人私聊，不要引用或另发群消息。' });
      }
      const delivered = await this.notifyDecision(owner.actor.id, result, ref);
      return JSON.stringify({ 处理结果: result, 私聊通知: delivered ? '已提交' : '未确认', 提示: '不要再发一遍，不在群里或通话中公布。' });
    }
    const privileged = !!owner;
    const proposal = this.policy.propose(request, owner?.actor);
    if (!proposal.requestId || !proposal.approvers?.length) return proposal.info;
    const notifications = await Promise.allSettled(proposal.approvers.map(async approver => {
      const key = hash(['policy', proposal.requestId, approver.id]);
      const receipt = await this.api.json<SendReceipt>(this.prefix + '/sends', signal,
        { threadId: approver.id, text: proposal.message }, key);
      return receipt.destination === approver.id && receipt.accountId === this.account.id &&
        ['queued', 'submitting', 'accepted'].includes(receipt.state);
    }));
    return proposal.info + (notifications.some(r => r.status === 'fulfilled' && r.value)
      ? privileged ? '已私聊通知管理员。' : '已向管理员提交微信私聊通知。'
      : '微信通知未确认，可在本机「聊天与通话」页处理。');
  }

  async list(search: string, cursor: string) {
    // A fresh profile has a full address book before it has any chat history.
    // Each endpoint has its own opaque cursor. Do not restart an exhausted list.
    const offsets: Record<string, string> = cursor ? JSON.parse(cursor) : {};
    const next: Record<string, string> = {};
    const page = async <T>(route: string): Promise<T[]> => {
      if (cursor && !offsets[route]) return [];
      const query = new URLSearchParams({ limit: '50' });
      if (route === 'contacts') {
        query.set('relation', 'friend');
        query.set('blocked', 'false');
      }
      if (search) query.set('search', search);
      if (cursor) query.set('cursor', offsets[route]);
      const data = await this.api.json<{ items: T[]; nextCursor?: string }>(
        this.prefix + '/' + route + '?' + query, this.signal);
      if (data.nextCursor) next[route] = data.nextCursor;
      return data.items;
    };
    const [recent, contacts, groups] = await Promise.all([
      page<Thread>('threads'), page<Contact>('contacts'), page<Group>('groups'),
    ]);
    const rows = new Map<string, Thread>();
    const add = (id: string, kind: string, displayName: string | null) => {
      if (!id || id === this.account.ownUsername || rows.has(id)) return;
      const thread = { id, kind, displayName, accountId: this.account.id };
      rows.set(id, thread);
      this.learned.set(id, thread);
    };
    for (const t of recent) {
      if (t.accountId === this.account.id && isThread(t)) add(t.id, t.kind, t.displayName);
    }
    for (const person of contacts) {
      if (person.relation !== 'friend' || person.blocked ||
          ['system', 'business', 'group'].includes(person.classification?.category ?? '')) continue;
      add(person.username, 'direct', person.displayName);
    }
    for (const group of groups) {
      if (group.isInGroup !== false && group.roomId?.endsWith('@chatroom')) add(group.roomId, 'group', group.displayName);
    }
    const items = [...rows.values()].map(t => ({ id: t.id, name: t.displayName || t.id, kind: t.kind }));
    return { items, next: Object.keys(next).length ? JSON.stringify(next) : '', binding: this.state.binding };
  }

  async apply(binding: string, ids: string[], send: boolean) {
    if (this.changing) throw new Error('正在保存聊天范围。');
    if (binding !== this.state.binding || !Array.isArray(ids) || typeof send !== 'boolean' ||
        ids.some(id => typeof id !== 'string' || !id)) throw new Error('账号或选择已变化，请刷新。');
    this.changing = true;
    try {
      const previous = new Map(this.state.grants.map(g => [g.id, g]));
      const boundary = await this.api.json<{ nextCursor: string }>(
        this.prefix + '/events?newest=true&limit=1', this.signal);
      if (!/^\d{1,20}$/.test(boundary.nextCursor)) throw new Error('微信进度不可用。');
      const grants = [...new Set(ids)].map(id => {
        const current = previous.get(id);
        if (current && !this.expired) return current;
        const thread = this.learned.get(id);
        if (current) return { ...current, after: boundary.nextCursor };
        if (!thread) throw new Error('请选择已识别的聊天。');
        return { id, name: thread.displayName || id, kind: thread.kind, after: boundary.nextCursor };
      });
      this.signal.throwIfAborted();
      const restart = this.expired || !previous.size;
      const sources = restart ? [] : this.state.sources.filter(row => ids.includes(row.threadId) && (!row.privateRecipient || ids.includes(row.privateRecipient)))
        .map(row => send ? row : { ...row, replyAllowed: false });
      const policy = this.state.callPolicy!;
      const kept=retainPolicy(this.notes.view(policy,this.state.grants),ids,send);
      this.notes.transaction(()=>{
        this.notes.attach(grants);
        this.save({ ...this.state, grants, sources, send:send && grants.length>0,
          callPolicy:{...kept,rules:[]},cursor: restart ? boundary.nextCursor : this.state.cursor });
      });
      this.expired = false;
      this.computer.invalidate();
      this.timeline.reset();
      this.historyReader.endTurn();
      this.social.endTurn();
      this.problem = '';
      this.start();
      await this.calls.recheck();
    } finally {
      this.changing = false;
    }
  }

  start() {
    if (!this.state.grants.length) this.stream?.abort();
    if (this.readTask || this.signal.aborted || this.expired || !this.state.grants.length) return;
    this.stream = new AbortController();
    this.drainMedia();
    const signal = AbortSignal.any([this.signal, this.stream.signal]);
    this.readTask = this.listen(signal).finally(() => {
      this.readTask = undefined;
      this.stream = undefined;
      // A fresh selection may have arrived while the previous stream was closing.
      if (signal.aborted && !this.signal.aborted) this.start();
    });
  }

  async stop() {
    this.controller.abort();
    this.computer.invalidate();
    await Promise.all([this.readTask, this.calls.stop()]);
  }

  private async listen(signal: AbortSignal) {
    while (!signal.aborted && this.state.grants.length) {
      try {
        for await (const event of this.api.events(this.prefix, this.state.cursor, signal)) {
          if (signal.aborted || !this.state.grants.length) return;
          this.problem = '';
          await this.consume(event);
        }
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof NativeError && error.code === 'event_cursor_expired') {
          this.expired = true;
          this.problem = '微信事件已过期，请确认从当前时刻重新接收。';
          return;
        }
        this.problem = '微信事件流暂时中断，正在从上次进度恢复。';
      }
      await delay(1600, undefined, { signal }).catch(() => {});
    }
  }

  private async readMessage(id: string, threadId: string, signal: AbortSignal) {
    const msg = await this.api.json<Message>(this.prefix + '/messages/' + segment(id), signal);
    if (msg.id !== id || msg.threadId !== threadId || msg.accountId !== this.account.id) {
      throw new Error('微信消息的账号或聊天不匹配。');
    }
    return msg;
  }

  private async senderName(grant: Grant, senderId: string | null) {
    if (!senderId) return '微信系统';
    if (grant.kind === 'direct') return grant.id === senderId ? grant.name : senderId;
    const route = '/groups/' + segment(grant.id) + '/members/' + segment(senderId);
    const info = await this.api.json<{ member?: { roomDisplayName?: string; displayName?: string } }>(
      this.prefix + route, AbortSignal.any([this.signal, AbortSignal.timeout(2000)])).catch(() => null);
    return info?.member?.roomDisplayName || info?.member?.displayName || senderId;
  }

  private async consume(event: WechatEvent) {
    if (BigInt(event.cursor) <= BigInt(this.state.cursor)) return;
    const { data, cursor } = event;
    const destination = data.destination || data.threadId;
    if (['send.updated', 'job.updated'].includes(event.kind) && data.id && data.accountId === this.account.id && data.state && destination) {
      const target = this.state.sources.find(row => row.attempt?.id === data.id && (row.privateRecipient ?? row.threadId) === destination);
      if (target?.attempt && !finished(target.attempt.state)) {
        this.recordReceipt(target, normalizeReceipt({ ...data, id: data.id, state: data.state,
          threadId: destination, accountId: data.accountId }));
      }
    }
    const grant = this.state.grants.find(g => g.id === data.threadId);
    if (grant && BigInt(cursor) > BigInt(grant.after)) {
      if (event.kind.startsWith('message.')) this.timeline.changed();
      if (event.kind === 'message.recalled') {
        this.historyReader.forgetArticle(grant.id, data.messageId, data.serverId);
        const original = this.state.sources.find(row => row.threadId === grant.id &&
          (data.messageId ? row.messageId === data.messageId : row.serverId && row.serverId === data.serverId));
        if (original) {
          original.recalled = true;
          delete original.pendingMedia;
          this.save(this.state);
        }
        if (data.origin === 'live' || original) {
          await this.emit(grant, event, 'recall', { 提醒: '消息已撤回，勿再使用原文。', 撤回编号: original?.ref });
        }
      } else if (data.messageId && data.origin === 'live' &&
          ((event.kind === 'message.committed' && data.direction === 'incoming') ||
          (event.kind === 'message.updated' && data.change === 'file_upload_completed'))) {
        await this.incoming(grant, event, data.messageId);
      }
    }
    this.signal.throwIfAborted();
    if (BigInt(cursor) > BigInt(this.state.cursor)) {
      // Ignored events can be reread safely. Avoid flushing the whole file for each contact update.
      if (event.kind === 'message.recalled' || BigInt(cursor) % 64n === 0n) this.save({ ...this.state, cursor });
      else this.state.cursor = cursor;
    }
  }

  private async notifyDecision(recipient: string, text: string, ref: string) {
    // Administrative results always return to the verified sender, even for a group command.
    const [, receipt] = await Promise.all([
      this.calls.recheck().catch(() => { this.problem = '设置已更改，请核对当前通话状态。'; }),
      this.api.json<SendReceipt>(this.prefix + '/sends', this.signal, { threadId: recipient, text }, 'approval-' + ref)
        .catch(() => { this.problem = '审批已处理，微信确认消息未送达。'; }),
    ]);
    return !!receipt && receipt.accountId === this.account.id && receipt.destination === recipient &&
      ['queued','submitting','accepted'].includes(receipt.state);
  }

  private async incoming(grant: Grant, event: WechatEvent, id: string) {
    const ref = hash([this.state.binding, grant.id, id]).slice(0, 24);
    if (this.state.sources.some(row => row.ref === ref)) return;
    let msg: Message;
    try {
      msg = await this.readMessage(id, grant.id, this.signal);
    } catch (error) {
      if (error instanceof NativeError && [404, 410].includes(error.statusCode)) return;
      throw error;
    }
    if (msg.recall || msg.direction !== 'incoming' || msg.senderId === this.account.ownUsername) return;
    if (this.state.send && msg.senderId && msg.type === 1 && !msg.quote && !msg.mentions?.all &&
        !this.signal.aborted && this.state.grants.includes(grant)) {
      if (await this.handleAction(grant, msg.senderId, msg.body || '', Date.parse(msg.createdAt || ''))) {
        this.save({ ...this.state, cursor: event.cursor });
        return;
      }
      if (this.signal.aborted || !this.state.grants.includes(grant)) return;
      const decision = this.policy.fromChat(grant, msg.senderId, msg.body || '', msg.createdAt);
      if (decision) {
        this.save({ ...this.state, cursor: event.cursor });
        await this.notifyDecision(msg.senderId, decision, ref);
        return;
      }
    }
    if (msg.summary?.kind === 'file_upload' ||
        (msg.type === 49 && (msg.appMessageType === 74 || msg.appMessageType === 131))) return;
    if (!this.state.grants.includes(grant) || this.signal.aborted) return;
    const source: ReplySource = {
      ref, threadId: grant.id, messageId: id, serverId: msg.serverId, createdAt: Date.now(),
      replyAllowed: this.state.send,
    };
    if (mediaKind(msg)) {
      // Persist before downloading. A slow attachment must not stall the event stream or a recall.
      const adminGrant = msg.type === 34 && !msg.quote && source.replyAllowed
        ? this.policy.managerFor(grant, msg.senderId, msg.createdAt)?.grantId : undefined;
      source.pendingMedia = { cursor: event.cursor, createdAt: event.createdAt, adminGrant };
      this.save({ ...this.state, sources: [...this.state.sources, source].slice(-500), cursor: event.cursor });
      this.drainMedia();
      return;
    }
    await this.deliver(source, grant, event, msg);
    if (!this.state.grants.includes(grant) || this.signal.aborted) return;
    if (!this.state.send) source.replyAllowed = false;
    this.save({ ...this.state, sources: [...this.state.sources, source].slice(-500), cursor: event.cursor });
  }

  private drainMedia() {
    if (this.signal.aborted) return;
    for (const row of this.state.sources) {
      if (this.activeMedia.size >= 2) break;
      const grant = this.state.grants.find(g => g.id === row.threadId);
      if (!grant || !row.pendingMedia || row.recalled || this.activeMedia.has(row.threadId)) continue;
      this.activeMedia.add(row.threadId);
      void this.download(row, grant).catch(async () => {
        if (this.signal.aborted) return;
        this.problem = '有待接收的微信附件，正在恢复。';
        await delay(3000, undefined, { signal: this.signal }).catch(() => {});
      }).finally(() => {
        this.activeMedia.delete(row.threadId);
        this.drainMedia();
      });
    }
  }

  private async download(row: ReplySource, grant: Grant) {
    const pending = row.pendingMedia!;
    const signal = AbortSignal.any([this.signal, AbortSignal.timeout(65000)]);
    const event = { ...pending, data: { messageId: row.messageId }, kind: 'message.committed' };
    const current = () => this.state.sources.includes(row) && !row.recalled && !this.signal.aborted &&
      this.state.grants.includes(grant);
    try {
      const message = await this.readMessage(row.messageId, row.threadId, signal);
      const kind = mediaKind(message);
      if (kind && !message.recall && message.direction === 'incoming' && message.serverId === row.serverId) {
        const data = await this.media.receive(message, kind, signal).catch(() => undefined);
        const fresh = await this.readMessage(row.messageId, row.threadId, signal);
        if (current() && !fresh.recall && fresh.direction === 'incoming' && fresh.serverId === row.serverId) {
          // Only a freshly decoded original can be a command. Never parse a caption, fallback or model answer.
          if (kind === 'voice' && !fresh.mentions?.all && fresh.type === 34 && !fresh.quote && !message.quote && data?.transcript &&
              fresh.senderId && fresh.senderId === message.senderId && fresh.createdAt === message.createdAt &&
              row.replyAllowed && this.state.send) {
            const consumed = await this.handleAction(grant, fresh.senderId, data.transcript, Date.parse(fresh.createdAt || ''));
            if (!current()) return;
            const sameAuthority = pending.adminGrant &&
              this.policy.managerFor(grant, fresh.senderId, fresh.createdAt)?.grantId === pending.adminGrant;
            const decision = !consumed && sameAuthority &&
              this.policy.fromChat(grant, fresh.senderId, data.transcript, fresh.createdAt, true);
            if (consumed) {
              row.replyAllowed = false;
              delete row.pendingMedia;
              this.save(this.state);
              return;
            }
            if (decision) {
              row.replyAllowed = false;
              delete row.pendingMedia;
              this.save(this.state);
              await this.notifyDecision(fresh.senderId, decision, row.ref);
              return;
            }
          }
          const verifiedAudio = !!data?.transcript && kind === 'voice' && !message.quote &&
            message.senderId === fresh.senderId && message.createdAt === fresh.createdAt;
          await this.deliver(row, grant, event, fresh, data?.blobs ?? [], verifiedAudio ? data?.transcript : undefined);
        }
      }
    } catch (error) {
      if (!(error instanceof NativeError && [404, 410].includes(error.statusCode))) throw error;
    }
    if (current()) {
      delete row.pendingMedia;
      this.save(this.state);
    }
  }

  private async deliver(source: ReplySource, grant: Grant, event: WechatEvent, msg: Message,
    blobs?: BlobInput[], transcript?: string) {
    const sender = msg.summary?.kind === 'pat' ? msg.summary.fromId ?? msg.senderId : msg.senderId;
    const name = await this.senderName(grant, sender);
    if (!this.state.grants.includes(grant) || this.signal.aborted || source.recalled) return;
    const kind = mediaKind(msg);
    const notification = msg.type === 10000 || msg.summary?.kind === 'pat' || !msg.senderId;
    const identity = !notification && this.policy.identify(grant, msg.senderId);
    const body = transcript || messageText(msg);
    const packet = packetInfo(msg, this.account.ownUsername!);
    if (packet?.可查询 && msg.senderId && (grant.kind === 'group' || grant.id === msg.senderId)) {
      source.packet = { sender: msg.senderId, openable: packet.可尝试领取 && source.replyAllowed };
    }
    // A voice note may finish downloading during the next call. Bind by original arrival time.
    const callRef = this.calls.videoRefFor(grant.id, Date.parse(event.createdAt));
    const computer = source.replyAllowed && this.state.send && !notification && !!msg.senderId && !msg.quote && !msg.mentions?.all &&
      ((msg.type === 1 && !!msg.body?.trim()) || (msg.type === 34 && !!transcript)) &&
      this.computer.offer(source.ref, grant, msg.senderId, Date.parse(msg.createdAt || ''),
        () => source.replyAllowed && !source.recalled && this.state.send && !this.changing &&
          !this.signal.aborted && this.state.grants.includes(grant),
        async signal => {
          const original = await this.readMessage(source.messageId, grant.id, signal);
          return this.state.sources.includes(source) && original.direction === 'incoming' &&
            !original.recall && !original.quote && !original.mentions?.all && original.type === msg.type && original.senderId === msg.senderId &&
            original.serverId === msg.serverId && original.createdAt === msg.createdAt && original.body === msg.body;
        }, msg.type === 34 ? transcript : msg.body || '', callRef);
    const fields = {
      发送者: printable(name), 发送者标识: sender, 回复编号: source.ref,
      内容: body.length > 6000 ? body.slice(0, 6000).replace(/[\uD800-\uDBFF]$/, '') : body,
      ...linkFields(msg),
      ...(body.length > 6000 && { 正文未完: true }),
      允许回复: source.replyAllowed && this.state.send,
      ...(packet && { 红包: { ...packet, 可查询: !!source.packet, 可尝试领取: !!source.packet?.openable } }),
      ...(identity && { 管理员账号: identity.name, 待确认申请数: identity.pending }),
      ...this.noteRefs(grant.id,sender ?? undefined),
      ...(!notification && (msg.type === 1 || msg.type === 34 || msg.link?.url) &&
        this.computer.scopeFields(computer ? source.ref : undefined)),
      ...(computer && callRef && { 通话编号: callRef }),
      ...(computer && identity && { 可申请名单变更: true }),
      ...(kind && { 附件类型: labels[kind], 附件状态: blobs?.length ? '已附原件' : '原件暂不可用，可调用读取附件工具' }),
      ...(msg.summary?.targetsSelf && { 拍了拍你: true }),
      ...(msg.mentions?.userIds?.length && { 提及成员标识: msg.mentions.userIds }),
      ...(msg.mentions?.self && { 提及你: true }), ...(msg.mentions?.all && { 提及所有人: true }),
      ...(msg.quote?.embeddedText && { 引用: msg.quote.embeddedText.slice(0, 1000) }),
    };
    const delivered = await this.emit(grant, event, notification ? 'notice' : 'message', fields, blobs,
      notification || (grant.kind === 'direct' && sender !== grant.id) ? undefined : sender ?? undefined,
      computer ? source.ref : undefined, source.packet?.openable);
    if (delivered.blobs) source.handles = delivered.blobs.map(blob => blob.handle);
    this.received++;
  }

  private async emit(grant: Grant, event: WechatEvent, kind: string, fields: object, blobs?: BlobInput[], sender?: string,
    computerRef?: string, immediate = false) {
    const lane = hash([this.state.binding, grant.id]).slice(0, 16);
    const friend = sender && this.state.grants.find(g => g.kind === 'direct' && g.id === sender);
    return this.host.pushEvent({
      type: 'wechatagent.' + kind, source: 'wechatagent', origin: 'external',
      senderKey: sender ? senderKey(this.account.id, sender) : undefined, ts: event.createdAt, blobs,
      text: JSON.stringify({ 渠道: '微信', 类型: grant.kind === 'group' ? '群聊' : '私聊',
        会话: printable(grant.name), 会话编号: lane, ...fields,
        ...(friend && grant.kind === 'group' && { 已接入好友: printable(friend.name) }) }),
      meta: { eventCursor: event.cursor, messageId: event.data.messageId, threadId: grant.id, computerRef },
    }, { trigger: immediate ? 'flush' : 'debounce' });
  }

  private source(ref: string) {
    const source = this.state.sources.find(row => row.ref === ref);
    if (!source || source.recalled || !this.state.grants.some(grant => grant.id === source.threadId)) {
      throw new Error('消息已撤回、超出最近记录或聊天已移除。');
    }
    return source;
  }

  async history(ref: string, signal: AbortSignal, args: Record<string, unknown> = {}) {
    const source = this.source(ref);
    const grant = this.state.grants.find(g => g.id === source.threadId)!;
    return this.historyReader.read({
      ref, thread: grant.id, text: messageText,
      evidence: m => this.computer.contextRef(ref, hash([this.state.binding, grant.id, m.id]).slice(0, 24)),
      check: () => {
        this.signal.throwIfAborted();
        if (this.source(ref) !== source || !this.state.grants.includes(grant)) throw new Error('消息来源已变化。');
      },
      recalled: m => this.state.sources.some(s => s.threadId === grant.id && s.messageId === m.id && s.recalled),
      manager: m => m.direction === 'incoming' && m.type !== 10000
        ? this.policy.identify(grant, m.senderId)?.name : undefined,
    }, args, signal);
  }

  async attachment(ref: string, signal: AbortSignal) {
    const source = this.source(ref);
    const msg = await this.readMessage(source.messageId, source.threadId, signal);
    const kind = mediaKind(msg);
    if (!kind || msg.recall || msg.direction !== 'incoming') throw new Error('该消息没有可读取的附件。');
    const { blobs } = await this.media.receive(msg, kind, signal);
    const fresh = await this.readMessage(source.messageId, source.threadId, signal);
    this.signal.throwIfAborted();
    if (fresh.recall || fresh.serverId !== source.serverId || this.source(ref) !== source) throw new Error('原消息已失效。');
    source.attachmentHashes = blobs.flatMap(b => 'bytes' in b ? [createHash('sha256').update(b.bytes).digest('hex')] : []);
    this.save(this.state);
    return { text: '已取得这条消息的附件。', blobs };
  }

  async redPacket(ref: string, action: 'inspect' | 'open', signal: AbortSignal) {
    const source = this.source(ref);
    const packet = source.packet;
    if (!packet) throw new Error('请使用本账号收到的普通微信红包原消息编号。');
    const check = () => {
      signal.throwIfAborted();
      if (this.changing || this.source(ref) !== source) throw new Error('红包消息来源已变化。');
      if (action === 'open' && (!this.state.send || !source.replyAllowed || !packet.openable ||
          packet.attempted || this.expired)) throw new Error('本条不可领取或已尝试领取，请仅查询状态。');
    };
    check();
    const msg = await this.readMessage(source.messageId, source.threadId, signal);
    check();
    const info = packetInfo(msg, this.account.ownUsername!);
    if (!info?.可查询 || msg.recall ||
        msg.direction !== 'incoming' || msg.senderId !== packet.sender || msg.serverId !== source.serverId) {
      throw new Error('原红包已撤回或来源不匹配。');
    }
    if (action === 'open') {
      if (!info.可尝试领取) return JSON.stringify({ 结果: '不可领取', 状态: info.状态 });
      // Persist before dispatch. A lost response or a restart must not trigger another claim.
      packet.attempted = true;
      this.save(this.state);
    }
    try {
      const result = await this.api.packet(this.account.id, msg.id, action, signal);
      if (this.changing || this.source(ref) !== source) throw new Error('红包消息来源已变化。');
      return packetResult(msg.id, action, result);
    } catch (error) {
      signal.throwIfAborted();
      if (action === 'inspect') throw error;
      return packetUnknown;
    }
  }

  private async resolveContact(ref: unknown, chat: unknown, signal: AbortSignal) {
    if (ref !== undefined && typeof ref !== 'string') throw new Error('请使用当前消息的回复编号。');
    const source = typeof ref === 'string' ? this.source(ref) : undefined;
    const target = chat === undefined && source ? this.state.grants.find(p => p.id === source.threadId)! : this.target(chat);
    const check = () => {
      signal.throwIfAborted();
      this.signal.throwIfAborted();
      if (this.changing || !this.state.send || !this.state.grants.includes(target)) throw new Error('聊天授权已变化。');
      if (source ? !this.turnMessages.has(source.ref) || this.source(source.ref) !== source || !source.replyAllowed
        || source.privateRecipient || Date.now() - source.createdAt > 30 * 60000 : this.wechatTurn) {
        throw new Error('微信委托须使用当前发言的回复编号，不能使用历史消息或邀请编号。');
      }
    };
    check();
    const checkAdmin = source && target.id !== source.threadId
      ? await this.computer.adminRequest(source.ref, signal) : undefined;
    const validate = () => { check(); checkAdmin?.(); };
    validate();
    return { target, validate };
  }

  async dial(args: Record<string, unknown>, signal: AbortSignal) {
    const { ref, chat, kind, invitees } = args;
    if (kind !== 'voice' && kind !== 'video') throw new Error('请指定语音或视频通话。');
    const { target, validate } = await this.resolveContact(ref, chat, signal);
    const check = () => {
      validate();
      if (this.dialed) throw new Error('本轮已发起过通话，请勿重复拨号。');
    };
    check();
    const callRef = await this.calls.dial(target.id, kind, invitees, () => {
      check();
      this.dialed = true;
    });
    return JSON.stringify({ 通话编号: callRef, 状态: '已发起呼叫，等待接听。收到已接通事件后再说话。' });
  }

  async groupMembers(binding: unknown, thread: unknown, signal = this.signal) {
    const grant = this.state.grants.find(g => g.id === thread && g.kind === 'group');
    const check = () => {
      signal.throwIfAborted();
      this.signal.throwIfAborted();
      if (this.changing || binding !== this.state.binding || !this.state.send || !grant || !this.state.grants.includes(grant)) {
        throw new Error('请选择当前账号中已接入且允许回复的群聊。');
      }
    };
    check();
    const result = await this.members.list(grant!.id, signal);
    check();
    return result;
  }

  private target(chat: unknown) {
    if (typeof chat !== 'string' || !chat.trim()) throw new Error('请提供已接入的聊天编号。');
    const peers = this.state.grants.filter(p => shortId(p.id) === chat || p.name === chat);
    if (peers.length !== 1) throw new Error('无法唯一确定聊天，请用 wechatagent_call_settings 查询聊天编号。');
    return peers[0];
  }

  async findMembers(args: Record<string, unknown>, signal: AbortSignal) {
    const { ref, chat, search = '', offset = 0 } = args;
    if (typeof search !== 'string' || search.length > 128 || typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) {
      throw new Error('请检查搜索词和分页位置。');
    }
    const { target, validate } = await this.resolveContact(ref, chat, signal);
    const page = await this.groupMembers(this.state.binding, target.id, signal);
    validate();
    const q = search.trim().toLowerCase();
    const hits = page.items.filter(m => [m.name, m.nickname, m.id].some(n => n?.toLowerCase().includes(q)));
    return JSON.stringify({ members: hits.slice(offset, offset + 30), partial: page.partial,
      nextOffset: offset + 30 < hits.length ? offset + 30 : null });
  }

  async stickers(ref: string, signal: AbortSignal) {
    const source = this.source(ref);
    if (!this.state.send || !source.replyAllowed) throw new Error('微信回复已关闭。');
    const list = await this.media.saved(signal);
    if (this.source(ref) !== source || this.signal.aborted) throw new Error('聊天范围已变化。');
    return JSON.stringify(list.slice(0, 80));
  }

  async reply(ref: string, text: string, quote: boolean, signal: AbortSignal, media?: MediaRequest, mentions?: unknown) {
    if (!this.state.send) throw new Error('微信回复已关闭。');
    if (!media && (!text.trim() || Buffer.byteLength(text) > 16384)) throw new Error('请提供非空且不超过 16 KiB 的回复。');
    if (this.sending.has(ref)) throw new Error('本条回复正在提交，请勿重复调用。');
    const source = this.source(ref);
    const recipients = mentions === undefined ? undefined : memberIds(mentions, 128);
    if (recipients && (media || source.privateRecipient || !this.state.grants.some(g => g.id === source.threadId && g.kind === 'group'))) {
      throw new Error('只有发到原群的文字回复才能 @ 群成员。');
    }
    // Preserve the pre-0.4.5 digest for replies without mentions.
    const digest = media ? hash([media.kind, media.text, media.handle, media.name, media.stickerId]) :
      recipients ? hash([text, quote, recipients]) : hash([text, quote]);
    const key = 'coo-' + ref;
    this.sending.add(ref);
    try {
      if (source.attempt) {
        if (source.attempt.digest !== digest) throw new Error('这条消息已经提交过回复。');
        if (finished(source.attempt.state)) return receiptText(source.attempt.state);
        return await this.lookup(source, signal);
      }
      if (!source.replyAllowed) throw new Error('接收这条消息时未授权回复。');
      if (Date.now() - source.createdAt > 30 * 60000) throw new Error('本次回复已过期。');
      if (source.privateRecipient && (quote || media)) throw new Error('管理结果仅允许文字私聊，不引用原消息或附带媒体。');
      const localSources = this.state.sources.filter(row => !row.recalled && row.threadId === source.threadId);
      const handles = new Set(localSources.flatMap(row => row.handles || []));
      if (media?.handle?.startsWith('log:') && !handles.has(media.handle)) {
        const blob = this.host.blob?.(media.handle);
        if (blob) {
          const digest = createHash('sha256').update(blob.bytes).digest('hex');
          if (localSources.some(row => row.attachmentHashes?.includes(digest))) handles.add(media.handle);
        }
      }
      const prepared = media ? await this.media.prepare(media, handles, signal) : undefined;
      if (recipients) await this.members.verify(source.threadId, recipients, signal);
      const message = await this.readMessage(source.messageId, source.threadId, signal);
      if (message.recall || message.direction !== 'incoming' || message.serverId !== source.serverId) {
        throw new Error('微信原消息已失效。');
      }
      if (quote && (!message.serverId || message.serverId === '0')) throw new Error('原消息缺少引用凭据。');
      const accounts = await this.api.json<{ items: Account[] }>('/accounts', signal);
      const active = accounts.items.find(a => a.id === this.account.id && a.ownUsername === this.account.ownUsername);
      if (!active?.authenticated || active.connection !== 'online') throw new Error('微信账号已变化或离线。');
      signal.throwIfAborted();
      this.signal.throwIfAborted();
      if (!this.state.send || this.changing || this.source(ref) !== source) throw new Error('回复授权已变化。');
      const threadId = source.privateRecipient ?? source.threadId;
      if (source.privateRecipient && (message.senderId !== threadId || message.quote ||
          !this.state.grants.some(g => g.kind === 'direct' && g.id === threadId))) {
        throw new Error('管理员原发言或私聊已失效，未向其他聊天发送。');
      }
      const body = prepared ? { threadId, ...prepared } : {
        threadId, text, ...(recipients && { mentions: { userIds: recipients } }), ...(quote && { quote: { messageId: source.messageId, serverId: source.serverId } }),
      };
      // Persist before dispatch. A lost HTTP response only permits a lookup with this same key.
      source.attempt = { digest, state: 'submitting', at:Date.now() };
      this.save(this.state);
      let receipt: SendReceipt;
      try {
        receipt = normalizeReceipt(await this.api.json<SendReceipt | MediaJob>(this.prefix + '/sends', signal, body, key));
      } catch {
        return await this.lookup(source, signal);
      }
      const outcome = this.recordReceipt(source, receipt);
      if (!finished(receipt.state) && receipt.state !== 'needs_review') {
        // A status event may race the POST response. Query the same key, never submit again.
        await delay(250, undefined, { signal });
        return await this.lookup(source, signal);
      }
      return outcome;
    } finally {
      this.sending.delete(ref);
    }
  }

  // A late update can settle a hidden send, but must not put it back on the account card.
  private receiptFeedback(source: ReplySource, text: string) {
    if (!source.attempt?.hidden) this.lastReceipt = { ref: source.ref, text };
    return text;
  }

  private recordReceipt(source: ReplySource, receipt: SendReceipt, checked=false) {
    const a=source.attempt;
    if (!a || finished(a.state)) return receiptText(a?.state ?? '');
    if (!receipt.id || receipt.accountId!==this.account.id || receipt.destination!==(source.privateRecipient ?? source.threadId) ||
        (a.id && a.id!==receipt.id)) throw new Error('回执与原聊天不一致，请人工核对。');
    a.state=receipt.state || 'needs_review';
    a.id=receipt.id;
    if(receipt.createdAt && Number.isFinite(Date.parse(receipt.createdAt))) a.at=Date.parse(receipt.createdAt);
    a.problem=a.state==='needs_review'?'unknown':undefined;
    if (checked) a.checked=Date.now();
    if (!this.signal.aborted && this.state.sources.includes(source)) this.save(this.state);
    if (finished(a.state)) this.timeline.changed();
    return this.receiptFeedback(source, receiptText(a.state));
  }

  private async lookup(source: ReplySource, signal: AbortSignal) {
    const a=source.attempt!;
    const paths=['/sends/by-idempotency-key?key=coo-'+source.ref];
    if (a.id) paths.push('/sends/'+segment(a.id), '/media-jobs/'+segment(a.id));
    let problem:'missing'|'unavailable'|'mismatch'='missing';
    for (const path of paths) {
      let receipt:SendReceipt;
      try {
        receipt=normalizeReceipt(await this.api.json<SendReceipt|MediaJob>(this.prefix+path,signal));
      } catch(e) {
        signal.throwIfAborted();
        if (e instanceof NativeError && e.statusCode===404) continue;
        problem='unavailable';
        break;
      }
      signal.throwIfAborted();
      if (finished(a.state)) return receiptText(a.state);
      if (!receipt.id || receipt.accountId!==this.account.id || receipt.destination!==(source.privateRecipient ?? source.threadId) ||
          (a.id && a.id!==receipt.id)) { problem='mismatch'; break; }
      return this.recordReceipt(source,receipt,true);
    }
    // A failed read is not a new delivery result. Keep the id and allow later server updates.
    if (!finished(a.state) && this.state.sources.includes(source)) {
      a.problem=problem;
      a.checked=Date.now();
      if(!a.id || problem==='missing') a.state='needs_review';
      this.save(this.state);
    }
    return this.receiptFeedback(source, finished(a.state) ? receiptText(a.state) : '本次未取得有效回执，请核对微信，勿重复发送。');
  }

  checkReceipts() {
    if(!this.checking) this.checking = this.reconcile().finally(()=>{this.checking=undefined;});
    return this.checking;
  }

  private async reconcile() {
    const rows=this.state.sources.filter(r=>r.attempt && !r.attempt.hidden && !finished(r.attempt.state));
    let next=0;
    await Promise.all(Array.from({length:Math.min(4,rows.length)},async()=>{
      while(next<rows.length) {
        const row=rows[next++];
        this.signal.throwIfAborted();
        if(!this.sending.has(row.ref) && !this.changing && this.state.sources.includes(row)) {
          await this.lookup(row,this.signal);
        }
      }
    }));
    const states=rows.map(r=>r.attempt!);
    return {time:Date.now(),total:rows.length,accepted:states.filter(a=>a.state==='accepted').length,
      ended:states.filter(a=>finished(a.state) && a.state!=='accepted').length,
      review:states.filter(a=>a.state==='needs_review').length,
      problems:states.filter(a=>a.problem && a.problem!=='unknown').length};
  }
}
