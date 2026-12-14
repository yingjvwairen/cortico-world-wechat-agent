import { randomUUID } from 'node:crypto';
import type { NativeClient } from './native.ts';
import { operationRequest, routeOf } from './native-ops.ts';

type Page = { ref: string; privileged: boolean; result: string; start: number };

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
    admin(): Promise<() => void>;
    article(): Promise<{ id: string; check: () => void }>;
    stage(handle: string, name?: string): Promise<unknown>;
  }) {
    const { operation, ref: _, cursor, ...input } = args;
    if (cursor !== undefined) {
      const page = typeof cursor === 'string' && this.pages.get(cursor);
      if (!page || page.ref !== ref || operation !== undefined || Object.keys(input).length) throw new Error('请使用本轮原始 ref 和续读编号。');
      const check = page.privileged ? await access.admin() : (await access.article()).check;
      check();
      if (!this.pages.delete(String(cursor))) throw new Error('续读编号已使用。');
      return this.page(page);
    }
    if (typeof operation !== 'string' || routeOf(operation).mode !== 'action') {
      throw new Error('此操作不属于微信任务目录。');
    }
    const sameArticle = operation === 'getMessageArticle' && Object.keys(input).length === 0;
    const source = sameArticle ? await access.article() : undefined;
    const check = source?.check ?? await access.admin();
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
    const writing = request.route.method !== 'GET';
    const key = ['acceptTransfer','refuseTransfer'].includes(operation) ? 'transfer:' + request.path.split('/transfer/')[0] : request.digest;
    if (writing) {
      if (this.attempted.has(key)) throw new Error('本轮已经提交过这项操作，请先查询结果，不要重复执行。');
      this.attempted.add(key);
    }
    const response = await this.api.execute(request, signal).catch(e => {
      signal.throwIfAborted();
      if (writing && !(e instanceof Error && 'statusCode' in e)) throw new Error('微信操作结果未知，请查状态，不要重复提交。');
      throw e;
    });
    check();
    if ('blob' in response) return { text: '已取得微信原生附件。',
      blobs: [{ ...response.blob, name: operation, fallbackText: '微信附件 · ' + operation }] };
    const json = JSON.stringify(response, sanitize);
    return json.length <= 6700 ? json : this.page({ ref, privileged: !sameArticle, result: json, start: 0 });
  }
}
