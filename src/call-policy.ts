import { randomInt, randomUUID, createHash } from 'node:crypto';

export interface Rule {
  id: string;
  voice: boolean;
  video: boolean;
  approver: boolean;
}
interface Change {
  id: string;
  code: string;
  target: string;
  created: number;
  voice: boolean;
  video: boolean;
  approver?: boolean;
  expires: number;
}
export interface PolicyState {
  manager?: { id: string; since: number };
  rules: Rule[];
  pending: Change[];
  revision: string;
}
interface Contact { id: string; name: string; kind: string }

function label(peer: Contact) {
  return peer.name.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, ' ').slice(0, 70);
}

function code() {
  return randomInt(10000000, 100000000).toString();
}

function shortId(id: string) {
  return createHash('sha256').update(id).digest('hex').slice(0, 12);
}

// Voice engines may return digits in Chinese, as full-width numerals or separated by pauses.
function approval(text: string) {
  if (text.length > 100) return;
  const match = /^(同意|拒绝|批准|确认)[，, ]*(?:(?:确认码|编号)(?:是)?[，, ]*)?([0-9零〇一幺二两三四五六七八九 ，,、-]+)[。！!.]?$/u
    .exec(text.trim().normalize('NFKC'));
  if (!match) return;
  const digits = match[2].replace(/[ ，,、-]/gu, '').replace(/[〇]/gu, '0').replace(/幺/gu, '1').replace(/两/gu, '2')
    .replace(/[零一二三四五六七八九]/gu, ch => String('零一二三四五六七八九'.indexOf(ch)));
  if (/^\d{8}$/.test(digits)) return { code: digits, accept: match[1] !== '拒绝' };
}

function changeText(peer: Contact, before: Rule, after: Pick<Change, 'voice' | 'video' | 'approver'>) {
  if (after.approver !== undefined) return '好友「' + label(peer) + '」 · ' +
    (after.approver ? '加入授权人名单' : '移出授权人名单');
  const edits = [];
  if (before.voice !== after.voice) edits.push((after.voice ? '开启' : '关闭') + '语音通话');
  if (before.video !== after.video) edits.push((after.video ? '开启' : '关闭') + '视频通话');
  return (peer.kind === 'group' ? '群聊' : '好友') + '「' + label(peer) + '」 · ' + edits.join('、');
}

// Only complete, standalone instructions can change settings. The model can propose, never approve.
function adminCommand(text: string) {
  if (text.length > 200 || /[\r\n]/.test(text.trim())) return null;
  const line = text.trim().replace(/^(?:请)?(?:帮我|给我)?\s*/u, '')
    .replace(/[。！!.]$/u, '').trim();
  if (/^(?:查[看询]|看看|列出)?(?:当前的?)?(?:微信)?授权人(?:名单|列表|有哪些|都有谁|是谁)[？?]?$/u.test(line)) {
    return { action: 'list' } as const;
  }
  if (/[？?]/.test(line) || /^(?:不要|不能|别|不同意|不要再|不必|如果|假如|比如|要是)/u.test(line)) return null;
  const toggle = /^(开启|打开|关闭|停用)\s*(.+?)的(语音|视频)通话(?:权限|开关)?$/u.exec(line);
  if (toggle) return { action: 'toggle', target: toggle[2].trim(), field: toggle[3] === '语音' ? 'voice' : 'video',
    enabled: ['开启', '打开'].includes(toggle[1]) } as const;
  const add = /^(?:把|将)?(.+?)(?:设为|设成|设置为|添加为|加入|加到|添加到|加为)(?:微信)?授权人(?:名单|列表)?(?:里|中)?$/u.exec(line)
    ?? /^(?:添加|增加|新增)授权人\s*(.+)$/u.exec(line);
  const remove = /^(?:把|将)?(.+?)从(?:微信)?授权人(?:名单|列表)?(?:里|中)?(?:移除|删除|移出|去掉)$/u.exec(line)
    ?? /^(?:取消|撤销)(.+?)的授权人(?:身份|资格|权限)$/u.exec(line)
    ?? /^(?:删除|移除|取消|撤销)授权人\s*(.+)$/u.exec(line);
  const target = (add?.[1] ?? remove?.[1])?.trim();
  if (!target || /[\r\n？?]/.test(target)) return null;
  return { action: 'change', target, enabled: !!add } as const;
}

