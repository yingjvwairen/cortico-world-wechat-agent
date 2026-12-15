import { request, type IncomingMessage } from 'node:http';
import { createInterface } from 'node:readline';
import { createHash, randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { NativeCallsClient, type NativeCallSocket } from './vendor/native-calls.ts';
import type { operationRequest } from './native-ops.ts';

// Cortico filters by senderKey. A thread or conference ID identifies where, not who.
export function senderKey(account: string, sender: string) {
  return 'wechatagent.sender.' + createHash('sha256').update(JSON.stringify([account, sender])).digest('hex').slice(0, 24);
}

export interface Account {
  id: string;
  ownUsername: string | null;
  authenticated: boolean;
  connection: string;
  contactSyncReady?: boolean;
}
export interface Thread {
  id: string;
  accountId: string;
  kind: string;
  displayName: string | null;
}
export interface Contact {
  username: string;
  displayName: string | null;
  relation: string;
  blocked?: boolean;
  classification?: { category: string };
}
export interface Group {
  roomId: string;
  displayName: string | null;
  isInGroup?: boolean;
}
export interface Message {
  id: string;
  accountId: string;
  threadId: string;
  senderId: string | null;
  createdAt: string | null;
  direction: string;
  body: string | null;
  type: number;
  link?: { title?: string; description?: string; url?: string };
  appMessageType?: number;
  media?: unknown[];
  serverId: string | null;
  recall?: object;
  mentions?: { state: string; self?: boolean; all?: boolean; userIds?: string[] };
  summary?: { kind?: string; displayText?: string; title?: string; fromId?: string; targetsSelf?: boolean;
    scene?: string; status?: string; greeting?: string; recipientId?: string; amountText?: string; memo?: string };
  quote?: { embeddedText?: string; senderName?: string };
}
// Only the account supplied by WeChat for the actual speaker can identify a
// person. Group ids, notification targets and quoted names cannot.
export function personId(id: string | null | undefined): string | undefined {
  return id && id !== 'notify@all' && !id.endsWith('@chatroom') ? id : undefined;
}

export function messageAuthor(m: Message, group: boolean) {
  if (m.direction !== 'incoming' || m.type === 10000 || m.summary?.kind === 'pat') return;
  if (!group && m.senderId !== m.threadId) return;
  return personId(m.senderId);
}

export interface WechatEvent {
  cursor: string;
  kind: string;
  createdAt: string;
  data: {
    messageId?: string;
    requestId?: string;
    operationId?: string;
    threadId?: string;
    origin?: string;
    serverId?: string;
    direction?: string;
    id?: string;
    accountId?: string;
    destination?: string;
    state?: string;
    change?: string;
    kind?: string;
    serverMessageId?: string;
    result?: { serverAcceptance?: string; serverMessageId?: string };
  };
}
export interface SendReceipt {
  id: string;
  accountId: string;
  destination: string;
  state: string;
  serverId?: string | null;
  createdAt?: string;
}
export interface Login {
  id: string;
  accountId: string;
  state: string;
  kind?: string;
  result?: { qrGeneration?: number; qrAvailable?: boolean; code?: string };
}
export interface Logout {
  id: string;
  accountId: string;
  kind: string;
  state: string;
  result?: { localCommitted?: boolean; remoteOutcome?: string };
}
export interface HubStatus {
  serverId: string;
  ownershipGeneration: string;
  pid: number;
  version: { product: string; version: string };
}

export class NativeError extends Error {
  constructor(public readonly statusCode: number, public readonly code: string) {
    super('微信服务请求失败 (' + code + ')');
  }
}

export function segment(id: string): string {
  if (!id || id === '.' || id === '..') throw new Error('缺少有效的微信标识');
  return encodeURIComponent(id);
}

export const MAX_MEDIA = 50 * 1024 * 1024;

async function bytes(response: IncomingMessage, limit = 8 * 1024 * 1024) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response) {
    size += chunk.length;
    if (size > limit) throw new Error('微信服务返回的数据过大');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// Only the verified child process receives the token. No proxy, redirects or arbitrary URLs.
export class NativeClient {
  readonly #token: string;
  constructor(private readonly port: number, token: string) {
    this.#token = token;
  }

  private async open(path: string, signal: AbortSignal, options: {
    body?: object; key?: string; stream?: boolean; multipart?: string; emptyPost?: boolean; timeout?: number;
    method?: string; revision?: string;
  } = {}) {
    const { body, key, stream, multipart } = options;
    // Node does not add a body length for DELETE. Several versioned mutations require JSON on DELETE.
    const payload = Buffer.isBuffer(body) ? body : body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const req = request({
        hostname: '127.0.0.1', port: this.port, path: options.method ? path : '/v1' + path, signal, agent: false,
        method: options.method ?? (body || options.emptyPost ? 'POST' : 'GET'),
        headers: {
          Authorization: 'Bearer ' + this.#token,
          Accept: stream ? 'text/event-stream' : '*/*',
          ...(payload && { 'Content-Type': multipart ?? 'application/json', 'Content-Length': payload.length }),
          ...(key && { 'Idempotency-Key': key }),
          ...(options.revision && { 'If-Match': options.revision }),
        },
      }, resolve);
      req.on('error', reject);
      req.setTimeout(options.timeout ?? (stream || multipart ? 45000 : 10000), () => req.destroy(new Error('微信服务连接超时')));
      req.end(payload);
    });
    const status = response.statusCode ?? 0;
    if (status < 200 || status >= 300) {
      const raw = await bytes(response);
      let code = 'HTTP_' + status;
      try {
        const value = JSON.parse(raw.toString()).error?.code;
        if (typeof value === 'string' && /^[a-z0-9_]{1,70}$/i.test(value)) code = value;
      } catch { /* The response might be empty. */ }
      throw new NativeError(status, code);
    }
    return response;
  }

  async json<T>(path: string, signal: AbortSignal, body?: object, key?: string): Promise<T> {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(12000)]);
    const response = await this.open(path, deadline, { body, key });
    return JSON.parse((await bytes(response)).toString('utf8'));
  }

  async signOut(account: string, key: string, signal: AbortSignal): Promise<Logout> {
    const response = await this.open('/accounts/' + segment(account) + '/logout',
      AbortSignal.any([signal, AbortSignal.timeout(12000)]), { emptyPost: true, key });
    return JSON.parse((await bytes(response)).toString('utf8'));
  }

  async cancelLogin(operation: Login, signal: AbortSignal): Promise<Login> {
    const path = '/v1/accounts/' + segment(operation.accountId) + '/account-operations/' + segment(operation.id);
    const response = await this.open(path, AbortSignal.any([signal, AbortSignal.timeout(12000)]), { method: 'DELETE' });
    return JSON.parse((await bytes(response)).toString('utf8'));
  }

  async execute(request: ReturnType<typeof operationRequest>, signal: AbortSignal) {
    const { route, path, body, key, revision } = request;
    const timeout = path.endsWith('/article') ? 180000 : route.binary ? 90000 : 45000;
    const response = await this.open(path, AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
      { method: route.method, body, key, revision, timeout });
    const mime = response.headers['content-type']?.split(';')[0] ?? 'application/octet-stream';
    const raw = await bytes(response, route.binary ? MAX_MEDIA : 8 * 1024 * 1024);
    const meta = { status: response.statusCode, revision: response.headers.etag, requestKey: key };
    if (route.binary && mime !== 'application/json') return { ...meta, blob: { bytes: raw, mime } };
    return { ...meta, data: raw.length ? JSON.parse(raw.toString('utf8')) as unknown : null };
  }

  async packet(account: string, message: string, action: 'inspect' | 'open', signal: AbortSignal) {
    const path = '/accounts/' + segment(account) + '/messages/' + segment(message) + '/red-packet';
    const claim = action === 'open';
    // The native client reconciles the result after opening. Use its full deadline, never repeat a POST.
    const timeout = claim ? 400000 : 30000;
    const response = await this.open(path + (claim ? '/open' : ''), AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
      { emptyPost: claim, timeout });
    return JSON.parse((await bytes(response, 2 * 1024 * 1024)).toString('utf8')) as {
      messageId: string; redPacketStatus?: string; outcome?: string; sent?: boolean; refusal?: string;
      canOpen?: boolean; isSender?: boolean; detail?: { amountCents?: number };
    };
  }

  async qr(path: string, signal: AbortSignal) {
    const response = await this.open(path, signal);
    const data = await bytes(response);
    if (!response.headers['content-type']?.startsWith('image/png') ||
        data.readUInt32BE(0) !== 0x89504e47) throw new Error('微信登录码格式异常');
    return data.toString('base64');
  }

  calls(accountId: string) {
    return new NativeCallsClient({
      baseUrl: 'http://127.0.0.1:' + this.port + '/',
      accountId,
      token: this.#token,
      webSocketFactory: (url, options) => new WebSocket(url, {
        ...options, followRedirects: false, perMessageDeflate: false, handshakeTimeout: 8000,
      }) as unknown as NativeCallSocket,
    });
  }

  async download(prefix: string, id: string, signal: AbortSignal, preview = false) {
    const path = prefix + '/media/' + segment(id) + '/content' + (preview ? '?representation=preview' : '');
    const res = await this.open(path, AbortSignal.any([signal, AbortSignal.timeout(60000)]));
    if (Number(res.headers['content-length']) > MAX_MEDIA) {
      res.destroy();
      throw new Error('附件超过 50 MiB');
    }
    const data = await bytes(res, MAX_MEDIA);
    if (!data.length) throw new Error('微信附件为空');
    return { data, mime: res.headers['content-type']?.split(';')[0] };
  }

  async upload(prefix: string, data: Buffer, name: string, signal: AbortSignal, mime = 'application/octet-stream') {
    if (!data.length || data.length > MAX_MEDIA) throw new Error('文件必须在 1 字节到 50 MiB 之间。');
    if (!name || name.length > 180 || /[\x00-\x1f"\\/:*?<>|]/.test(name) || /^\.+$/.test(name)) {
      throw new Error('请使用文件名，不能传路径。');
    }
    if (!/^[\w.+-]+\/[\w.+-]+$/.test(mime)) throw new Error('无效的媒体类型。');
    const boundary = 'wechat-' + randomUUID();
    const head = '--' + boundary + '\r\nContent-Disposition: form-data; name="file"; filename="' +
      name + '"\r\nContent-Type: ' + mime + '\r\n\r\n';
    const body = Buffer.concat([Buffer.from(head), data, Buffer.from('\r\n--' + boundary + '--\r\n')]);
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(65000)]);
    const res = await this.open(prefix + '/uploads', requestSignal, { body, multipart: 'multipart/form-data; boundary=' + boundary });
    const result = JSON.parse((await bytes(res)).toString());
    if (typeof result.id !== 'string' || !result.id || result.byteLength !== data.length ||
        result.sha256 !== createHash('sha256').update(data).digest('hex')) throw new Error('微信上传校验失败。');
    return result.id as string;
  }

  async *events(accountPath: string, cursor: string, signal: AbortSignal) {
    const response = await this.open(accountPath + '/events/stream?after=' + segment(cursor), signal, { stream: true });
    try {
      if (!response.headers['content-type']?.startsWith('text/event-stream')) throw new Error('微信事件流不可用');
      const lines = createInterface({ input: response, crlfDelay: Infinity });
      let data = '';
      for await (const line of lines) {
        if (line.startsWith('data:')) data += line.slice(5).trimStart() + '\n';
        if (data.length > 1024 * 1024) throw new Error('微信事件过大');
        if (line || !data) continue;
        const event = JSON.parse(data);
        data = '';
        if (event.error?.code === 'event_cursor_expired') throw new NativeError(409, 'event_cursor_expired');
        if (!event.data || typeof event.kind !== 'string' || typeof event.cursor !== 'string' ||
            !/^\d{1,20}$/.test(event.cursor)) throw new Error('微信事件格式异常');
        yield event as WechatEvent;
      }
    } finally {
      response.destroy();
    }
  }
}
