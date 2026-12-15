import { randomInt, randomUUID, createHash } from 'node:crypto';

type Grant = { id: string; since: number };
export interface LimitedGrant extends Grant { text: string; expires?: number; by: string }
export interface Rule {
  scopes?: LimitedGrant[];
  id: string;
  voice: boolean;
  video: boolean;
  adminGrant?: Grant;
  computerSince?: number;
  paymentGrant?: Grant;
}
const names = { voice: '语音通话', video: '视频通话', computer: '电脑操作', payment: '支付', admin: '管理员' };
type Permission = keyof typeof names;
interface Change {
  id: string;
  code: string;
  target: string;
  field: Permission;
  enabled: boolean;
  created: number;
  expires: number;
  issuer?: string;
  localOnly: boolean;
}
export interface PolicyState {
  version: 2;
  reviewAdmin?: boolean;
  rules: Rule[];
  pending: Change[];
  revision: string;
}
interface Contact { id: string; name: string; kind: string }
export type Admin = Grant & { grantId: string; name: string; pending: number };

const fresh = (): Grant => ({ since: Date.now(), id: randomUUID() });
const blank = (id: string): Rule => ({ id, voice: false, video: false });

export function migratePolicy(old: Partial<PolicyState> & { manager?: {id: string; since: number} }, contacts: Contact[]): PolicyState {
  // The 0.2.6 manager only administered calls. Never turn it into account-wide authority.
  // An unknown newer format must not be overwritten on a downgrade.
  if (old.version !== undefined) throw new Error('不支持此权限记录版本，请使用对应的新版微信助手。');
  const selected = new Set(contacts.map(p => p.id));
  const rules = (old.rules ?? []).filter(r => selected.has(r.id))
    .map(({ id, voice, video }) => ({ id, voice: voice === true, video: video === true }));
  const reviewAdmin = !!old.manager || !!old.rules?.some(r => 'approver' in r && r.approver === true);
  return { version: 2, rules, pending: [], revision: randomUUID(), reviewAdmin };
}

export function retainPolicy(state: PolicyState, ids: string[], send: boolean): PolicyState {
  const rules = state.rules.filter(r => ids.includes(r.id));
  const removed = state.rules.some(r => r.adminGrant && !ids.includes(r.id));
  return { version: 2, rules, revision: randomUUID(), reviewAdmin: state.reviewAdmin,
    pending: send && !removed ? state.pending.filter(p => ids.includes(p.target)) : [] };
}

function label(peer: Contact) {
  return peer.name.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, ' ').slice(0, 70);
}

function code() {
  return randomInt(10000000, 100000000).toString();
}

export function shortId(id: string) {
  return createHash('sha256').update(id).digest('hex').slice(0, 12);
}

// Voice engines may return digits in Chinese, as full-width numerals or separated by pauses.
export function approval(text: string) {
  if (text.length > 100) return;
  const match = /^(同意|拒绝|批准|确认)[，, ]*(?:(?:确认码|编号)(?:是)?[，, ]*)?([0-9零〇一幺二两三四五六七八九 ，,、-]+)[。！!.]?$/u
    .exec(text.trim().normalize('NFKC'));
  if (!match) return;
  const digits = match[2].replace(/[ ，,、-]/gu, '').replace(/[〇]/gu, '0').replace(/幺/gu, '1').replace(/两/gu, '2')
    .replace(/[零一二三四五六七八九]/gu, ch => String('零一二三四五六七八九'.indexOf(ch)));
  if (/^\d{8}$/.test(digits)) return { code: digits, accept: match[1] !== '拒绝' };
}

function describe(peer: Contact, field: Permission, enabled: boolean) {
  const target = '「' + label(peer) + '」';
  if (field === 'admin') return (enabled ? '设为管理员' : '取消管理员') + ' · ' + target +
    (enabled ? '（拥有全部权限，含支付和任免管理员）' : '');
  return (enabled ? '开启' : '关闭') + target + '的' + names[field] +
    (peer.kind === 'group' && enabled && ['computer', 'payment'].includes(field) ? '（本群所有成员，含新加入者）' : '');
}