// Identity comes from WeChat, never the name a speaker uses or the words in a transcript.
export class CallPolicy {
  constructor(private readonly contacts: () => Contact[], private readonly read: () => PolicyState,
    private readonly store: (next: PolicyState) => void, private readonly botName = '') {}

  private current() {
    const state = this.read();
    return { ...state, pending: state.pending.filter(p => p.expires > Date.now()) };
  }

  peers() {
    const { rules } = this.read();
    return this.contacts().map(peer => ({
      name: peer.name, kind: peer.kind, ...this.rule(peer.id, rules),
    }));
  }

  private rule(id: string, rules = this.read().rules) {
    return rules.find(r => r.id === id) ?? { id, voice: false, video: false, approver: false };
  }

  snapshot() {
    const { pending, revision } = this.current();
    return { revision, managerId: this.read().manager?.id ?? '', pendingChanges: pending.flatMap(p => {
      const peer = this.contacts().find(c => c.id === p.target);
      return peer ? [{ id: p.id, text: changeText(peer, this.rule(p.target), p), target: peer.id, expires: p.expires }] : [];
    }) };
  }

  private commit(state: PolicyState) {
    this.store({ ...state, revision: randomUUID() });
  }

  setManager(revision: unknown, id: unknown) {
    const state = this.current();
    if (revision !== state.revision) throw new Error('名单已变化，请刷新后重试。');
    if (id !== '' && (typeof id !== 'string' ||
        !this.peers().some(p => p.kind === 'direct' && p.id === id && p.approver))) {
      throw new Error('请选择一位已授权的好友。');
    }
    this.commit({ ...state, manager: id ? { id, since: Date.now() } : undefined,
      pending: state.pending.filter(p => p.approver === undefined) });
  }

  identify(peer: Contact, sender: string | null) {
    const manager = this.read().manager;
    if (!manager || !sender || manager.id !== sender || !this.rule(sender).approver ||
        (peer.kind !== 'group' && (peer.kind !== 'direct' || peer.id !== sender))) return;
    const contacts = this.contacts();
    if (!contacts.some(c => c.kind === peer.kind && c.id === peer.id)) return;
    const contact = contacts.find(c => c.kind === 'direct' && c.id === sender);
    if (contact) return { ...manager, name: label(contact), pending: this.current().pending.length };
  }

  managerFor(peer: Contact, sender: string | null, sentAt: string | null) {
    const manager = this.identify(peer, sender);
    const timestamp = Date.parse(sentAt || '');
    if (!manager || !Number.isFinite(timestamp) ||
        timestamp + 1000 < manager.since || timestamp > Date.now() + 60000 ||
        Date.now() - timestamp > 600000) return undefined;
    return manager;
  }

  private directTargets(value: string) {
    return this.contacts().filter(p => p.kind === 'direct' && (p.name === value || shortId(p.id) === value));
  }

