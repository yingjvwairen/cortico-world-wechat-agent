import { createHash, randomInt, randomUUID } from 'node:crypto';
import { termsFor, matchesReview } from './payment.ts';
import type { EventEnvelope, EventStoreReader } from 'cortico/core/types.ts';
import { approval, type CallPolicy } from './call-policy.ts';

interface Chat { id: string; kind: string; name: string }
type Request = {
  started: number; current: () => boolean; confirm: (signal: AbortSignal) => Promise<boolean>;
  role: string; sender: string; peer: Chat; approved?: string; used?: boolean;
  scopeIds?: string[];
  groupText?: string;
  payment?: { grant: string; original: string };
  callRef?: string;
};

export interface ShareRequest {
  description: string;
  needsChoice?: boolean;
  valid(): boolean;
  enable(): void;
}
export const operations = {
  send: '发送消息', submit: '提交表单', delete: '删除文件', purchase: '购买',
  payment: '单笔付款', desktop: '共享桌面', camera: '共享摄像头',
};
const noCharge = '不含付款、转账或自动扣款。';

// Capability metadata describes the scope, not the user's intent. Only the
// model can tell whether opening a browser is research or an account action.
export function purposeScope(eligible: boolean) {
  return {
    公开信息查询: '直接阅读公开网页，包括使用浏览器。跳过电脑权限核验。',
    ...(eligible && { 可核验电脑操作: true, 核验适用范围: '仅限查看本机或私有资料、操作账号或执行有外部影响的任务' }),
  };
}

const lifetime = 600000;
type Review = { marker: string; cursor: number; request: Request };

interface Pending {
  request: Request;
  description: string;
  created: number;
  share?: ShareRequest;
}

// Only a real, delivered request can start a check. Proposals are not decisions.
// Approval codes and current request records are memory-only.
export class ComputerRequests {
  private readonly waiting = new Map<string, Request>();
  private readonly delivered = new Map<string, Request>();
  private readonly pending = new Map<string, Pending>();

  // Recent evidence cannot authorize a new operation. Keep the current-turn grant separate.
  private readonly evidence = new Map<string, Request>();
  private readonly reviews = new Map<string, Review>();
  private readonly orders = new Map<string, number>();

  constructor(private readonly policy: CallPolicy, private readonly events?: Pick<EventStoreReader, 'latestCursor' | 'range'>) {}

  canReceive(peer: Chat, sender: string) {
    return !!this.policy.computerFor(peer, sender, Date.now());
  }

  get managed() { return !!this.policy.snapshot().adminCount; }

  async manager(ref: string, signal: AbortSignal) {
    const request = await this.checked(ref, signal);
    const actor = this.policy.identify(request.peer, request.sender);
    if (!actor || request.role !== '管理员' || request.approved) throw new Error('此操作需要管理员本轮原始发言。');
    const check = () => {
      signal.throwIfAborted();
      if (this.delivered.get(ref) !== request || !request.current()) throw new Error('本轮管理员身份已变化。');
    };
    return { actor, origin: request.peer, check, consume: () => {
      check();
      if (request.used) throw new Error('此请求已处理，请勿重复更改。');
      request.used = true;
    } };
  }

  async adminRequest(ref: string, signal: AbortSignal) {
    return (await this.manager(ref, signal)).check;
  }

  groupAccess(peer: Chat) { return this.policy.groupAccess(peer); }

