import { createHash } from 'node:crypto';
import { nativeRoutes, nativeTypes } from './native-contract.ts';

type Bag = Record<string, unknown>;
type Schema = {
  ref?: string; type?: string | string[]; const?: unknown; minimum?: number; maximum?: number;
  properties?: Record<string, Schema | undefined>; required?: string[]; items?: Schema; variants?: Schema[];
};
export interface Route {
  method: string; path: string; category: string; mode: string; summary: string;
  query?: Schema; body?: Schema; required?: boolean; revision?: boolean; idempotent?: boolean; binary?: boolean;
}
const routes: Record<string, Route> = nativeRoutes;
const definitions: Record<string, Schema> = nativeTypes;
const record = (x: unknown): x is Bag => !!x && typeof x === 'object' && !Array.isArray(x);
const resolve = (s: Schema) => s.ref ? definitions[s.ref] : s;

export function routeOf(id: string): Route {
  if (typeof id !== 'string' || !Object.hasOwn(routes, id)) throw new Error('未知微信操作，请先查询能力目录。');
  return routes[id];
}

function validate(input: unknown, source: Schema, key: string, depth = 0): void {
  if (depth > 24) throw new Error('原生参数嵌套过深。');
  const schema = resolve(source);
  if (schema.variants) {
    for (const variant of schema.variants) {
      try { validate(input, variant, key, depth + 1); return; } catch { /* try next shape */ }
    }
    throw new Error(key + ' 与支持的参数类型不匹配，按能力目录核对字段。');
  }
  if ('const' in schema && input !== schema.const) throw new Error(key + ' 值不受支持。');
  const type = input === null ? 'null' : Array.isArray(input) ? 'array' : typeof input;
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  if (schema.type && !types.includes(type) && !(types.includes('integer') && Number.isSafeInteger(input))) {
    throw new Error(key + ' 类型应为 ' + types.join(' / '));
  }
  if (typeof input === 'number' && (!Number.isFinite(input) ||
      (schema.minimum != null && input < schema.minimum) || (schema.maximum != null && input > schema.maximum))) {
    throw new Error(key + ' 超出允许范围。');
  }
  if (Array.isArray(input) && schema.items) {
    for (const item of input) validate(item, schema.items, key + '[]', depth + 1);
  }
  if (record(input) && schema.properties) {
    for (const k of schema.required ?? []) if (!Object.hasOwn(input, k)) throw new Error(key + ' 缺少 ' + k);
    for (const [name, value] of Object.entries(input)) {
      if (!Object.hasOwn(schema.properties, name)) throw new Error(key + ' 不支持字段 ' + name.slice(0, 60));
      validate(value, schema.properties[name]!, key + '.' + name, depth + 1);
    }
  }
}

export function stable(v: unknown): string {
  if (Array.isArray(v)) return '[' + v.map(stable).join(',') + ']';
  if (record(v)) return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + stable(v[k])).join(',') + '}';
  return JSON.stringify(v);
}

const slots = (r: Route) => [...r.path.matchAll(/{(\w+)}/g)].map(m => m[1]).filter(k => k !== 'a');
export function operationRequest(op: string, account: string, input: Bag, eventKey: string) {
  const r = routeOf(op);
  const path = input.path ?? {}, query = input.query ?? {};
  if (!record(path) || !record(query) || !record(input) ||
      Object.keys(input).some(k => !['path','query','body','revision'].includes(k)) ||
      Object.keys(path).some(k => !slots(r).includes(k))) throw new Error('请按目录提供 path、query、body 或 revision。');
  const uri = r.path.replace(/{(\w+)}/g, (_, k: string) => {
    const id = k === 'a' ? account : Object.hasOwn(path, k) ? path[k] : null;
    if (typeof id !== 'string' || !id.trim() || id.length > 2048 || /^\.{1,2}$/u.test(id) ||
        /[\\/\x00-\x1f\x7f]/u.test(id)) throw new Error('请提供有效的路径参数 ' + k);
    return encodeURIComponent(id);
  });
  if (r.query) validate(query, r.query, 'query');
  else if (Object.keys(query).length) throw new Error('此操作没有查询参数。');
  const params = new URLSearchParams();
  for (const [k,v] of Object.entries(query)) {
    if (k === 'ticket') throw new Error('由本机服务处理媒体访问认证。');
    if (v != null) params.set(k, String(v));
  }
  if (input.body !== undefined || r.required) {
    if (!r.body || !record(input.body)) throw new Error('请核对该操作是否需要 body 对象。');
    validate(input.body, r.body, 'body');
  }
  if (r.revision && (typeof input.revision !== 'string' || !/^"[0-9a-f]{64}"$/u.test(input.revision))) {
    throw new Error('请使用收藏表情列表返回的完整 revision。');
  }
  if (!r.revision && input.revision !== undefined) throw new Error('此操作不接受 revision。');
  const digest = createHash('sha256').update(stable([account, eventKey, op, input])).digest('hex');
  return { route: r, path: uri + (params.size ? '?' + params : ''), body: input.body as object | undefined,
    revision: input.revision as string | undefined, key: r.idempotent ? 'coo-' + digest : undefined, digest };
}

