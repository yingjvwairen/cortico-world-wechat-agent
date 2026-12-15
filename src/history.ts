import { createHash, randomBytes } from 'node:crypto';
import { NativeClient, NativeError, segment, type Message } from './native.ts';

export const DEFAULT_HISTORY_LIMIT = 24;
export const MAX_HISTORY_LIMIT = 100;
// Cortico flags large tool results at 8,000 characters. Continue instead of silently cutting the text.
const RESULT_BUDGET = 7600;
const MAX_CURSORS = 64;
const lifetime = 30 * 60_000;
const expired = '历史查询已过期或不属于这条消息，请用原回复编号重新查询。';

// A pasted URL and an Official Account share can point to the same page. Only
// the native share carries the article record expected by getMessageArticle.
export function linkFields(message: Message) {
  if (message.type === 49 && message.link?.url) {
    try {
      const url = new URL(message.link.url);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return {};
      if (url.hostname === 'mp.weixin.qq.com' && !url.username && !url.password && !url.port) {
        return { 链接类型: '公众号文章卡片', 文章消息ID: message.id };
      }
      return { 链接类型: '网页分享卡片' };
    } catch { return {}; }
  }
  if ((message.type === 1 || message.type === 49) && /https?:\/\/[^\s<>]+/iu.test(message.body ?? '')) {
    return { 链接类型: '文本网址' };
  }
  return {};
}

interface Position {
  id: string;
  serverId: string | null;
  offset?: number;
  digest?: string;
}

interface Continuation {
  ref: string;
  thread: string;
  search: string;
  limit: number;
  expires: number;
  native?: string;
  remaining: Position[];
}

interface Page { items: Message[]; nextCursor?: string | null }
interface Context {
  ref: string;
  thread: string;
  check(): void;
  recalled(m: Message): boolean;
  manager(m: Message): string | undefined;
  text(m: Message): string;
  evidence?(m: Message): string | undefined;
}

const fingerprint = (text: string) => createHash('sha256').update(text).digest('hex');

function prefixLength(text: string, budget: number) {
  // Bound the actual JSON size, including escaped quotes, backslashes and newlines.
  let lo = 0;
  let hi = Math.min(text.length, budget);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (JSON.stringify(text.slice(0, mid)).length - 2 <= budget) lo = mid;
    else hi = mid - 1;
  }
  if (lo < text.length && /[\uD800-\uDBFF]/.test(text.charAt(lo - 1))) lo--;
  return lo;
}

export class ThreadHistory {
  // Only keep paging positions, never chat bodies. Tokens are scoped to this signed-in session.
  private readonly cursors = new Map<string, Continuation>();
  private readonly articles = new Map<string, { id: string; thread: string; server: string | null; digest: string }>();

  endTurn() { this.articles.clear(); }

  forgetArticle(thread: string, id?: string, server?: string) {
    for (const [key, card] of this.articles) {
      if (card.thread === thread && (id ? id === card.id : server && card.server === server)) this.articles.delete(key);
    }
  }

  article(ref: string, id: string) {
    return this.articles.get(JSON.stringify([ref, id]));
  }

  private noteArticle(ctx: Context, message: Message) {
    if (linkFields(message).链接类型 !== '公众号文章卡片') return;
    const key = JSON.stringify([ctx.ref, message.id]);
    if (this.articles.size >= MAX_HISTORY_LIMIT * 2) this.articles.delete(this.articles.keys().next().value!);
    this.articles.set(key, { id: message.id, thread: ctx.thread, server: message.serverId, digest: fingerprint(message.link!.url!) });
  }

  matchesArticle(ref: string, message: Message) {
    const record = this.article(ref, message.id);
    return record && record.thread === message.threadId && record.server === message.serverId &&
      linkFields(message).链接类型 === '公众号文章卡片' && record.digest === fingerprint(message.link!.url!);
  }

  constructor(private readonly api: NativeClient, private readonly prefix: string, private readonly account: string) {}

  private position(ctx: Context, args: Record<string, unknown>): Continuation {
    if (Object.keys(args).some(k => !['ref', 'cursor', 'search', 'limit'].includes(k))) {
      throw new Error('只能查询原消息所在的微信聊天。');
    }
    const { cursor, search, limit } = args;
    if (search != null && (typeof search !== 'string' || Buffer.byteLength(search) > 256)) {
      throw new Error('请缩短历史搜索词，最多 256 个 UTF-8 字节。');
    }
    if (limit != null && (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > MAX_HISTORY_LIMIT)) {
      throw new Error('每页条数应为 1 到 ' + MAX_HISTORY_LIMIT + ' 之间的整数。');
    }
    if (cursor != null) {
      const pos = typeof cursor === 'string' && this.cursors.get(cursor);
      if (!pos || pos.ref !== ctx.ref || pos.thread !== ctx.thread || pos.expires <= Date.now()) throw new Error(expired);
      if ((search != null && search.trim() !== pos.search) || (limit != null && limit !== pos.limit)) {
        throw new Error('翻页请沿用原查询。更换关键词或条数时请省略 cursor。');
      }
      return pos;
    }
    return { ref: ctx.ref, thread: ctx.thread, limit: limit ?? DEFAULT_HISTORY_LIMIT,
      search: search?.trim() ?? '', expires: Date.now() + lifetime, remaining: [] };
  }