  offer(ref: string, peer: Chat, sender: string, started: number, valid: () => boolean,
    confirm: Request['confirm'] = async () => true, original = '', callRef?: string) {
    const permission = this.policy.computerFor(peer, sender, started);
    const scopeIds=this.policy.scopesFor(peer,sender,started).map(s=>s.id);
    if ((!permission && !scopeIds.length) || !valid()) return false;
    for (const [key, item] of this.waiting) if (Date.now() - item.started > 600000) this.waiting.delete(key);
    if (this.waiting.size >= 128) this.waiting.delete(this.waiting.keys().next().value!);
    const current = () => {
      const active = this.policy.computerFor(peer, sender, started);
      if (!permission) return valid() && this.policy.scopesFor(peer,sender,started).some(s=>scopeIds.includes(s.id));
      return valid() && active?.role === permission.role && active.since === permission.since && active.grantId === permission.grantId;
    };
    const grant = this.policy.paymentFor(peer, sender, started);
    this.waiting.set(ref, { started, current, confirm, role: permission?.role ?? '限定授权', peer, sender, scopeIds,
      payment: grant ? { grant, original } : undefined,
      callRef, groupText: permission?.role === '获电脑授权的群成员' ? original.trim() : undefined });
    return true;
  }

  settle(events: readonly EventEnvelope[], outcome: 'delivered' | 'discarded') {
    for (const event of events) {
      if (event.source !== 'wechatagent' || event.origin !== 'external' ||
          !['wechatagent.message', 'wechatagent.call', 'wechatagent.confirmation'].includes(event.type)) continue;
      const ref = event.meta?.computerRef;
      if (typeof ref !== 'string') continue;
      const request = this.waiting.get(ref);
      this.waiting.delete(ref);
      if (request && outcome === 'delivered' && request.current()) {
        this.delivered.set(ref, request);
        if (request.payment && !request.approved) {
          if (this.evidence.size >= 128) this.evidence.delete(this.evidence.keys().next().value!);
          this.evidence.set(ref, request);
        }
      }
    }
  }

  endTurn() { this.delivered.clear(); this.recheck(); }

  recheck() {
    for (const records of [this.waiting, this.delivered]) {
      for (const [key, item] of records) if (!item.current()) records.delete(key);
    }
    for (const [key, request] of this.evidence) {
      if (!request.current() || !this.payment(request)) this.evidence.delete(key);
    }
    for (const [key, r] of this.reviews) {
      if (r.request.used || !r.request.current() || !this.payment(r.request)) this.reviews.delete(key);
    }
    for (const [key, time] of this.orders) if (Date.now() - time >= lifetime) this.orders.delete(key);
    for (const [key, p] of this.pending) {
      if (Date.now() - p.created > 180000 || !p.request.current() || (p.share && !p.share.valid())) {
        this.pending.delete(key);
      }
    }
  }

  invalidate() {
    this.waiting.clear();
    this.evidence.clear();
    this.reviews.clear();
    this.pending.clear();
    this.endTurn();
  }

  scopeFields(ref?:string) {
    const r=ref ? this.waiting.get(ref) : undefined;
    return {...purposeScope(!!r && r.role!=='限定授权'),
      ...(r?.scopeIds?.length && { 有限定授权:true })};
  }

  async verifyScope(ref:string, grant:unknown, signal:AbortSignal) {
    const request=await this.checked(ref,signal,true);
    if (request.approved || !request.scopeIds?.length) throw new Error('当前发言没有可用约定。');
    const candidates=this.policy.scopesFor(request.peer,request.sender,request.started).filter(g=>
      request.scopeIds!.includes(g.id) && (grant===undefined || grant===g.id));
    if (!candidates.length || !request.current() || this.delivered.get(ref)!==request) throw new Error('约定已过期、撤销或不属于本次请求。');
    return JSON.stringify({ 限定授权核验:'通过',编号:ref,
      适用对象:request.peer.kind==='group'?'当前群内':'该好友私聊',
      有效约定:candidates.map(g=>({编号:g.id,范围:g.text,截至:g.expires ? new Date(g.expires).toISOString():undefined})),
      边界:'仅在匹配约定的范围内处理当前请求。没有授予通用电脑操作、付款、账号管理、权限变更、画面共享或文件外发权限。' });
  }

