import { randomUUID } from 'node:crypto';
import type { NativeClient } from './native.ts';
import { operationRequest, routeOf } from './native-ops.ts';

type Page = { ref: string; accountBound: boolean; articleId?: string; result: string; start: number };

function sanitize(key: string, value: unknown) {
  if (/^(?:token|accessToken|apiToken|cookie|authorization|ticket|sessionKey|credentials?|password|refreshToken|encryptionKey|aesKey|privateKey|localPath|filePath)$/iu.test(key)) return undefined;
  return value;
}

export class SocialTools {
  private readonly pages = new Map<string, Page>();
  private readonly attempted = new Set<string>();
  constructor(private readonly api: NativeClient, private readonly account: string) {}

  endTurn() { this.pages.clear(); this.attempted.clear(); }

  private page(state: Page) {
    const { result, start } = state;
    let end = Math.min(start + 5100, result.length);
    if (/[\uD800-\uDBFF]/u.test(result[end - 1])) end--;
    const cursor = end < result.length ? randomUUID() : null;
    if (cursor) {
      if (this.pages.size >= 4) this.pages.delete(this.pages.keys().next().value!);
      this.pages.set(cursor, { ...state, start: end });
    }
    return JSON.stringify({ part: result.slice(start, end), nextCursor: cursor });
  }

  async invoke(ref: string, args: Record<string, unknown>, signal: AbortSignal, access: {
    account(): Promise<() => void>;
    send?(body:Record<string,unknown>, check:()=>void): Promise<string>;
    job?(id:string): void;
    autonomousCall?: string;
    article(id?: string): Promise<{ id: string; check: () => void }>;
    inHistory?(id: string): boolean;
    stage(handle: string, name?: string): Promise<unknown>;
  }) {
    const { operation, ref: _, cursor, ...input } = args;
    if (cursor !== undefined) {
      const page = typeof cursor === 'string' && this.pages.get(cursor);
      if (!page || page.ref !== ref || operation !== undefined || Object.keys(input).length) throw new Error('请使用本轮原始 ref 和续读编号。');
      const check = page.accountBound ? await access.account() : (await access.article(page.articleId)).check;
      check();
      if (!this.pages.delete(String(cursor))) throw new Error('续读编号已使用。');
      return this.page(page);
    }
    if (typeof operation !== 'string' || routeOf(operation).mode !== 'action') {
      throw new Error('此操作不属于微信任务目录。');
    }
    // Only the exact read operation can use a card returned for this question.
    // Other operations use the connected account, not the article context.
    const article = operation === 'getMessageArticle';
    const path = input.path;
    const articleId = article && Object.keys(input).length === 1 && path && typeof path === 'object' &&
      Object.keys(path).length === 1 && 'id' in path && typeof path.id === 'string' && access.inHistory?.(path.id)
      ? path.id : undefined;
    // A referenced article must match that conversation's current history. Do not
    // turn a stale or mismatched history reference into a separate account lookup.
    if (article && args.ref !== undefined && path !== undefined && articleId === undefined) {
      throw new Error('文章编号不属于本次历史查询或已失效，请用对应聊天重新查询。');
    }
    const sameArticle = article && (Object.keys(input).length === 0 || articleId !== undefined);
    const source = sameArticle ? await access.article(articleId) : undefined;
    const check = source?.check ?? await access.account();
    check();
    if (operation === 'uploadSource') {
      if (typeof input.handle !== 'string' || (input.name != null && typeof input.name !== 'string') ||
          Object.keys(input).some(k => !['handle','name'].includes(k))) throw new Error('请选择本条原件或授权文件。');
      const uploaded = await access.stage(input.handle, input.name as string | undefined);
      check();
      return JSON.stringify(uploaded, sanitize);
    }
    if (source) input.path = { id: source.id };
    const request = operationRequest(operation, this.account, input, ref);
    if (operation === 'createSend' && access.send) return access.send(request.body as Record<string,unknown>,check);
    // Keep the same native idempotency key on host replay, while still detecting
    // two matching submissions in one turn even if the model changed call ids.
    if (access.autonomousCall && request.key) {
      request.key = operationRequest(operation,this.account,input,access.autonomousCall).key;
    }
    const writing = request.route.method !== 'GET';
    const key = ['acceptTransfer','refuseTransfer'].includes(operation) ? 'transfer:' + request.path.split('/transfer/')[0] : request.digest;
    if (writing) {
      if (this.attempted.has(key)) throw new Error('本轮已经提交过这项操作，请先查询结果，不要重复执行。');
      this.attempted.add(key);
    }
    const response = await this.api.execute(request, signal).catch(e => {
      signal.throwIfAborted();
      if (e?.code === 'stale_contact_request') {
        throw new Error('好友申请已变化，本次没有执行。可用 contactRequest 重新查看后再决定。');
      }
      if (e?.code === 'contact_request_not_actionable') {
        throw new Error('微信报告当前申请不可接受。可用 contactRequest 查看现状。');
      }
      if (writing && !(e instanceof Error && 'statusCode' in e)) throw new Error('微信操作结果未知，请查状态，不要重复提交。');
      throw e;
    });
    check();
    if ('blob' in response) return { text: '已取得微信原生附件。',
      blobs: [{ ...response.blob, name: operation, fallbackText: '微信附件 · ' + operation }] };
    if (['postMoment','acceptContactRequest'].includes(operation)) {
      const job = response.data as { id?: string; accountId?: string } | undefined;
      if (job?.accountId === this.account && job.id) access.job?.(job.id);
    }
    const json = JSON.stringify(response, sanitize);
    return json.length <= 6700 ? json : this.page({ ref, accountBound: !sameArticle, articleId, result: json, start: 0 });
  }
}
