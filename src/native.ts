import { request, type IncomingMessage } from 'node:http';
import { createInterface } from 'node:readline';
import { createHash, randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { NativeCallsClient, type NativeCallSocket } from './vendor/native-calls.ts';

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
  appMessageType?: number;
  media?: unknown[];
  serverId: string | null;
  recall?: object;
  mentions?: { state: string; self?: boolean; all?: boolean };
  summary?: { kind?: string; displayText?: string; title?: string; fromId?: string; targetsSelf?: boolean };
  quote?: { embeddedText?: string; senderName?: string };
}
export interface WechatEvent {
  cursor: string;
  kind: string;
  createdAt: string;
  data: {
    messageId?: string;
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
}
export interface Login {
  id: string;
  accountId: string;
  state: string;
  result?: { qrGeneration?: number; qrAvailable?: boolean };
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

  private async open(path: string, signal: AbortSignal, body?: object, key?: string, stream = false, multipart?: string) {
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const req = request({
        hostname: '127.0.0.1', port: this.port, path: '/v1' + path, signal, agent: false,
        method: body ? 'POST' : 'GET',
        headers: {
          Authorization: 'Bearer ' + this.#token,
          Accept: stream ? 'text/event-stream' : '*/*',
          ...(body && { 'Content-Type': multipart ?? 'application/json' }),
          ...(key && { 'Idempotency-Key': key }),
        },
      }, resolve);
      req.on('error', reject);
      req.setTimeout(stream || multipart ? 45000 : 10000, () => req.destroy(new Error('微信服务连接超时')));
      req.end(Buffer.isBuffer(body) ? body : body ? JSON.stringify(body) : undefined);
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
    const response = await this.open(path, deadline, body, key);
    return JSON.parse((await bytes(response)).toString('utf8'));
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
    const res = await this.open(prefix + '/uploads', requestSignal, body, undefined, false,
      'multipart/form-data; boundary=' + boundary);
    const result = JSON.parse((await bytes(res)).toString());
    if (typeof result.id !== 'string' || !result.id || result.byteLength !== data.length ||
        result.sha256 !== createHash('sha256').update(data).digest('hex')) throw new Error('微信上传校验失败。');
    return result.id as string;
  }

  async *events(accountPath: string, cursor: string, signal: AbortSignal) {
    const response = await this.open(accountPath + '/events/stream?after=' + segment(cursor), signal, undefined, undefined, true);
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