  private remember(pos: Continuation) {
    for (const [key, entry] of this.cursors) if (entry.expires <= Date.now()) this.cursors.delete(key);
    if (this.cursors.size >= MAX_CURSORS) this.cursors.delete(this.cursors.keys().next().value!);
    const cursor = 'hist_' + randomBytes(12).toString('hex');
    this.cursors.set(cursor, pos);
    return cursor;
  }

  private async page(pos: Continuation, signal: AbortSignal) {
    const query = new URLSearchParams({ limit: String(pos.limit) });
    if (pos.search) query.set('search', pos.search);
    if (pos.native) query.set('cursor', pos.native);
    try {
      return await this.api.json<Page>(this.prefix + '/threads/' + segment(pos.thread) + '/messages?' + query, signal);
    } catch (e) {
      if (e instanceof NativeError && /cursor/.test(e.code)) throw new Error(expired);
      if (e instanceof NativeError && e.code === 'pagination_capacity_exceeded') {
        throw new Error('微信本地记录超出服务的单次检索容量，请尝试不带关键词分页查阅。');
      }
      throw e;
    }
  }

  async read(ctx: Context, args: Record<string, unknown>, signal: AbortSignal) {
    const pos = this.position(ctx, args);
    signal.throwIfAborted();
    const fetched = pos.remaining.length ? undefined : await this.page(pos, signal);
    ctx.check();
    const native = fetched ? fetched.nextCursor || undefined : pos.native;
    if (fetched && native && native === pos.native) throw new Error(expired);
    const rows = fetched?.items.filter(m => m.accountId === this.account && m.threadId === pos.thread && !m.recall);
    const remaining: Position[] = rows ? rows.map(m => ({ id: m.id, serverId: m.serverId })) : pos.remaining.slice();
    const messages: { message: Message; row: object }[] = [];
    let budget = RESULT_BUDGET;
    while (remaining.length) {
      const entry = remaining[0];
      let m = rows?.[rows.length - remaining.length];
      if (!m) {
        // Re-read spillover by stable ID. A new arrival cannot shift the page, and a recall is respected.
        try {
          m = await this.api.json<Message>(this.prefix + '/messages/' + segment(entry.id), signal);
        } catch (e) {
          if (!(e instanceof NativeError && [404, 410].includes(e.statusCode))) throw e;
        }
        ctx.check();
      }
      if (!m || m.accountId !== this.account || m.threadId !== pos.thread || m.id !== entry.id ||
          m.serverId !== entry.serverId || m.recall || ctx.recalled(m)) {
        remaining.shift();
        continue;
      }
      const body = ctx.text(m);
      if (entry.digest && entry.digest !== fingerprint(body)) throw new Error('这条消息已变化，请重新查询历史。');
      const head = { 时间: m.createdAt, 发送者: m.direction === 'outgoing' ? '我' : m.senderId, ...linkFields(m),
        前文编号: ctx.evidence?.(m), 管理员账号: ctx.manager(m), ...(entry.offset && { 接续上页: true }) };
      const text = body.slice(entry.offset ?? 0);
      const overhead = JSON.stringify({ ...head, 内容: '' }).length + 1;
      if (text.length <= budget - overhead && JSON.stringify(text).length - 2 <= budget - overhead) {
        const row = { ...head, 内容: text };
        messages.push({ message: m, row });
        budget -= JSON.stringify(row).length + 1;
        remaining.shift();
        continue;
      }
      if (!messages.length) {
        const end = prefixLength(text, budget - overhead - 32);
        if (end <= 0) throw new Error('消息格式过长，无法展示。');
        messages.push({ message: m, row: { ...head, 内容: text.slice(0, end), 下页继续: true } });
        remaining[0] = { ...entry, offset: (entry.offset ?? 0) + end, digest: fingerprint(body) };
      }
      break;
    }
    signal.throwIfAborted();
    ctx.check();
    const nextCursor = remaining.length || native ? this.remember({ ...pos, native, remaining }) : null;
    // A recall can arrive while a later spillover row is being fetched.
    const visible = messages.filter(({ message }) => !ctx.recalled(message)).map(({ row, message }) => {
      this.noteArticle(ctx, message);
      return row;
    });
    return JSON.stringify({ messages: visible, nextCursor });
  }
}
