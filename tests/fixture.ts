import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { TestContext } from 'node:test';
import type { ToolCallContext, WorldHost, EventEnvelope } from 'cortico/core/types.ts';
import { NativeClient, type Account, type Message, type WechatEvent } from '../src/native.ts';
import type { WorldContext } from 'cortico/world.ts';
import type { WechatAgentConfigSection } from '../src/config.ts';
import { WechatAgentWorld } from '../src/world.ts';

export async function until(test: () => boolean, timeout = 4000) {
  const deadline = Date.now() + timeout;
  while (!test()) {
    if (Date.now() > deadline) throw new Error('等待测试条件超时');
    await delay(10);
  }
}

export async function fixture(t: TestContext, online = true) {
  const dir = mkdtempSync(join(tmpdir(), 'wechat-world-'));
  const account: Account = { id: 'test', ownUsername: 'owner', authenticated: online,
    connection: online ? 'online' : 'disconnected' };
  const accounts = [account];
  const auth = { logout: [] as string[], login: [] as string[], cancel: 0, checks: 0, result: 'confirmed' };
  const threads = [
    { accountId: 'test', id: 'alice', displayName: '青禾', kind: 'direct' },
    { accountId: 'test', id: 'room@chatroom', displayName: '读书会', kind: 'group' },
    { accountId: 'test', id: 'other', displayName: '青禾', kind: 'direct' },
    { accountId: 'test', id: 'service', displayName: '服务通知', kind: 'system' },
  ];
  const messages = new Map<string, Message>();
  const pages = new Map<string, { thread: string; search: string; ids: string[] }>();
  const attachments = new Map<string, { kind: string; mime: string; data: Buffer; invalid?: boolean }>();
  const uploads: Buffer[] = [];
  const blobs = new Map<string, { bytes: Buffer; mime: string }>();
  const sent: Array<{ key: string; body: Record<string, unknown> }> = [];
  const packets = {
    requests: [] as Array<{ method: string; id: string }>,
    outcome: 'done', lose: false, mismatch: false,
  };
  const receipts = new Map<string, object>();
  const requests = new Map<string, {id:string;direction:string;actionable:boolean;version:string;updatedAt:number;isContact:boolean}>();
  const requestReads: string[] = [];
  const socialActions: {path:string;method:string;body:any;key?:string}[] = [];
  const streams = new Set<ServerResponse>();
  const events: WechatEvent[] = [];
  const after: string[] = [];
  const native = { loseResponse: false, mismatched: false, loginRequests: 0, lookups: 0,
    expired: false, state: 'accepted', loginPhase: 'awaiting_approval', fresh: false };
  const server = createServer(async (req, res) => {
    function json(data: unknown, status = 200) {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    }
    if (req.headers.authorization !== 'Bearer test') return json({}, 401);
    const url = new URL(req.url!, 'http://127.0.0.1');
    const route = decodeURIComponent(url.pathname);
    if (route === '/v1/accounts') {
      if (req.method === 'GET') return json({ items: accounts });
      const slot: Account = { id:'slot-' + accounts.length, ownUsername:null, authenticated:false, connection:'disconnected' };
      accounts.push(slot);
      return json({ id:slot.id }, 201);
    }
    const profile = accounts.find(a => route.startsWith('/v1/accounts/' + a.id + '/'));
    if (!profile) return json({}, 404);
    const path = route.replace('/v1/accounts/' + profile.id + '/', '');
    if (path === 'logout') {
      if (req.method !== 'POST' || !req.headers['idempotency-key']) return json({}, 400);
      auth.logout.push(profile.id);
      if (auth.result === 'reject') return json({}, 409);
      profile.authenticated = false;
      profile.connection = 'disconnected';
      if (auth.result === 'lost') return res.destroy();
      return json({ id:'out', accountId:profile.id, kind:'logout', state:'queued' }, 202);
    }
    if (path === 'account-operations/out') {
      auth.checks++;
      return json({ id:'out', accountId:profile.id, kind:'logout',
        state:auth.result === 'confirmed' ? 'succeeded' : 'needs_review',
        result: { localCommitted:true, remoteOutcome:auth.result } });
    }
    if ((path==='forwards' || path==='favorites') && req.method==='POST') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body=JSON.parse(raw);
      socialActions.push({path,method:req.method,body,key:req.headers['idempotency-key'] as string});
      return json({id:'forward-1',accountId:'test',state:'queued'},202);
    }
    if (path.startsWith('contact-requests') || path === 'moments' || path.startsWith('account-operations/social-')) {
      const id = path.split('/')[1];
      if (req.method === 'GET') {
        if (path.startsWith('account-operations/social-')) return json({id,accountId:'test',kind:'moment_post',state:'succeeded'});
        if (!id) return json({items:[...requests.values()]});
        requestReads.push(id);
        return requests.has(id) ? json(requests.get(id)) : json({},404);
      }
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = raw && JSON.parse(raw);
      socialActions.push({path,method:req.method!,body,key:req.headers['idempotency-key'] as string});
      if (id && body.expectedVersion !== requests.get(id)?.version) return json({error:{code:'stale_contact_request'}},412);
      if (id && req.method === 'POST' && !requests.get(id)?.actionable) return json({error:{code:'contact_request_not_actionable'}},409);
      if (id && req.method === 'DELETE') { requests.delete(id); return json({deleted:true}); }
      if (id) { const row = requests.get(id)!; row.isContact = true; row.actionable = false; }
      return json({id:'social-'+socialActions.length, accountId:'test',kind:id?'accept_friend':'moment_post',state:'queued'},202);
    }
    if (path === 'threads') return json({ items: native.fresh ? [] : threads });
    if (path === 'contacts') {
      if (!native.fresh) return json({ items: [] });
      if (url.searchParams.get('cursor') === 'friend-page-2') {
        return json({ items: [{ username: 'other', displayName: '青禾', relation: 'friend' }] });
      }
      return json({ items: [
        { username: 'owner', relation: 'friend' },
        { username: 'alice', displayName: '青禾', relation: 'friend', classification: { category: 'unknown' } },
        { username: 'blocked', relation: 'friend', blocked: true },
        { username: 'business', relation: 'friend', classification: { category: 'business' } },
        { username: 'filehelper', relation: 'friend', classification: { category: 'system' } },
      ], nextCursor: 'friend-page-2' });
    }
    if (path === 'groups') return json({ items: [
      { roomId: 'room@chatroom', displayName: '读书会' },
      { roomId: 'left@chatroom', displayName: '曾在的群', isInGroup: false },
    ] });
    if (path === 'auth/login') {
      auth.login.push(profile.id);
      native.loginRequests++;
      return json({ id: 'login-1', accountId: profile.id, state: 'awaiting_scan',
        result: { qrAvailable: true, qrGeneration: 1 } }, 202);
    }
    if (path === 'account-operations/login-1/qr') {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      return res.end(Buffer.from('89504e470d0a1a0a', 'hex'));
    }
    if (path === 'account-operations/login-1') {
      if (req.method === 'DELETE') {
        auth.cancel++;
        return json({ id:'login-1', accountId:profile.id, state:'cancelled', kind:'login' });
      }
      return json({ id: 'login-1', accountId: profile.id, state: native.loginPhase });
    }
    if (path === 'events') return json({ items: [], nextCursor: String(events.length) });
    if (path === 'events/stream') {
      if (native.expired) return json({ error: { code: 'event_cursor_expired' } }, 409);
      const from = url.searchParams.get('after')!;
      after.push(from);
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(': connected\r\n\r\n');
      for (const item of events.slice(Number(from))) res.write(packet(item));
      streams.add(res);
      res.on('close', () => streams.delete(res));
      return;
    }
    if (path === 'groups/room@chatroom/members') {
      return url.searchParams.get('cursor') === 'more/+?'
        ? json({ items: [{ id:'fish2', username:'fish2', nickname:'墨鱼' }], nextCursor: null })
        : json({ items: [{ id:'owner', username:'owner', nickname:'自己' },
            { id:'member', username:'member', roomDisplayName:'墨鱼', nickname:'小墨' }, {id:'gone'}], nextCursor:'more/+?' });
    }
    if (path.startsWith('groups/')) return json({ member: { roomDisplayName: '墨鱼' } });
    if (path === 'calls/current') return json({ capabilities: { directAudio: true, directVideo: true } });
    if (path === 'custom-stickers') return json({ items: [{ id: 'saved', caption: '高兴' }] });
    if (path === 'uploads') {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const form = Buffer.concat(chunks);
      const data = form.subarray(form.indexOf('\r\n\r\n') + 4, form.lastIndexOf('\r\n--'));
      uploads.push(data);
      return json({ id: 'upload-' + uploads.length, byteLength: data.length,
        sha256: createHash('sha256').update(data).digest('hex') }, 201);
    }
    if (path === 'sticker-preparations') return json({ accountId: 'test', id: 'prep', state: 'available' }, 202);
    if (path.startsWith('messages/') && path.endsWith('/media')) {
      const id = path.split('/')[1];
      const media = attachments.get(id);
      return json({ items: media ? [{ accountId: 'test', messageId: id, id, kind: media.kind,
        variant: 'normal', contentType: media.mime, state: 'available', byteLength: media.data.length,
        sha256: media.invalid ? 'bad' : createHash('sha256').update(media.data).digest('hex') }] : [] });
    }
    if (path.startsWith('media/')) {
      const media = attachments.get(path.split('/')[1])!;
      res.writeHead(200, { 'Content-Type': media.mime });
      return res.end(media.data);
    }
    if (path.startsWith('messages/') && path.includes('/red-packet')) {
      const id = path.split('/')[1];
      packets.requests.push({ method: req.method!, id });
      const messageId = packets.mismatch ? 'other' : id;
      if (path.endsWith('/open') && req.method === 'POST') {
        if (packets.lose) return res.destroy();
        return json({ messageId, sent: true, outcome: packets.outcome,
          detail: { amountCents: 123, records: [{ username: 'hidden-name' }] } });
      }
      if (path.endsWith('/red-packet') && req.method === 'GET') {
        return json({ messageId, redPacketStatus: 'unopened', canOpen: true, isSender: false, senderName: 'hidden-name' });
      }
      return json({}, 400);
    }
    if (/^messages\/[^/]+\/article$/.test(path)) {
      const id = path.split('/')[1];
      if (id==='unavailable-card') return json({error:{code:'article_unavailable'}},502);
      if (!messages.get(id)?.link?.url?.startsWith('https://mp.weixin.qq.com/')) return json({}, 400);
      return json({ messageId: id, markdown: '模拟公众号文章正文'.repeat(id === 'long-article' ? 1000 : 1) });
    }
    if (path.startsWith('messages/')) {
      const row = messages.get(path.slice(9));
      return row ? json(row) : json({}, 404);
    }
    if (/^threads\/[^/]+$/.test(path)) {
      const thread = threads.find(p => p.id === path.split('/')[1]);
      const last = [...messages.values()].reverse().find(m => m.threadId === thread?.id);
      if (!thread || !last) return json({}, 404);
      return json({ ...thread, lastMessage: { ...last, text:last.body } });
    }
    if (path.startsWith('threads/') && path.endsWith('/messages')) {
      const thread = path.split('/')[1];
      const search = url.searchParams.get('search') ?? '';
      const limit = Number(url.searchParams.get('limit') ?? 50);
      const cursor = url.searchParams.get('cursor');
      const prior = cursor && pages.get(cursor);
      if (cursor && (!prior || prior.thread !== thread || prior.search !== search)) {
        return json({ error: { code: 'invalid_cursor' } }, 400);
      }
      const ids = prior ? prior.ids : [...messages.values()].reverse()
        .filter(m => m.threadId === thread && (!search || m.body?.includes(search))).map(m => m.id);
      const nextCursor = ids.length > limit ? 'page/' + pages.size + '?x=2&b=+' : null;
      if (nextCursor) pages.set(nextCursor, { thread, search, ids: ids.slice(limit) });
      return json({ items: ids.slice(0, limit).map(id => messages.get(id)).filter(Boolean), nextCursor });
    }
    if (path === 'sends/by-idempotency-key') {
      native.lookups++;
      const receipt = receipts.get(url.searchParams.get('key')!);
      return receipt ? json(receipt) : json({}, 404);
    }
    if (path === 'sends') {
      const key = String(req.headers['idempotency-key']);
      let data = '';
      for await (const chunk of req) data += chunk;
      const body = JSON.parse(data);
      sent.push({ key, body });
      const receipt = { id: 'wx-test-' + sent.length, state: native.state, accountId: 'test',
        ...(body.kind ? { threadId: body.threadId, serverMessageId: '1000900' } :
          { id: sent.length === 1 ? 'wx-test' : 'wx-test-' + sent.length, destination: native.mismatched ? 'wrong' : body.threadId, serverId: '1000900' }) };
      receipts.set(key, receipt);
      if (native.loseResponse) return res.destroy();
      return json(receipt, 202);
    }
    json({}, 404);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const api = new NativeClient((server.address() as AddressInfo).port, 'test');
  const received: EventEnvelope[] = [];
  const host: Pick<WorldHost, 'pushEvent' | 'blob'> = {
    blob: handle => blobs.get(handle) ?? null,
    async pushEvent(event) {
      const refs = event.blobs?.map(item => {
        if (!('bytes' in item)) throw new Error('expected original bytes');
        const handle = 'log:' + createHash('sha256').update(item.bytes).digest('hex').slice(0, 20);
        blobs.set(handle, { bytes: Buffer.from(item.bytes), mime: item.mime });
        return { handle, mime: item.mime, name: item.name, fallbackText: item.fallbackText };
      });
      const delivered: EventEnvelope = { ...event, cursor: received.length + 1, origin: event.origin ?? 'external', blobs: refs };
      received.push(delivered);
      world.onEventsSettled([delivered], 'delivered');
      return delivered;
    },
  };
  function packet(event: WechatEvent) {
    return 'id: ' + event.cursor + '\r\ndata: ' + JSON.stringify(event) + '\r\n\r\n';
  }
  function push(data: WechatEvent['data'], kind = 'message.committed') {
    const event = { cursor: String(events.length + 1), kind, createdAt: new Date().toISOString(), data };
    events.push(event);
    for (const stream of streams) stream.write(packet(event));
  }
  function incoming(id: string, threadId = 'alice', overrides: Partial<Message> = {}, origin = 'live') {
    const row: Message = { id, threadId, accountId: 'test', type: 1, direction: 'incoming',
      senderId: threadId === 'room@chatroom' ? 'member' : threadId, serverId: '9007199254740993',
      createdAt: new Date().toISOString(), body: '消息 ' + id, ...overrides };
    messages.set(id, row);
    push({ threadId, direction: row.direction, origin, messageId: id });
  }
  const cfg: WechatAgentConfigSection = { enabled: true };
  const secrets = new Map<string, string>();
  const ctx = { cfg, botName: '星河',
    secret: (key: string) => secrets.get(key) || '',
    storeSecret: (key: string, value: string) => { secrets.set(key, value); },
    persist: (patch: Partial<WechatAgentConfigSection>) => {
      for (const name of ['speechInput', 'speechOutput'] as const) {
        if (patch[name]) Object.assign(cfg, { [name]: { ...cfg[name], ...patch[name] } });
      }
    },
  } as WorldContext<WechatAgentConfigSection>;
  const world = new WechatAgentWorld(dir, {
    ready: () => true,
    open: async () => ({ api, serverId: 'isolated' }),
    close: async () => {},
  }, ctx);
  t.after(async () => {
    await world.stop();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    if (dirname(resolve(dir)) === resolve(tmpdir())) rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const invoke = (method: string, ...args: unknown[]) =>
    world.webUi().invoke!('wechat', method, args) as Promise<Record<string, any>>;
  const phase = async (desired: string) => {
    const end = Date.now() + 5500;
    while ((await invoke('state')).phase !== desired) {
      if (Date.now() > end) throw new Error('没有进入 ' + desired);
      await delay(10);
    }
  };
  await world.start(host);
  await phase(online ? 'online' : 'signin');
  const grant = async (ids: string[], send = true) => {
    const { binding } = await invoke('list');
    return invoke('save', binding, ids, send);
  };
  const tool = (name: string, args: object, callId?: string) => world.tools().find(t => t.name === 'wechatagent_' + name)!
    .handler({ ...args }, { role: 'main', callId } as ToolCallContext);
  const reply = (ref: string, text = '收到', quote = false) => tool('send', { ref, text, quote });
  const ref = (n = 0) => JSON.parse(received[n].text).ref as string;
  return { dir, account, accounts, auth, api, world, host, native, sent, requests, requestReads, socialActions, after, received, streams, invoke, phase, grant, attachments, uploads, blobs, threads,
    incoming, push, messages, pages, receipts, ref, reply, tool, packets };
}