  private async checked(ref: string, signal: AbortSignal, limited = false) {
    const request = this.delivered.get(ref);
    const denied = '未通过电脑操作核验，不能执行需要此权限的任务。单纯阅读公开网页不需要这项权限。';
    signal.throwIfAborted();
    if (!request?.current() || (!limited && request.role==='限定授权')) throw new Error(denied);
    const confirmed = await request.confirm(signal);
    signal.throwIfAborted();
    if (!confirmed || this.delivered.get(ref) !== request || !request.current()) throw new Error(denied);
    return request;
  }

  private payment(request: Request) {
    const { payment, peer, sender, started } = request;
    if (payment && payment.grant === this.policy.paymentFor(peer, sender, started)) return payment;
  }

  async verify(ref: string, signal: AbortSignal) {
    const request = await this.checked(ref, signal);
    if (request.approved) {
      if (!this.delivered.delete(ref)) throw new Error('本次确认已使用。');
      return JSON.stringify({ 电脑操作核验: '通过', 编号: ref, 身份: request.role,
        本次已确认操作: request.approved, 范围: '仅限所列操作一次。' + noCharge });
    }
    return JSON.stringify({ 电脑操作核验: '通过', 编号: ref, 身份: request.role,
      支付: !request.used && this.payment(request) ? '可按当前请求核对一笔付款，前文或原应用仅用于确定订单' : '本条不可付款',
      范围: '仅限该条发言本人明确请求的任务。可直接完成可逆的准备步骤，无需再次确认。发送、提交、删除、下单、支付和共享画面用 wechatagent_confirm_action 核验，原话明确就选 original，不重复询问。只有 payment 的成功回执可用于扣款。不能自行修改权限或转授权。' });
  }

  // History exposes facts only to the current speaker in this chat. The old ref
  // cannot replace a fresh instruction, even when it is returned by history.
  contextRef(ref: string, priorRef: string) {
    const current = this.delivered.get(ref);
    const prior = this.evidence.get(priorRef);
    if (!current || current.approved || !current.current() || !this.payment(current) ||
        !prior || current === prior || prior.peer.id !== current.peer.id || prior.sender !== current.sender ||
        prior.started > current.started || prior.payment?.grant !== current.payment?.grant || !prior.current()) return;
    return priorRef;
  }