export class CallPolicy {
  constructor(private readonly contacts: () => Contact[], private readonly read: () => PolicyState,
    private readonly store: (next: PolicyState, by: string) => void, private readonly readRule?: (id:string)=>Rule|undefined) {}

  private current() {
    const state = this.read();
    return { ...state, pending: state.pending.filter(p => p.expires > Date.now()) };
  }
  private rule(id: string, rules?:Rule[]) {
    if (!rules && this.readRule) return this.readRule(id) ?? blank(id);
    return (rules??this.read().rules).find(r=>r.id===id) ?? blank(id);
  }
  private commit(state: PolicyState, by = '本机') { this.store({ ...state, revision: randomUUID() }, by); }
  private direct(id: string) { return this.contacts().find(p => p.kind === 'direct' && p.id === id); }
  private known(peer: Contact) { return this.contacts().some(p => p.kind === peer.kind && p.id === peer.id); }
  private adminGrant(id: string) { return this.direct(id) ? this.rule(id).adminGrant : undefined; }

  peers() {
    const rules=this.read().rules;
    return this.contacts().map(peer => {
      const rule = this.rule(peer.id,rules);
      const admin = peer.kind === 'direct' && !!rule.adminGrant;
      const computer = admin || !!rule.computerSince;
      return { ...peer, admin, voice: admin || rule.voice, video: admin || rule.video,
        computer, payment: admin || (computer && !!rule.paymentGrant) };
    });
  }

  snapshot() {
    const { pending, revision, reviewAdmin } = this.current();
    return { revision, reviewAdmin: !!reviewAdmin, adminCount: this.peers().filter(p => p.admin).length, pendingChanges: pending.flatMap(p => {
      const peer = this.contacts().find(c => c.id === p.target);
      return peer ? [{ id: p.id, text: describe(peer, p.field, p.enabled), target: peer.id, expires: p.expires }] : [];
    }) };
  }

  private validate(peer: Contact, field: Permission, enabled: boolean) {
    if (field === 'admin' && peer.kind !== 'direct') return '只有已接入的好友可以成为管理员。';
    if (field !== 'admin' && this.adminGrant(peer.id)) return '管理员自动拥有全部权限，单独限制前需先撤销管理员身份。';
    if (field === 'payment' && enabled && !this.rule(peer.id).computerSince) return '请先为这个聊天开启电脑操作。';
  }

  update(revision: unknown, id: unknown, key: unknown, enabled: unknown, by = '本机') {
    const state = this.current();
    const peer = this.contacts().find(p => p.id === id);
    if (state.revision !== revision || !peer || typeof enabled !== 'boolean' ||
        typeof key !== 'string' || !Object.hasOwn(names, key)) throw new Error('设置已变化，请刷新后重试。');
    const field = key as Permission;
    const err = this.validate(peer, field, enabled);
    if (err) throw new Error(err);
    const next = { ...this.rule(peer.id) };
    const revoked = field === 'admin' && !enabled ? next.adminGrant?.id : undefined;
    if (field === 'admin') {
      if (enabled) next.adminGrant ??= fresh();
      else delete next.adminGrant;
    } else if (field === 'computer') {
      if (enabled) next.computerSince ??= Date.now();
      else { delete next.computerSince; delete next.paymentGrant; }
    } else if (field === 'payment') {
      if (enabled) next.paymentGrant ??= fresh();
      else delete next.paymentGrant;
    } else next[field] = enabled;
    const rules = [...state.rules.filter(r => r.id !== id), next];
    this.commit({ ...state, rules, reviewAdmin: field === 'admin' && enabled ? false : state.reviewAdmin,
      pending: state.pending.filter(p =>
      !(revoked && (p.issuer === revoked || !rules.some(r => r.adminGrant))) &&
      !(p.target === id && (field === 'admin' || p.field === field || (field === 'computer' && p.field === 'payment')))) }, by);
  }