  private manage(text: string) {
    const decision = /^(同意|拒绝|批准|确认)[，, ]*(.+)$/u.exec(text.trim());
    const command = adminCommand(decision?.[2] ?? text);
    if (!command) return null;
    const state = this.current();
    if (command.action === 'list') {
      const names = this.peers().filter(p => p.approver && p.kind === 'direct')
        .map(p => label(p) + (p.id === state.manager?.id ? '（管理员）' : ''));
      return '当前授权人：' + names.join('、');
    }
    const targets = command.action === 'toggle'
      ? this.contacts().filter(p => p.name === command.target || shortId(p.id) === command.target)
      : this.directTargets(command.target);
    if (!targets.length) return null;
    if (targets.length > 1) return '找到多个同名聊天。请核对微信账号后用对应编号替换姓名：\n' +
      targets.map(p => p.id + ' · ' + shortId(p.id)).join('\n');
    const target = targets[0];
    if (decision?.[1] === '拒绝') {
      const pending = state.pending.find(p => p.target === target.id && (command.action === 'toggle'
        ? p.approver === undefined && p[command.field] === command.enabled &&
          p[command.field] !== this.rule(target.id)[command.field]
        : p.approver === command.enabled));
      return pending ? this.decide(pending.id, false) : '没有匹配的待确认申请，未更改设置。';
    }
    if (command.action === 'toggle') {
      this.update(state.revision, target.id, command.field, command.enabled);
      return '已' + (command.enabled ? '开启' : '关闭') + '「' + label(target) + '」的' +
        (command.field === 'voice' ? '语音' : '视频') + '通话。';
    }
    if (target.id === state.manager?.id) return '管理员账号请在本机通话页修改。';
    if (this.rule(target.id).approver === command.enabled) {
      if (state.pending.some(p => p.target === target.id && p.approver !== undefined)) {
        this.commit({ ...state, pending: state.pending.filter(p => p.target !== target.id) });
      }
      return label(target) + (command.enabled ? '已经是授权人。' : '目前不在授权人名单中。');
    }
    this.update(state.revision, target.id, 'approver', command.enabled);
    return '已将「' + label(target) + '」' + (command.enabled ? '加入授权人名单。' : '移出授权人名单。');
  }

  update(revision: unknown, id: unknown, field: unknown, enabled: unknown) {
    const state = this.current();
    const peer = this.contacts().find(p => p.id === id);
    if (revision !== state.revision || !peer || typeof enabled !== 'boolean' ||
        (field !== 'voice' && field !== 'video' && field !== 'approver')) throw new Error('设置已变化，请刷新后重试。');
    if (field === 'approver' && peer.kind !== 'direct') throw new Error('只能将已接入的好友设为授权人。');
    const next = { ...this.rule(peer.id), [field]: enabled };
    const revoked = field === 'approver' && !enabled;
    this.commit({
      ...state, rules: [...state.rules.filter(r => r.id !== id), next],
      manager: revoked && state.manager?.id === id ? undefined : state.manager,
      // Retire requests affected by the change. Independent codes must keep their original meaning.
      pending: state.pending.filter(p => {
        if (p.approver !== undefined) return field !== 'approver' || (p.target !== id && !(revoked && state.manager?.id === id));
        return !revoked && (field === 'approver' || p.target !== id);
      }),
    });
  }