  private async resolvePayment(ref: string, request: Request, args: Record<string, unknown>, signal: AbortSignal, review?: Review) {
    const grant = this.payment(request);
    if (!grant) throw new Error('本条没有有效支付权限。请核对当前聊天的授权，获得授权后只接受新请求。');
    if (this.reviews.has(ref) && !review && args.mode !== 'review') throw new Error('请等待本次只读核单回执并使用原核单标记。');
    if (args.mode === 'review') {
      if (!this.events || args.order || args.amount || args.payee || args.contextRefs || args.review) {
        throw new Error('只读核单只需本轮编号、action 和 mode。');
      }
      const marker = this.reviews.get(ref)?.marker ?? 'WX' + randomUUID().replaceAll('-', '').slice(0, 20);
      if (!this.reviews.has(ref)) this.reviews.set(ref, { marker, request, cursor: this.events.latestCursor() });
      return { verified: JSON.stringify({ 编号: ref, 核单标记: marker,
        范围: '只读，禁止付款。请 DSH 独立核对原应用，最终返回单个 JSON 对象，只有唯一且未支付时相应字段才可为 true。不得返回凭据。',
        回执格式: { marker, unique: false, unpaid: false, app: '', id: '', payee: '', amount: '' } }) };
    }
    if (args.mode !== 'original') throw new Error('付款意图由本人当前原话确定，确认码不代替付款请求。');
    const refs = args.contextRefs ?? [];
    if (!Array.isArray(refs) || refs.length > 8 || refs.some(k => typeof k !== 'string' || k === ref) ||
        new Set(refs).size !== refs.length || (refs.length && args.order !== undefined)) throw new Error('请分别使用前文编号或原应用订单。');
    const sources = refs.map(key => {
      const prior = this.evidence.get(key);
      if (!prior || !this.contextRef(ref, key)) {
        throw new Error('只能引用同一聊天、同一发言人、同一授权期内的有效前文。');
      }
      return prior;
    });
    for (const prior of sources) {
      if (!await prior.confirm(signal)) throw new Error('前文已撤回或内容有变化。');
    }
    if (sources.length && !await request.confirm(signal)) throw new Error('当前请求已变化。');
    signal.throwIfAborted();
    const active = review ? this.reviews.get(ref) === review : this.delivered.get(ref) === request;
    if (!active || request.used || !request.current() || this.payment(request) !== grant ||
        sources.some((prior, i) => this.evidence.get(refs[i]) !== prior || !prior.current() || !this.payment(prior))) {
      throw new Error('发言、会话或支付授权已变化，未签发本次核验。');
    }
    const terms = termsFor(args, [grant.original, ...sources.map(s => s.payment!.original)]);
    if (review) {
      const matched = this.events?.range({ fromCursor: review.cursor + 1, source: 'fatfish', limit: 40 })
        .some(e => e.type === 'fatfish.notice' && e.source === 'fatfish' && e.cursor > review.cursor &&
          e.meta?.kind === 'turn-end' && e.meta?.reason === 'completed' && matchesReview(e.text, review.marker, terms));
      if (!matched) throw new Error('尚无匹配的只读核单结果，不能付款。');
    }
    if (terms.订单标识) {
      const key = createHash('sha256').update(JSON.stringify([terms.应用,terms.订单标识]).normalize('NFKC').toLowerCase()).digest('hex');
      if (this.orders.has(key)) throw new Error('本订单近期已核验，请先查询订单状态，勿重复付款。');
      this.orders.set(key, Date.now());
    }
    request.used = true;
    this.reviews.delete(ref);
    return { verified: JSON.stringify({ 电脑操作核验: '通过', 编号: ref, 身份: request.role,
      操作: operations.payment, action: 'payment', ...terms,
      资料来源: review ? 'DSH 核单回执' : args.order ? '模型核对原应用订单页' : sources.length ? '本人当前发言及已核对前文' : '本人当前发言',
      范围: '只允许此笔一次。程序核验权限，不代表支付成功。执行前核对原应用订单、收款方和含费用总额，变化或不明时停止，不重复提交。' }) };
  }

