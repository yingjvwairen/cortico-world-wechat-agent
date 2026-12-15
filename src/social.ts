import { randomUUID } from 'node:crypto';
import type { Message, NativeClient } from './native.ts';
import { operationRequest, routeOf } from './native-ops.ts';
import { looksLikeRef } from './message-refs.ts';

type Page = { ref: string; accountBound: boolean; articleId?: string; validate:()=>void; result: string; start: number };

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
    article(value?: string): Promise<{ id: string; check: () => void; label?: string }>;
    resolveMessage?(value:string):Promise<{ id:string; check:()=>void }>;
    labelMessages?(messages:Message[]):Map<string,string>;
    stage(handle: string, name?: string): Promise<unknown>;
  }) {
    const { operation, ref: _, cursor, ...input } = args;
    if (cursor !== undefined) {
      const page = typeof cursor === 'string' && this.pages.get(cursor);
      if (!page || page.ref !== ref || operation !== undefined || Object.keys(input).length) throw new Error('请使用本轮原始 ref 和续读编号。');
      page.validate();
      const check = page.accountBound ? await access.account() : (await access.article(page.articleId)).check;
      check();
      if (!this.pages.delete(String(cursor))) throw new Error('续读编号已使用。');
      return this.page(page);
    }
    const route=typeof operation==='string' ? routeOf(operation) : undefined;
    if (typeof operation !== 'string' || route?.mode !== 'action') {
      throw new Error('此操作不属于微信任务目录。');
    }
    const article=operation==='getMessageArticle';
    const path=input.path;
    const pathId=path && typeof path==='object' && 'id' in path ? path.id : undefined;
    const articleId=article && looksLikeRef(pathId) ? pathId : undefined;
    const sameArticle=article && (args.ref!==undefined || articleId!==undefined || path===undefined);
    if(sameArticle && Object.keys(input).length &&
        (!articleId || !path || Object.keys(input).length!==1 || Object.keys(path).length!==1)){
      throw new Error('阅读历史文章时请用原提问 ref 和本次历史返回的短引用 path.id。');
    }
    const source=sameArticle ? await access.article(articleId) : undefined;
    const accountCheck=source ? undefined : await access.account();
    const checks=source ? [source.check] : [];
    // Cursors can outlive the first tool call's AbortSignal. Only carry message
    // identity checks forward, and obtain account state and a signal afresh.
    const validate=()=>{for(const verify of checks) verify();};
    const check=()=>{signal.throwIfAborted();accountCheck?.();validate();};
    check();
    if (operation === 'uploadSource') {
      if (typeof input.handle !== 'string' || (input.name != null && typeof input.name !== 'string') ||
          Object.keys(input).some(k => !['handle','name'].includes(k))) throw new Error('请选择本条原件或授权文件。');
      const uploaded = await access.stage(input.handle, input.name as string | undefined);
      check();
      return JSON.stringify(uploaded, sanitize);
    }
    const labels=new Map<string,string>();
    if (source) {
      input.path = { id: source.id };
      if(source.label)labels.set(source.id,source.label);
    } else if(access.resolveMessage) {
      const lookup=access.resolveMessage;
      const resolved=new Map<string,string>();
      const resolve=async(value:unknown)=>{
        if(value==null || (typeof value==='string' && value.startsWith('msg_')))return value;
        if(!looksLikeRef(value))throw new Error('消息引用格式不正确，请从原聊天重新查找。');
        if(resolved.has(value))return resolved.get(value);
        const target=await lookup(value);
        checks.push(target.check);
        labels.set(target.id,value);
        resolved.set(value,target.id);
        return target.id;
      };
      // Address only the contract's message slots, never substitute in text, account or media ids.
      if(route.path.includes('/messages/{id}') && typeof pathId==='string'){
        input.path={...path as object,id:await resolve(pathId)};
      }
      if(input.body && typeof input.body==='object'){
        const body=structuredClone(input.body) as Record<string,unknown>;
        const note=body.note as Record<string,unknown>|undefined;
        const blocks=body.blocks ?? note?.blocks;
        for(const obj of [body,body.quote,body.source,...(Array.isArray(blocks)?blocks:[])]) {
          if(!obj || typeof obj!=='object')continue;
          if('messageId' in obj)obj.messageId=await resolve(obj.messageId);
          if('referenceMessageId' in obj)obj.referenceMessageId=await resolve(obj.referenceMessageId);
        }
        if(Array.isArray(body.messageIds)) {
          const ids=[];
          for(const id of body.messageIds)ids.push(await resolve(id));
          body.messageIds=ids;
        }
        input.body=body;
      }
    }
    check();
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
      if (source && (e?.code==='article_unavailable' || e?.code==='article_upstream_rejected')) {
        check();
        throw new Error('已定位公众号卡片。微信原生接口未能读取正文（'+e.code+'），无需改写引用。可用浏览器查看卡片中的原网址。');
      }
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
    if (access.labelMessages && (operation==='getMessage'||operation==='listThreadMessages')) {
      const data=response.data as {items?:Message[]}|null;
      const rows=operation==='getMessage' ? [response.data as Message] : data?.items;
      if(Array.isArray(rows)) {
        for(const [id,label] of access.labelMessages(rows))labels.set(id,label);
      }
    }
    const json = JSON.stringify(response,(key,value)=>{
      if(typeof value==='string' && ['id','messageId','referenceMessageId'].includes(key))return labels.get(value) ?? value;
      return sanitize(key,value);
    });
    return json.length <= 6700 ? json : this.page({ ref, accountBound: !sameArticle, articleId, validate, result: json, start: 0 });
  }
}