  scopesFor(peer: Contact, sender: string, started: number) {
    // A person-specific exception stays in their direct chat. A group exception is for this group only.
    const now = Date.now();
    if (!sender || sender.endsWith('@chatroom') || !this.known(peer) || !Number.isFinite(started) ||
        started > now + 60000 || now - started > 600000 ||
        (peer.kind === 'group' ? sender === peer.id : peer.kind !== 'direct' || peer.id !== sender)) return [];
    return (this.rule(peer.id).scopes ?? []).filter(g => g.since <= started && (!g.expires || g.expires > now));
  }

  groupAccess(peer: Contact) {
    return peer.kind === 'group' && this.known(peer) ? this.rule(peer.id).computerSince : undefined;
  }

  computerFor(peer: Contact, sender: string, started: number) {
    if (!sender || !this.known(peer) || sender.endsWith('@chatroom') ||
        (peer.kind === 'group' ? sender === peer.id : peer.kind !== 'direct' || peer.id !== sender)) return;
    const admin = this.adminGrant(sender);
    const individual = this.direct(sender) ? this.rule(sender).computerSince : undefined;
    const since = admin?.since ?? individual ?? this.groupAccess(peer);
    if (!since || !Number.isFinite(started) || started < since || started > Date.now() + 60000 || Date.now() - started > 600000) return;
    return { role: admin ? '管理员' : individual ? '获电脑授权的好友' : '获电脑授权的群成员', since, grantId: admin?.id };
  }

  paymentFor(peer: Contact, sender: string, started: number) {
    const permission = this.computerFor(peer, sender, started);
    if (!permission) return;
    if (permission.grantId) return permission.grantId;
    const { paymentGrant, computerSince } = this.rule(peer.id);
    if (computerSince && paymentGrant && paymentGrant.since >= computerSince && started >= paymentGrant.since) return paymentGrant.id;
  }

  identify(peer: Contact, sender: string | null): Admin | undefined {
    if (!sender || !this.known(peer) ||
        (peer.kind === 'group' ? sender === peer.id : peer.kind !== 'direct' || sender !== peer.id)) return;
    const contact = this.direct(sender);
    const grant = this.adminGrant(sender);
    if (contact && grant) return { id: sender, grantId: grant.id, since: grant.since,
      name: label(contact), pending: this.current().pending.length };
  }

  managerFor(peer: Contact, sender: string | null, sentAt: string | null) {
    const manager = this.identify(peer, sender);
    const time = Date.parse(sentAt || '');
    if (manager && Number.isFinite(time) && time >= manager.since && time <= Date.now() + 60000 &&
        Date.now() - time <= 600000) return manager;
  }

  private targets(name: string, origin?: Contact, sender?: string) {
    const contacts = this.contacts();
    if (origin && ['本群', '这个群', '当前群聊'].includes(name)) return origin.kind === 'group' ? [origin] : [];
    if (origin && ['我', '我自己'].includes(name)) return contacts.filter(p => p.kind === 'direct' && p.id === sender);
    return contacts.filter(p => p.name === name || shortId(p.id) === name);
  }

  fromChat(peer: Contact, sender: string | null, text: string, sentAt: string | null, _spoken = false) {
    const actor = this.managerFor(peer, sender, sentAt);
    if (!actor) return null;
    // Only a literal challenge response belongs to the transport. Normal speech goes to the model.
    const answer = approval(text);
    if (!answer) return null;
    const p = this.current().pending.find(p => p.code === answer.code);
    if (!p || p.localOnly || Date.parse(sentAt!) + 1000 < p.created) return '申请已处理、无效或已过期。';
    return this.decide(p.id, answer.accept, shortId(actor.id));
  }