  propose(args: Record<string, unknown>, managerMessage?: { id: string; since: number }) {
    const roster = args.approver !== undefined;
    const keys = roster ? ['chat', 'approver'] : ['chat', 'voice', 'video'];
    if (Object.keys(args).some(key => !keys.includes(key))) throw new Error('请一次只申请一种设置。');
    const state = this.current();
    if (roster && (!managerMessage || managerMessage.id !== state.manager?.id ||
        managerMessage.since !== state.manager.since || typeof args.approver !== 'boolean')) {
      throw new Error('需要核验管理员账号发来的原始消息或通话发言。');
    }
    const contacts = this.contacts();
    if (!Object.keys(args).length) {
      return { info: JSON.stringify(this.peers().map(p => ({
        聊天编号: shortId(p.id), 名称: label(p), 类型: p.kind, 语音: p.voice, 视频: p.video,
      }))) };
    }
    const targets = roster ? this.directTargets(String(args.chat))
      : contacts.filter(p => p.name === args.chat || shortId(p.id) === args.chat);
    if (targets.length !== 1) throw new Error('请选择唯一的已接入聊天编号。');
    const peer = targets[0];
    const before = this.rule(peer.id);
    if (roster && peer.id === state.manager?.id) throw new Error('管理员账号请在本机通话页修改。');
    const voice = args.voice === undefined ? before.voice : args.voice;
    const video = args.video === undefined ? before.video : args.video;
    if (typeof voice !== 'boolean' || typeof video !== 'boolean') throw new Error('请明确开启或关闭。');
    if (roster ? before.approver === args.approver : before.voice === voice && before.video === video) {
      return { info: '当前设置已经符合要求。' };
    }
    if (state.pending.some(p => p.target === peer.id)) return { info: '这个聊天已有申请等待授权。' };
    if (state.pending.length >= 5) throw new Error('请先处理待审批的申请。');
    let challenge = code();
    while (state.pending.some(p => p.code === challenge)) challenge = code();
    const created = Date.now();
    const request = { id: randomUUID(), target: peer.id, voice, video, code: challenge, created, expires: created + 600000,
      ...(roster && { approver: args.approver as boolean }) };
    const approvers = this.peers().filter(p => p.kind === 'direct' && p.approver &&
      (!roster || p.id === state.manager?.id));
    this.commit({ ...state, pending: [...state.pending, request] });
    const summary = changeText(peer, before, request);
    return {
      info: '已申请' + summary + '，等待授权，尚未生效。',
      requestId: request.id, approvers,
      message: [roster ? '请确认授权人名单变更' : '微信助手申请修改通话权限', summary, '聊天 ID：' + peer.id,
        '申请有效期 10 分钟。可私聊回复「同意 ' + challenge + '」或「拒绝 ' + challenge + '」。',
        '管理员也可直接说清对象和操作，或在已接入的群聊和通话中使用确认码。'].join('\n'),
    };
  }

  fromChat(peer: Contact, sender: string | null, text: string, sentAt: string | null, spoken = false) {
    const manager = this.managerFor(peer, sender, sentAt);
    if (manager) {
      const line = text.trim();
      const name = this.botName.trim();
      if (name) {
        for (const prefix of ['@' + name, name]) {
          if (line.startsWith(prefix)) {
            const tail = line.slice(prefix.length);
            if (/^[，,、\s]/u.test(tail)) text = tail.replace(/^[，,、\s]+/u, '');
            break;
          }
        }
      }
      const direct = this.manage(text);
      if (direct) return direct;
    }
    // A code selects a proposal. It never authenticates the speaker.
    if (!manager && (spoken || peer.kind !== 'direct' || sender !== peer.id || !this.rule(peer.id).approver)) return null;
    const match = approval(text);
    if (!match) return null;
    const request = this.current().pending.find(p => p.code === match.code);
    if (request?.approver !== undefined && !manager) {
      return '只有管理员账号可以确认授权人变更。';
    }
    const timestamp = Date.parse(sentAt || '');
    if (!request || !Number.isFinite(timestamp) || timestamp > Date.now() + 60000 ||
        timestamp + 1000 < request.created || timestamp >= request.expires) {
      return '这条申请已处理、无效或已过期。';
    }
    return this.decide(request.id, match.accept);
  }

  decide(id: unknown, approve: unknown) {
    const state = this.current();
    const request = state.pending.find(p => p.id === id);
    const peer = this.contacts().find(p => p.id === request?.target);
    if (!peer || !request || typeof approve !== 'boolean') throw new Error('申请已失效，请刷新。');
    const before = this.rule(peer.id);
    if (request.approver !== undefined && approve) {
      if (peer.id === state.manager?.id) throw new Error('请在本机修改管理员账号。');
      this.update(state.revision, peer.id, 'approver', request.approver);
      return '已批准并生效：' + changeText(peer, before, request);
    }
    const updated = { ...before, voice: request.voice, video: request.video };
    const rules = approve ? [...state.rules.filter(r => r.id !== peer.id), updated] : state.rules;
    this.commit({ ...state, rules, pending: state.pending.filter(p => p.id !== id) });
    return (approve ? '已批准并生效：' : '已拒绝：') + changeText(peer, before, request);
  }
}
