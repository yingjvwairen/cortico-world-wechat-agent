import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { NativeClient, NativeError, segment, type SendReceipt } from './native.ts';
import { normalizeReceipt, type MediaJob } from './media.ts';
import { operationRequest } from './native-ops.ts';

export type Attempt = {
  digest: string; state: string; id?: string; at?: number; hidden?: boolean;
  problem?: 'unknown'|'unavailable'|'missing'|'mismatch'; checked?: number;
};
export type Delivery = {
  ref: string; threadId: string; sourceRef?: string; messageId?: string;
  attempt: Attempt; invocation?: string;
};
type Intent = {
  threadId: string; sourceRef?: string; messageId?: string; digest: string;
  invocation?: string; turn: string;
  validate(): void;
  prepare(): Promise<Record<string, unknown>>;
};
export const hash = (parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
export const finished = (state: string) => ['accepted', 'failed', 'cancelled', 'partial', 'expired', 'unsupported'].includes(state);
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


// The message that motivates a send, a single delivery and an upstream receipt are
// three different identities. A retry looks up a delivery, never resubmits its POST.
export class Outbox {
  private readonly queues = new Map<string, Promise<void>>();
  private readonly sending = new Set<string>();
  private readonly prefix: string;
  lastReceipt?: { ref: string; text: string };
  private checking?: Promise<{ time:number; total:number; accepted:number; ended:number; problems:number; review:number }>;

  constructor(private readonly api: NativeClient, private readonly account: string,
    private readonly rows: Delivery[], private readonly signal: AbortSignal,
    private readonly flush: () => void, private readonly changed: (thread: string) => void) {
    this.prefix = '/accounts/' + segment(account);
  }

  pending() { return this.rows.filter(r => !r.attempt.hidden && !finished(r.attempt.state)); }
  find(ref: unknown) { return this.rows.find(r => r.ref === ref); }

  acknowledge(ref: string) {
    const row = this.find(ref);
    if (!row || row.attempt.hidden || row.attempt.state !== 'needs_review' || this.sending.has(ref)) {
      throw new Error('回执状态已变化，请刷新。');
    }
    row.attempt.hidden = true;
    try { this.flush(); } catch (e) { row.attempt.hidden = false; throw e; }
    if (this.lastReceipt?.ref === ref) this.lastReceipt = undefined;
  }

  update(receipt: SendReceipt) {
    const row = this.rows.find(r => r.attempt.id === receipt.id && r.threadId === receipt.destination);
    if (row && !finished(row.attempt.state)) this.recordReceipt(row, receipt);
  }

  private result(row: Delivery, summary: string) {
    return JSON.stringify({ receipt: 'send_' + row.ref, state:row.attempt.state, summary });
  }

  async status(ref:string, signal:AbortSignal) {
    const row = this.find(ref);
    if (!row) throw new Error('当前账号没有这条发送记录。');
    if (!finished(row.attempt.state) && !this.sending.has(ref)) return this.result(row,await this.lookup(row,signal));
    return this.result(row,receiptText(row.attempt.state));
  }

  async send(intent: Intent, signal: AbortSignal) {
    const { threadId } = intent;
    const previous = this.queues.get(threadId) ?? Promise.resolve();
    const task = previous.then(() => this.dispatch(intent, signal));
    const tail = task.then(() => {}, () => {});
    this.queues.set(threadId, tail);
    try { return await task; } finally {
      if (this.queues.get(threadId) === tail) this.queues.delete(threadId);
    }
  }

  private async dispatch(intent: Intent, signal: AbortSignal) {
    const { threadId, sourceRef, messageId, invocation, digest } = intent;
    const check = () => { signal.throwIfAborted(); this.signal.throwIfAborted(); intent.validate(); };
    check();
    const match = () => {
      const prior = invocation && this.rows.find(r => r.invocation === invocation);
      if (prior && (prior.threadId !== threadId || prior.sourceRef !== sourceRef || prior.attempt.digest !== digest)) {
        throw new Error('同一次调用的目标或内容已变化，未发送。');
      }
      const same = sourceRef ? this.rows.filter(r => r.sourceRef === sourceRef) : [];
      // Distinct calls can intentionally repeat content. Never resubmit uncertain sends.
      const duplicate = same.find(r => r.threadId === threadId && r.attempt.digest === digest &&
        (!invocation || !r.invocation || !finished(r.attempt.state)));
      return prior || duplicate;
    };
    const id = hash([threadId, sourceRef, invocation || intent.turn, digest]).slice(0, 32);
    const old = match() || this.find(id);
    if (old) {
      if (finished(old.attempt.state)) return this.result(old,receiptText(old.attempt.state));
      const result = await this.lookup(old,signal);
      if (old.attempt.problem === 'mismatch') throw new Error('回执与原聊天不一致，请人工核对。');
      return this.result(old,result);
    }
    const body = await intent.prepare();
    check();
    if (body.threadId !== threadId) throw new Error('发送目标发生变化。');
    operationRequest('createSend', this.account, { body }, id);
    const ref = !invocation && sourceRef && !this.find(sourceRef) ? sourceRef : id;
    const row: Delivery = { ref, threadId, sourceRef, messageId, invocation,
      attempt: { digest, state: 'submitting', at: Date.now() } };
    if (match()) throw new Error('此调用已处理，请核对回执。');
    this.rows.push(row);
    this.sending.add(ref);
    try {
      // Keep unresolved sends even if the originating event falls out of the context cache.
      const dropped: Delivery[] = [];
      if (this.rows.length > 2048) {
        const i = this.rows.findIndex(r => finished(r.attempt.state) && !this.sending.has(r.ref));
        if (i !== -1) dropped.push(...this.rows.splice(i, 1));
      }
      try { this.flush(); } catch (e) { this.rows.pop(); this.rows.unshift(...dropped); throw e; }
      let receipt: SendReceipt;
      try {
        receipt = normalizeReceipt(await this.api.json<SendReceipt | MediaJob>(this.prefix + '/sends', signal, body, 'coo-' + ref));
      } catch {
        return this.result(row,await this.lookup(row, signal));
      }
      const outcome = this.recordReceipt(row, receipt);
      if (!finished(receipt.state) && receipt.state !== 'needs_review') {
        await delay(250, undefined, { signal });
        return this.result(row,await this.lookup(row, signal));
      }
      return this.result(row,outcome);
    } finally { this.sending.delete(ref); }
  }

  // A late update can settle a hidden send, but must not put it back on the account card.
  private receiptFeedback(source: Delivery, text: string) {
    if (!source.attempt?.hidden) this.lastReceipt = { ref: source.ref, text };
    return text;
  }

  private recordReceipt(source: Delivery, receipt: SendReceipt, checked=false) {
    const a=source.attempt;
    if (!a || finished(a.state)) return receiptText(a?.state ?? '');
    if (!receipt.id || receipt.accountId!==this.account || receipt.destination!==source.threadId ||
        (a.id && a.id!==receipt.id)) throw new Error('回执与原聊天不一致，请人工核对。');
    a.state=receipt.state || 'needs_review';
    a.id=receipt.id;
    if(receipt.createdAt && Number.isFinite(Date.parse(receipt.createdAt))) a.at=Date.parse(receipt.createdAt);
    a.problem=a.state==='needs_review'?'unknown':undefined;
    if (checked) a.checked=Date.now();
    if (!this.signal.aborted && this.rows.includes(source)) this.flush();
    if (finished(a.state)) this.changed(source.threadId);
    return this.receiptFeedback(source, receiptText(a.state));
  }

  private async lookup(source: Delivery, signal: AbortSignal) {
    const a=source.attempt;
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
      if (!receipt.id || receipt.accountId!==this.account || receipt.destination!==source.threadId ||
          (a.id && a.id!==receipt.id)) { problem='mismatch'; break; }
      return this.recordReceipt(source,receipt,true);
    }
    // A failed read is not a new delivery result. Keep the id and allow later server updates.
    if (!finished(a.state) && this.rows.includes(source)) {
      a.problem=problem;
      a.checked=Date.now();
      if(!a.id || problem==='missing') a.state='needs_review';
      this.flush();
    }
    return this.receiptFeedback(source, finished(a.state) ? receiptText(a.state) : '本次未取得有效回执，请核对微信，勿重复发送。');
  }

  checkReceipts() {
    if(!this.checking) this.checking = this.reconcile().finally(()=>{this.checking=undefined;});
    return this.checking;
  }

  private async reconcile() {
    const rows=this.rows.filter(r=>r.attempt && !r.attempt.hidden && !finished(r.attempt.state));
    let next=0;
    await Promise.all(Array.from({length:Math.min(4,rows.length)},async()=>{
      while(next<rows.length) {
        const row=rows[next++];
        this.signal.throwIfAborted();
        if(!this.sending.has(row.ref) && this.rows.includes(row)) {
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
