import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { BlobInput } from 'cortico/core/types.ts';
import { Media, labels, mediaKind, normalizeReceipt, type ChatHost, type MediaJob, type MediaRequest } from './media.ts';
import type { Speech } from './av.ts';
import { Calls } from './calls.ts';
import { CallPolicy, type PolicyState } from './call-policy.ts';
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
  managerSince?: number;
  handles?: string[];
  attachmentHashes?: string[];
  pendingMedia?: { cursor: string; createdAt: string; adminSince?: number };
  attempt?: { digest: string; state: string; id?: string };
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
const finished = (state: string) => ['accepted', 'failed', 'cancelled', 'partial', 'expired'].includes(state);

export function messageText(message: Message) {
  const labels: Record<number, string> = {
    3: '图片', 34: '语音', 43: '视频', 47: '表情', 49: '分享或文件', 10000: '微信通知',
  };
  const content = message.body?.trim() || message.summary?.displayText || message.summary?.title;
  const text = content || '[' + (labels[message.type] ?? '消息类型 ' + message.type) + ']';
  return text.slice(0, 6000);
}

function receiptText(state: string) {
  switch (state) {
    case 'accepted': return '微信服务器已接受这条回复。';
    case 'failed': return '微信拒绝了这条回复。';
    case 'cancelled': return '发送已取消。';
    case 'partial': return '部分内容已发送，请查看微信，勿重复提交。';
    case 'expired': return '发送任务已过期。';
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
  private readonly media: Media;
  readonly calls: Calls;
  readonly policy: CallPolicy;
  private readonly activeMedia = new Set<string>();
  private readTask?: Promise<void>;
  private stream?: AbortController;
  private changing = false;
  received = 0;
  problem = '';
  expired = false;
  lastReceipt = '';

  constructor(
    private readonly api: NativeClient,
    private readonly account: Account,
    serverId: string,
    directory: string,
    private readonly host: ChatHost,
    speech: Speech,
    petPort: number,
    botName: string,
  ) {
    if (!account.authenticated || !account.ownUsername) throw new Error('等待微信确认账号。');
    this.prefix = '/accounts/' + segment(account.id);
    this.media = new Media(api, account.id, speech, host);
    const binding = hash([serverId, account.id, account.ownUsername]);
    mkdirSync(directory, { recursive: true });
    this.file = join(directory, binding + '.json');
    this.state = existsSync(this.file)
      ? JSON.parse(readFileSync(this.file, 'utf8'))
      : { binding, cursor: '0', grants: [], sources: [], send: false };
    if (this.state.binding !== binding || !/^\d{1,20}$/.test(this.state.cursor) ||
        !Array.isArray(this.state.grants) || !Array.isArray(this.state.sources) ||
        typeof this.state.send !== 'boolean') throw new Error('微信同步记录损坏，请核对数据目录。');
    if (!this.state.callPolicy) {
      const ids = this.state.autonomousCalls ?? [];
      this.state.callPolicy = { revision: randomUUID(), pending: [], rules: this.state.grants
        .filter(g => ids.includes(g.id)).map(g => ({ id: g.id, voice: true, video: true, approver: false })) };
      delete this.state.autonomousCalls;
      this.save(this.state);
    }
    this.policy = new CallPolicy(() => this.state.send ? this.state.grants : [],
      () => this.state.callPolicy!, callPolicy => this.save({ ...this.state, callPolicy }), botName);
    this.calls = new Calls(api, account.id, () => this.policy.peers(), host, speech, petPort,
      (peer, sender) => this.policy.identify(peer, sender), async (peer, sender, text, started) => {
        if (this.changing || this.signal.aborted || !this.state.send) return false;
        const result = this.policy.fromChat(peer, sender, text, new Date(started).toISOString(), true);
        if (!result) return false;
        await this.notifyDecision(sender, result, randomUUID());
        return true;
      });
  }

  private save(next: Checkpoint) {
    const tmp = this.file + '.' + randomUUID() + '.tmp';
    try {
      writeFileSync(tmp, JSON.stringify(next), { flag: 'wx', mode: 0o600, flush: true });
      renameSync(tmp, this.file);
      this.state = next;
    } finally {
      rmSync(tmp, { force: true });
    }
  }

  snapshot() {
    const { grants, send, binding, sources } = this.state;
    const pending = sources.filter(row => row.attempt && !finished(row.attempt.state));
    return {
      binding, send, grants: grants.map(({ id, name, kind }) => ({ id, name, kind })),
      received: this.received, problem: this.problem, expired: this.expired,
      lastReceipt: this.lastReceipt, pending: pending.length,
    };
  }

  private get signal() { return this.controller.signal; }

  taskSignal(signal?: AbortSignal) {
    return signal ? AbortSignal.any([this.signal, signal]) : this.signal;
  }

  async setCallPolicy(method: string, args: unknown[]) {
    if (this.changing || !this.state.send || args[0] !== this.state.binding) {
      throw new Error('账号或聊天范围已变化，请重新打开通话页。');
    }
    this.signal.throwIfAborted();
    if (method === 'policy') this.policy.update(args[1], args[2], args[3], args[4]);
    else if (method === 'manager') this.policy.setManager(args[1], args[2]);
    else this.policy.decide(args[1], args[2]);
    await this.calls.recheck();
    return this.calls.snapshot();
  }

  async proposePolicy(args: Record<string, unknown>, signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.changing || !this.state.send) throw new Error('请先保存接入聊天并允许回复。');
    const { ref, ...request } = args;
    let manager;
    if (request.approver !== undefined && typeof ref === 'string' && ref.startsWith('call:')) {
      manager = this.calls.managerForUtterance(ref);
    } else if (request.approver !== undefined) {
      if (typeof ref !== 'string') throw new Error('名单申请需要管理员账号本人的原消息或通话发言。');
      const source = this.source(ref);
      const peer = this.state.grants.find(p => p.id === source.threadId);
      if (!peer || !source.replyAllowed || source.managerSince === undefined || source.attempt ||
          Date.now() - source.createdAt > 600000) {
        throw new Error('请使用管理员账号最近发来的有效请求。');
      }
      const msg = await this.readMessage(source.messageId, source.threadId, signal);
      signal.throwIfAborted();
      if (this.changing || this.source(ref) !== source || !this.state.send || !this.state.grants.includes(peer) ||
          (msg.type !== 1 && msg.type !== 34) || msg.direction !== 'incoming' ||
          msg.quote || msg.recall || msg.serverId !== source.serverId) {
        throw new Error('无法核验管理员账号的原始消息。');
      }
      manager = this.policy.managerFor(peer, msg.senderId, msg.createdAt);
      if (manager?.since !== source.managerSince) throw new Error('管理员账号绑定已变化。');
    }
    const proposal = this.policy.propose(request, manager);
    if (!proposal.requestId || !proposal.approvers?.length) return proposal.info;
    const notifications = await Promise.allSettled(proposal.approvers.map(async approver => {
      const key = hash(['policy', proposal.requestId, approver.id]);
      const receipt = await this.api.json<SendReceipt>(this.prefix + '/sends', signal,
        { threadId: approver.id, text: proposal.message }, key);
      return receipt.destination === approver.id && receipt.accountId === this.account.id &&
        ['queued', 'submitting', 'accepted'].includes(receipt.state);
    }));
    return proposal.info + (notifications.some(r => r.status === 'fulfilled' && r.value)
      ? '已向授权人提交微信私聊通知。' : '微信通知未确认，可在本机通话页处理。');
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
      const sources = restart ? [] : this.state.sources.filter(row => ids.includes(row.threadId))
        .map(row => send ? row : { ...row, replyAllowed: false });
      const policy = this.state.callPolicy!;
      const rules = policy.rules.filter(rule => ids.includes(rule.id));
      const revoke = !send || policy.rules.some(r => r.approver && !ids.includes(r.id));
      this.save({ ...this.state, grants, sources, send: send && grants.length > 0,
        callPolicy: { revision: randomUUID(), rules,
          manager: policy.manager && ids.includes(policy.manager.id) ? policy.manager : undefined,
          pending: revoke ? [] : policy.pending.filter(p => ids.includes(p.target)) },
        cursor: restart ? boundary.nextCursor : this.state.cursor });
      this.expired = false;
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
      const target = this.state.sources.find(row => row.attempt?.id === data.id && row.threadId === destination);
      if (target?.attempt && !finished(target.attempt.state)) {
        this.recordReceipt(target, normalizeReceipt({ ...data, id: data.id, state: data.state,
          threadId: destination, accountId: data.accountId }));
      }
    }
    const grant = this.state.grants.find(g => g.id === data.threadId);
    if (grant && BigInt(cursor) > BigInt(grant.after)) {
      if (event.kind === 'message.recalled') {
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
    await Promise.all([
      this.calls.recheck().catch(() => { this.problem = '设置已更改，请核对当前通话状态。'; }),
      this.api.json(this.prefix + '/sends', this.signal, { threadId: recipient, text }, 'approval-' + ref)
        .catch(() => { this.problem = '审批已处理，微信确认消息未送达。'; }),
    ]);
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
      const adminSince = msg.type === 34 && !msg.quote && source.replyAllowed
        ? this.policy.managerFor(grant, msg.senderId, msg.createdAt)?.since : undefined;
      source.pendingMedia = { cursor: event.cursor, createdAt: event.createdAt, adminSince };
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
          if (kind === 'voice' && fresh.type === 34 && !fresh.quote && !message.quote && data?.transcript &&
              fresh.senderId && fresh.senderId === message.senderId && fresh.createdAt === message.createdAt &&
              row.replyAllowed && this.state.send && pending.adminSince !== undefined &&
              this.policy.managerFor(grant, fresh.senderId, fresh.createdAt)?.since === pending.adminSince) {
            const decision = this.policy.fromChat(grant, fresh.senderId, data.transcript, fresh.createdAt, true);
            if (decision) {
              row.replyAllowed = false;
              delete row.pendingMedia;
              this.save(this.state);
              await this.notifyDecision(fresh.senderId, decision, row.ref);
              return;
            }
          }
          await this.deliver(row, grant, event, fresh, data?.blobs ?? []);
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

  private async deliver(source: ReplySource, grant: Grant, event: WechatEvent, msg: Message, blobs?: BlobInput[]) {
    const sender = msg.summary?.kind === 'pat' ? msg.summary.fromId ?? msg.senderId : msg.senderId;
    const name = await this.senderName(grant, sender);
    if (!this.state.grants.includes(grant) || this.signal.aborted || source.recalled) return;
    const kind = mediaKind(msg);
    const notification = msg.type === 10000 || msg.summary?.kind === 'pat' || !msg.senderId;
    const identity = !notification && this.policy.identify(grant, msg.senderId);
    if (identity && source.replyAllowed && !msg.quote && (msg.type === 1 || (msg.type === 34 && blobs?.length)) &&
        this.policy.managerFor(grant, msg.senderId, msg.createdAt)) source.managerSince = identity.since;
    const fields = {
      发送者: printable(name), 发送者标识: sender, 回复编号: source.ref, 内容: messageText(msg),
      允许回复: source.replyAllowed && this.state.send,
      ...(identity && { 管理员账号: identity.name, 待确认申请数: identity.pending }),
      ...(source.managerSince !== undefined && { 可申请名单变更: true }),
      ...(kind && { 附件类型: labels[kind], 附件状态: blobs?.length ? '已附原件' : '原件暂不可用，可调用读取附件工具' }),
      ...(msg.summary?.targetsSelf && { 拍了拍你: true }),
      ...(msg.mentions?.self && { 提及你: true }), ...(msg.mentions?.all && { 提及所有人: true }),
      ...(msg.quote?.embeddedText && { 引用: msg.quote.embeddedText.slice(0, 1000) }),
    };
    const delivered = await this.emit(grant, event, notification ? 'notice' : 'message', fields, blobs,
      notification || (grant.kind === 'direct' && sender !== grant.id) ? undefined : sender ?? undefined);
    if (delivered.blobs) source.handles = delivered.blobs.map(blob => blob.handle);
    this.received++;
  }

  private async emit(grant: Grant, event: WechatEvent, kind: string, fields: object, blobs?: BlobInput[], sender?: string) {
    const lane = hash([this.state.binding, grant.id]).slice(0, 16);
    const friend = sender && this.state.grants.find(g => g.kind === 'direct' && g.id === sender);
    return this.host.pushEvent({
      type: 'wechatagent.' + kind, source: 'wechatagent', origin: 'external',
      senderKey: sender ? senderKey(this.account.id, sender) : undefined, ts: event.createdAt, blobs,
      text: JSON.stringify({ 渠道: '微信', 类型: grant.kind === 'group' ? '群聊' : '私聊',
        会话: printable(grant.name), 会话编号: lane, ...fields,
        ...(friend && grant.kind === 'group' && { 已接入好友: printable(friend.name) }) }),
      meta: { eventCursor: event.cursor, messageId: event.data.messageId, threadId: grant.id },
    }, { trigger: 'debounce' });
  }

  private source(ref: string) {
    const source = this.state.sources.find(row => row.ref === ref);
    if (!source || source.recalled || !this.state.grants.some(grant => grant.id === source.threadId)) {
      throw new Error('消息已撤回、超出最近记录或聊天已移除。');
    }
    return source;
  }

  async history(ref: string, signal: AbortSignal) {
    const source = this.source(ref);
    const page = await this.api.json<{ items: Message[] }>(
      this.prefix + '/threads/' + segment(source.threadId) + '/messages?limit=12', signal);
    this.signal.throwIfAborted();
    if (this.source(ref) !== source) throw new Error('消息来源已变化。');
    const grant = this.state.grants.find(g => g.id === source.threadId)!;
    return JSON.stringify(page.items.filter(m => m.accountId === this.account.id &&
      m.threadId === source.threadId && !m.recall).slice(0, 12).map(m => ({
        时间: m.createdAt, 发送者: m.direction === 'outgoing' ? '我' : m.senderId, 内容: messageText(m).slice(0, 500),
        管理员账号: m.direction === 'incoming' && m.type !== 10000
          ? this.policy.identify(grant, m.senderId)?.name : undefined,
      })));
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

  async stickers(ref: string, signal: AbortSignal) {
    const source = this.source(ref);
    if (!this.state.send || !source.replyAllowed) throw new Error('微信回复已关闭。');
    const list = await this.media.saved(signal);
    if (this.source(ref) !== source || this.signal.aborted) throw new Error('聊天范围已变化。');
    return JSON.stringify(list.slice(0, 80));
  }

  async reply(ref: string, text: string, quote: boolean, signal: AbortSignal, media?: MediaRequest) {
    if (!this.state.send) throw new Error('微信回复已关闭。');
    if (!media && (!text.trim() || Buffer.byteLength(text) > 16384)) throw new Error('请提供非空且不超过 16 KiB 的回复。');
    if (this.sending.has(ref)) throw new Error('本条回复正在提交，请勿重复调用。');
    const source = this.source(ref);
    const digest = media ? hash([media.kind, media.text, media.handle, media.name, media.stickerId]) : hash([text, quote]);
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
      if (!this.state.send || this.source(ref) !== source) throw new Error('回复授权已变化。');
      const body = prepared ? { threadId: source.threadId, ...prepared } : {
        threadId: source.threadId, text, ...(quote && { quote: { messageId: source.messageId, serverId: source.serverId } }),
      };
      // Persist before dispatch. A lost HTTP response only permits a lookup with this same key.
      source.attempt = { digest, state: 'submitting' };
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

  private recordReceipt(source: ReplySource, receipt?: SendReceipt) {
    if (source.attempt && finished(source.attempt.state)) return receiptText(source.attempt.state);
    if (receipt && (!receipt.id || receipt.accountId !== this.account.id || receipt.destination !== source.threadId ||
        (source.attempt?.id && source.attempt.id !== receipt.id))) {
      throw new Error('回执与原聊天不一致，请人工核对。');
    }
    const state = receipt?.state || 'needs_review';
    if (source.attempt) {
      source.attempt.state = state;
      if (receipt?.id) source.attempt.id = receipt.id;
    }
    this.lastReceipt = receiptText(state);
    if (!this.signal.aborted) this.save(this.state);
    return this.lastReceipt;
  }

  private async lookup(source: ReplySource, signal: AbortSignal) {
    const path = this.prefix + '/sends/by-idempotency-key?key=coo-' + source.ref;
    const receipt = await this.api.json<SendReceipt | MediaJob>(path, signal).catch(() => undefined);
    return this.recordReceipt(source, receipt && normalizeReceipt(receipt));
  }

  async checkReceipts() {
    for (const row of this.state.sources.filter(r => r.attempt && !finished(r.attempt.state)).slice(-20)) {
      if (!this.sending.has(row.ref)) await this.lookup(row, this.signal);
      this.signal.throwIfAborted();
    }
  }
}