  private scopes(actor: Admin, origin: Contact, args: Record<string, unknown>) {
    if (typeof args.chat !== 'string' || Object.keys(args).some(k=>!['chat','scope','until','removeScope'].includes(k))) {
      throw new Error('一次只管理一个聊天的一项约定。');
    }
    const peers = this.targets(args.chat, origin, actor.id);
    if (peers.length !== 1) throw new Error('请用聊天编号指定唯一对象。');
    const peer = peers[0];
    const state = this.current();
    const rule = this.rule(peer.id, state.rules);
    const scopes = (rule.scopes ?? []).filter(g=>!g.expires || g.expires > Date.now());
    const by = shortId(actor.id);
    let next: LimitedGrant[];
    if (args.removeScope !== undefined) {
      if (args.scope !== undefined || args.until !== undefined || typeof args.removeScope !== 'string' ||
          !scopes.some(g=>g.id===args.removeScope)) throw new Error('请核对该聊天仍然有效的约定编号。');
      next = scopes.filter(g=>g.id!==args.removeScope);
    } else {
      if (typeof args.scope !== 'string' || !args.scope.trim() || args.scope.length > 560 ||
          /[<>\p{Cc}\p{Cf}]/u.test(args.scope)) throw new Error('请用一行文字写清授权的对象、用途与边界。');
      const text = args.scope.trim();
      const expires = typeof args.until === 'string' ? Date.parse(args.until) : undefined;
      if (args.until !== undefined && (typeof args.until !== 'string' ||
          !/(?:Z|[+-]\d{2}:\d{2})$/iu.test(args.until) || !expires || expires<=Date.now())) {
        throw new Error('请填写含时区且尚未到期的截止时间。');
      }
      if (scopes.some(g=>g.text===text && g.expires===expires)) return '这项约定已经生效。';
      next = [...scopes, { ...fresh(), text, expires, by }];
    }
    this.commit({...state,rules:[...state.rules.filter(r=>r.id!==peer.id),{...rule,scopes:next}]},by);
    return '已' + (args.removeScope ? '撤销' : '记录') + '「' + label(peer) + '」的限定授权。其他权限不变。';
  }

  manage(actor: Admin, origin: Contact, mode: unknown, args: Record<string, unknown>) {
    const state = this.current();
    if (!this.known(origin) || this.adminGrant(actor.id)?.id !== actor.grantId) throw new Error('管理员身份已变化。');
    if (mode === 'list') {
      if (args.chat !== undefined) {
        if (Object.keys(args).length !== 1 || typeof args.chat !== 'string') throw new Error('请只指定一个聊天。');
        const peers = this.targets(args.chat, origin, actor.id);
        if (peers.length !== 1) throw new Error('请用聊天编号指定唯一对象。');
        const peer=peers[0];
        const active=this.peers().find(p=>p.id===peer.id)!;
        return JSON.stringify({名称:label(peer),权限:(Object.keys(names) as Permission[]).filter(k=>active[k]).map(k=>names[k]),
          约定:(this.rule(peer.id).scopes ?? []).filter(g=>!g.expires||g.expires>Date.now()).map(g=>({
            编号:g.id,范围:g.text,截至:g.expires ? new Date(g.expires).toISOString() : undefined,来源:g.by}))});
      }
      if (Object.keys(args).some(k => k !== 'filter') ||
          (args.filter !== undefined && (typeof args.filter !== 'string' || !Object.hasOwn(names, args.filter)))) {
        throw new Error('请指定有效的权限类型。');
      }
      const field = args.filter as Permission | undefined;
      const peers = this.peers().filter(p => !field || p[field]);
      return (field ? names[field] + '名单' : '聊天权限') + '：\n' + (peers.map(p => {
        const permissions = (Object.keys(names) as Permission[]).filter(k => p[k]).map(k => names[k]);
        return label(p) + (p.kind === 'group' ? '（全群）' : '') +
          (!field ? ' · ' + (permissions.join('、') || '均关闭') : '');
      }).join('\n') || '暂无');
    }
    if (mode !== 'apply' && mode !== 'reject') throw new Error('仅支持明确变更或拒绝申请。');
    if (mode==='apply' && (args.scope!==undefined || args.removeScope!==undefined)) return this.scopes(actor, origin, args);
    const fields = Object.keys(args).filter(k => k !== 'chat');
    const field = fields[0] as Permission;
    if (fields.length !== 1 || !Object.hasOwn(names, field) || typeof args.chat !== 'string' ||
        typeof args[field] !== 'boolean') throw new Error('请指定一个聊天和一项授权或偏好。');
    const enabled = args[field] as boolean;
    const peers = this.targets(args.chat, origin, actor.id);
    if (!peers.length) return '未找到已接入的聊天，未修改权限。';
    if (peers.length > 1) return '找到多个同名聊天。请核对账号后用编号区分：\n' +
      peers.map(p => label(p) + ' · ' + p.id + ' · ' + shortId(p.id)).join('\n');
    const dest = peers[0];
    if (mode === 'reject') {
      const proposal = state.pending.find(p => !p.localOnly && p.target === dest.id && p.field === field && p.enabled === enabled);
      return proposal ? this.decide(proposal.id, false) : '没有匹配的待确认申请，未更改设置。';
    }
    const error = this.validate(dest, field, enabled);
    if (error) return error;
    this.update(state.revision, dest.id, field, enabled, shortId(actor.id));
    return '已' + describe(dest, field, enabled) + '。';
  }