function shape(s: Schema, depth = 0): unknown {
  const v = resolve(s);
  if (depth >= 4 && s.ref) return { typeName: s.ref };
  if ('const' in v) return v.const;
  if (v.variants) return { oneOf: v.variants.map(o => shape(o, depth + 1)) };
  if (v.items) return [shape(v.items, depth + 1)];
  if (v.properties) return Object.fromEntries(Object.entries(v.properties).filter(([k]) => k !== 'ticket')
    .map(([k, field]) => [k + (v.required?.includes(k) ? '' : '?'), shape(field!, depth + 1)]));
  return [v.type, v.minimum != null ? 'min=' + v.minimum : '', v.maximum != null ? 'max=' + v.maximum : ''].filter(Boolean).join(' ');
}

const labels: Record<string, string> = {
  messages: '消息、文章、转发、撤回和转账', contacts: '联系人、好友申请及标签', groups: '群成员及群管理',
  moments: '朋友圈和互动', stickers: '表情和表情包', favorites: '收藏、笔记和标签',
  threads: '聊天、置顶、折叠、免打扰及已读', media: '附件、下载、上传及媒体任务',
  accounts: '账号状态、能力和设置', system: '服务健康状态',
};

export function catalog(args: Bag, detail: Bag = {}) {
  const entries = Object.entries(routes).filter(([, r]) => r.mode === 'action');
  const { category, operation, typeName, offset = 0 } = args;
  let data: unknown;
  if (typeof operation === 'string') {
    const r = routeOf(operation);
    if (r.mode !== 'action') throw new Error('请使用微信助手对应的内置功能或本机面板。');
    data = { operation, ...detail, description: r.summary, path: slots(r), query: r.query && shape(r.query),
      body: r.body && shape(r.body), bodyRequired: !!r.required, revisionRequired: !!r.revision,
      ...(operation === 'uploadSource' && { file: '参数 handle 取本条附件 log: 或 mem:blobs/wechat/ 文件，name 为安全文件名' }),
      tips: '键尾 ? 表示可选。path 传同名字符串，typeName 可单独查询。' };
  } else if (typeof typeName === 'string' && Object.hasOwn(definitions, typeName)) {
    data = shape(definitions[typeName]);
  } else if (typeof category === 'string') {
    data = entries.filter(([,r]) => r.category === category).map(([id,r]) => [id,r.summary]);
  } else {
    data = Object.fromEntries([...new Set(entries.map(([,r])=>r.category))].map(k =>
      [k,{ title: labels[k], operations: entries.filter(([,r])=>r.category===k).map(([id])=>id) }]));
  }
  const result = JSON.stringify(data);
  if (!Number.isSafeInteger(offset) || Number(offset) < 0 || Number(offset) > result.length) throw new Error('目录偏移无效。');
  return result.length <= 6500 ? result : JSON.stringify({ part: result.slice(Number(offset), Number(offset)+5500),
    nextOffset: Number(offset)+5500 < result.length ? Number(offset)+5500 : null });
}