  async propose(args: Record<string, unknown>, signal: AbortSignal,
    prepare: (kind: 'desktop' | 'camera', req: Pick<Request, 'peer' | 'sender'>) => Promise<ShareRequest>):
      Promise<{verified?: string; sender?: string; inGroup?: boolean; message?: string}> {
    const { ref, action, details, mode } = args;
    if (typeof ref !== 'string' || typeof action !== 'string' || !Object.hasOwn(operations, action) ||
        Object.keys(args).some(key => !(action === 'payment' ? ['ref', 'action', 'mode', 'payee', 'amount', 'contextRefs', 'order', 'review']
          : ['ref', 'action', 'mode', 'details', 'callRef', 'cameraIndex']).includes(key))) {
      throw new Error('请指定本轮原始发言和具体操作。');
    }
    if (mode !== 'original' && mode !== 'ask' && !(action === 'payment' && mode === 'review')) {
      throw new Error('明确请求使用 original，有歧义先追问。');
    }
    this.recheck();
    const review = args.review === undefined ? undefined : this.reviews.get(ref);
    let request: Request;
    if (args.review !== undefined) {
      if (!review || review.marker !== args.review || !args.order || mode !== 'original' ||
          !await review.request.confirm(signal)) throw new Error('核单标记或原发言失效。');
      request = review.request;
    } else {
      request = await this.checked(ref, signal);
    }
    signal.throwIfAborted();
    if (request.approved || request.used) throw new Error('这条请求已经处理，请勿重复。');
    if (action === 'payment') return this.resolvePayment(ref, request, args, signal, review);
    const sharing = action === 'desktop' || action === 'camera';
    if (sharing && (!request.callRef || args.callRef !== request.callRef)) throw new Error('原发言与本次视频通话不匹配。');
    if (!sharing && args.callRef != null) throw new Error('只有画面共享需要通话编号。');
    if (action !== 'camera' && args.cameraIndex != null) throw new Error('只有摄像头使用设备编号。');
    if (mode === 'ask' && !sharing && (typeof details !== 'string' || !details.trim() || details.length > 1800 ||
        /[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(details))) {
      throw new Error('请说明具体应用、对象、内容或金额。不要包含密码、验证码或支付凭据。');
    }
    const share = sharing ? await prepare(action, request) : undefined;
    signal.throwIfAborted();
    if (this.delivered.get(ref) !== request || request.used || !request.current() || (share && !share.valid())) {
      throw new Error('原始发言或通话范围已变化。');
    }
    // The model resolves intent. Bind the operation to the real, current event rather
    // than accepting a model-written description as evidence of user consent.
    if (mode === 'original') {
      if (share?.needsChoice) throw new Error('有多台摄像头。已指定设备时传 cameraIndex，否则只追问要用哪一台。');
      request.used = true;
      share?.enable();
      return { verified: JSON.stringify({ 电脑操作核验: '通过', 编号: ref, 身份: request.role,
        操作: operations[action as keyof typeof operations],
        范围: share?.description ?? '仅执行发起人该条原话明确指定的操作一次。' + noCharge,
        ...(share && { 下一步: '使用 wechatagent_scene 展示本次已获准的画面。' }) }) };
    }
    const inGroup = request.role === '获电脑授权的群成员';
    const scope = inGroup ? request.groupText : details;
    if (!share && inGroup && (typeof scope !== 'string' || !scope || scope.length > 1800)) {
      throw new Error('请发起人在群里简短说明自己的具体操作。');
    }
    const description = share?.description ?? operations[action as keyof typeof operations] + ' · ' + JSON.stringify(scope);
    let code: string;
    do { code = randomInt(10000000, 100000000).toString(); } while (this.pending.has(code));
    request.used = true;
    this.pending.set(code, { request, created: Date.now(), share, description });
    return {
      sender: inGroup ? request.peer.id : request.sender, inGroup,
      message: [inGroup ? '仅原发起人可在本群确认' : '请核对你发起的操作',
        inGroup && !share ? operations[action as keyof typeof operations] + ' · 仅限发起人在本群的原始要求' : description,
        '仅本次有效。3 分钟内回复「确认操作 ' + code +
        '」或「拒绝操作 ' + code + '」。未确认不会执行。'].join('\n'),
    };
  }

  async answer(peer: Chat, sender: string, text: string, sentAt: number, signal: AbortSignal) {
    const phrase = /^(确认|同意|拒绝)操作[，, ]*(.+)$/u.exec(text.trim());
    if (!phrase) return;
    const decision = approval(phrase[1] + phrase[2]);
    if (!decision) return;
    this.recheck();
    const p = this.pending.get(decision.code);
    const request = p?.request;
    const invalid = { result: '这条操作确认不属于你，或已经失效。' };
    if (!p || !request || request.sender !== sender ||
        (peer.id !== request.peer.id && !(peer.kind === 'direct' && peer.id === sender && request.role !== '获电脑授权的群成员')) ||
        !this.policy.computerFor(peer, sender, sentAt) || sentAt + 1000 < p.created ||
        sentAt >= p.created + 180000) return invalid;
    this.pending.delete(decision.code);
    if (!decision.accept) return { result: '已取消本次操作。' };
    if (!await request.confirm(signal) || !request.current() || Date.now() - p.created >= 180000 ||
        (p.share && !p.share.valid())) return invalid;
    signal.throwIfAborted();
    p.share?.enable();
    const ref = 'confirmed:' + randomUUID();
    this.waiting.set(ref, { ...request, approved: p.description,
      current: () => request.current() && Date.now() < p.created + 180000 });
    return { result: '已确认，尚未收到执行结果。', ref };
  }
}