  propose(args: Record<string, unknown>, actor?: {id: string; grantId: string}) {
    const peers = this.peers();
    if (!Object.keys(args).length) return { info: JSON.stringify(peers.map(p => ({
      聊天编号: shortId(p.id), 名称: label(p), 类型: p.kind, 语音: p.voice, 视频: p.video,
    }))) };
    const keys = Object.keys(args).filter(k => k !== 'chat');
    if (keys.length !== 1 || !Object.hasOwn(names, keys[0])) throw new Error('请一次申请一项授权或偏好。');
    const field = keys[0] as Permission;
    const enabled = args[field];
    if (typeof enabled !== 'boolean') throw new Error('请明确开启或关闭。');
    if (actor && this.adminGrant(actor.id)?.id !== actor.grantId) throw new Error('管理员身份已变化。');
    const targets = this.targets(String(args.chat));
    if (targets.length !== 1) throw new Error('请选择唯一的已接入聊天编号。');
    const peer = targets[0];
    const error = this.validate(peer, field, enabled);
    if (error) throw new Error(error);
    if (peers.find(p => p.id === peer.id)?.[field] === enabled) return { info: '当前设置已经符合要求。' };
    const state = this.current();
    if (state.pending.some(p => p.target === peer.id && p.field === field)) return { info: '这项申请正在等待确认。' };
    if (state.pending.length >= 5) throw new Error('请先处理待审批的申请。');
    let challenge = code();
    while (state.pending.some(p => p.code === challenge)) challenge = code();
    const localOnly = !actor && field !== 'voice' && field !== 'video';
    const created = Date.now();
    const request: Change = { target: peer.id, field, enabled, id: randomUUID(), code: challenge, created,
      expires: created + 600000, issuer: actor?.grantId, localOnly };
    this.commit({ ...state, pending: [...state.pending, request] });
    const approvers = peers.filter(p => !localOnly && p.admin && (!actor || actor.id === p.id));
    const summary = describe(peer, field, enabled);
    return { requestId: request.id, approvers, info: '已申请' + summary +
      (approvers.length ? '，等待管理员确认，尚未生效。' : '，请在本机「聊天与通话」页确认，尚未生效。'),
      message: ['微信助手权限申请', summary, '聊天 ID：' + peer.id,
        '10 分钟内回复「同意 ' + challenge + '」或「拒绝 ' + challenge + '」。'].join('\n') };
  }

  decide(id: unknown, approve: unknown, by = '本机') {
    const state = this.current();
    const request = state.pending.find(p => p.id === id);
    const peer = this.contacts().find(p => p.id === request?.target);
    if (!peer || !request || typeof approve !== 'boolean' ||
        (request.issuer && !state.rules.some(r => r.adminGrant?.id === request.issuer))) throw new Error('申请已失效，请刷新。');
    if (approve) this.update(state.revision, peer.id, request.field, request.enabled, by);
    else this.commit({ ...state, pending: state.pending.filter(p => p.id !== id) });
    return (approve ? '已批准并生效：' : '已拒绝：') + describe(peer, request.field, request.enabled);
  }
}
