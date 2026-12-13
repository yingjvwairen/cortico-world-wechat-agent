import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import type { ToolDef, World, WorldWebUiDecl } from 'cortico/core/types.ts';
import { LocalSpeech, pcm16, speak } from './av.ts';
import { VoiceInput } from './voice-input.ts';
import { VoiceOutput } from './voice-output.ts';
import type { WorldContext } from 'cortico/world.ts';
import type { WechatAgentConfigSection } from './config.ts';
import { kinds, type ChatHost, type MediaRequest } from './media.ts';
import { NativeClient, NativeError, segment, type Account, type Login } from './native.ts';
import { ManagedRuntime, RELEASE, type Runtime } from './runtime.ts';
import { ChatSession } from './session.ts';
import { CALL_TOOLS } from './calls.ts';

const ref = { type: 'string', description: '原微信事件中的回复编号' };
export const WECHATAGENT_TOOL_DECLS: Omit<ToolDef, 'handler'>[] = [
  ...CALL_TOOLS,
  {
    name: 'wechatagent_reply',
    description: '给原消息所在的微信聊天回复文字，可附带原生引用。一次提交一条。',
    tags: ['speak'],
    parameters: {
      type: 'object', additionalProperties: false, required: ['ref', 'text'],
      properties: { ref, text: { type: 'string' }, quote: { type: 'boolean', description: '引用原消息，默认关闭' } },
    },
  },
  {
    name: 'wechatagent_history',
    description: '查看原消息所在微信聊天的最近 12 条记录，了解前文。',
    tags: ['read'],
    parameters: { type: 'object', additionalProperties: false, required: ['ref'], properties: { ref } },
  },
  {
    name: 'wechatagent_attachment',
    description: '重新读取微信消息的附件，返回原件和可用的转写或预览。',
    tags: ['read'], parameters: { type: 'object', additionalProperties: false, required: ['ref'], properties: { ref } },
  },
  {
    name: 'wechatagent_stickers',
    description: '列出可选的微信收藏表情和编号。',
    tags: ['read'], parameters: { type: 'object', additionalProperties: false, required: ['ref'], properties: { ref } },
  },
  {
    name: 'wechatagent_send_media',
    description: '回复一条微信原生图片、表情、文件、语音或视频。handle、text、stickerId 三选一。',
    tags: ['speak'],
    parameters: {
      type: 'object', additionalProperties: false, required: ['ref', 'kind'],
      properties: {
        ref, kind: { type: 'string', enum: [...kinds] },
        handle: { type: 'string', description: '同一微信聊天的附件句柄，或 mem:blobs/wechat/ 下的文件。' },
        text: { type: 'string', description: 'voice 合成中文语音，file 创建文本文件。' },
        name: { type: 'string', description: '接收方看到的文件名，包含扩展名。' },
        stickerId: { type: 'string', description: '微信收藏表情的编号。' },
      },
    },
  },
];

type Phase = 'off' | 'setup' | 'starting' | 'signin' | 'waiting' | 'confirm' | 'syncing' | 'online' | 'error';
type Connection = { serverId: string; api: NativeClient };

function explain(error: unknown) {
  if (error instanceof NativeError) return error.message;
  if (error instanceof Error && /^[\u4e00-\u9fff]/.test(error.message)) return error.message;
  return '无法连接微信服务，请检查本机运行环境后重试。';
}

export class WechatAgentWorld implements World {
  readonly id = 'wechatagent';
  private readonly directory: string;
  private readonly runtime: Runtime;
  private host?: ChatHost;
  private readonly speech: VoiceInput;
  private readonly voice: VoiceOutput;
  private readonly petPort: number;
  private readonly botName: string;
  private controller = new AbortController();
  private timer?: NodeJS.Timeout;
  private pending?: Promise<void>;
  private phase: Phase = 'off';
  private connection?: Connection;
  private account?: Account;
  private session?: ChatSession;
  private operation?: Login;
  private qr?: { generation: number; png: string };
  private problem = '';

  constructor(dataDir: string, runtime?: Runtime, ctx?: WorldContext<WechatAgentConfigSection>) {
    this.directory = join(dataDir, this.id);
    this.botName = ctx?.botName?.trim().slice(0, 64) || 'Coo';
    this.voice = new VoiceOutput(speak, ctx);
    this.speech = new VoiceInput(new LocalSpeech(dataDir, undefined, this.voice.synthesize), ctx);
    this.petPort = 7797;
    try {
      const config = JSON.parse(readFileSync(join(dataDir, '..', 'config.json'), 'utf8'));
      const port = config.worlds?.['desktop-pet']?.port;
      if (Number.isInteger(port) && port > 0 && port <= 65535) this.petPort = port;
    } catch { /* The desktop pet uses 7797 by default. */ }
    this.runtime = runtime ?? new ManagedRuntime(this.directory);
  }

  envPromptVars() { return {}; }

  tools(): ToolDef[] {
    return WECHATAGENT_TOOL_DECLS.map(tool => ({
      ...tool,
      handler: async (args, ctx) => {
        const chat = this.online();
        const signal = chat.taskSignal(ctx.signal);
        if (tool.name === 'wechatagent_call_settings') return chat.proposePolicy(args, signal);
        if (CALL_TOOLS.includes(tool)) return chat.calls.tool(tool.name, args, signal);
        if (typeof args.ref !== 'string') throw new Error('请使用原微信消息的回复编号。');
        if (tool.name === 'wechatagent_history') return chat.history(args.ref, signal);
        if (tool.name === 'wechatagent_attachment') return chat.attachment(args.ref, signal);
        if (tool.name === 'wechatagent_stickers') return chat.stickers(args.ref, signal);
        if (tool.name === 'wechatagent_send_media') {
          if (Object.entries(args).some(([k, v]) => !['ref', 'kind', 'handle', 'text', 'name', 'stickerId'].includes(k) ||
              typeof v !== 'string')) throw new Error('无效的微信媒体参数。');
          const { ref, ...request } = args;
          return chat.reply(ref, '', false, signal, request as unknown as MediaRequest);
        }
        if (typeof args.text !== 'string' || (args.quote !== undefined && typeof args.quote !== 'boolean') ||
            Object.keys(args).some(key => !['ref', 'text', 'quote'].includes(key))) {
          throw new Error('回复只接受原消息编号、文字和引用选项。');
        }
        return chat.reply(args.ref, args.text, args.quote === true, signal);
      },
    }));
  }

  private online() {
    if (!this.session || this.phase !== 'online' || this.controller.signal.aborted) {
      throw new Error('请先在微信助手里登录。');
    }
    return this.session;
  }

  private snapshot() {
    return {
      ...this.session?.snapshot(),
      phase: this.phase, problem: this.problem || this.session?.problem || '', version: RELEASE,
      mediaTools: this.runtime.media?.state,
      account: this.phase === 'online' ? this.account?.ownUsername : undefined,
      contactSyncReady: this.phase === 'online' ? this.account?.contactSyncReady : undefined,
      qr: this.phase === 'waiting' ? this.qr?.png : undefined,
    };
  }

  webUi(): WorldWebUiDecl {
    return {
      label: '微信助手',
      lamps: [{
        label: '微信连接',
        state: this.phase === 'online' ? 'online' : this.phase === 'error' ? 'error' :
          ['starting', 'syncing'].includes(this.phase) ? 'loading' : 'offline',
      }],
      panels: [{ id: 'wechat', title: '微信' }, { id: 'calls', title: '通话' }, { id: 'speech', title: '语音配置' }],
      invoke: async (panel, method, args) => {
        if (panel === 'speech') {
          if (method === 'inputSettings') {
            if (args.length) this.speech.configure(args[0]);
            return this.speech.settings();
          }
          if (method === 'inputTest') {
            const signal = this.controller.signal;
            const sample = await speak('你好，今天的天气怎么样？', signal);
            const text = await this.speech.decode(await pcm16(sample, signal), signal);
            if (!text) throw new Error('识别服务没有听清测试语音。');
            return { text };
          }
        }
        if (panel === 'speech' || panel === 'calls') {
          if (method === 'voiceSettings') {
            if (args.length) this.voice.configure(args[0]);
            return this.voice.settings();
          }
          if (method === 'voicePreview') {
            const wav = await this.speech.synthesize('你好呀，我是' + this.botName + '。现在听得到我的声音吗？', this.controller.signal);
            return { wav: wav.toString('base64') };
          }
          if (panel === 'speech') throw new Error('未知语音操作。');
          if (method === 'state' && !this.session) return { offline: true };
          const session = this.online();
          const result = ['policy', 'decision', 'manager'].includes(method) ? await session.setCallPolicy(method, args)
            : await session.calls.invoke(method, args);
          if (Array.isArray(result)) return result;
          return { ...result, ...session.policy.snapshot(), binding: session.snapshot().binding };
        }
        if (panel !== 'wechat') throw new Error('未知面板。');
        if (method === 'state') return this.snapshot();
        if (!this.host) throw new Error('请先启用微信助手。');
        if (method === 'prepareMedia') {
          this.runtime.media?.prepare(this.controller.signal);
        } else if (method === 'connect') {
          if (['setup', 'error'].includes(this.phase)) this.run('connect');
        } else if (method === 'login') {
          if (this.phase === 'signin') {
            await this.pending;
            if (this.phase === 'signin') this.run('login');
          }
        } else if (method === 'list') {
          return this.online().list(String(args[0] ?? '').trim().slice(0, 100), String(args[1] ?? ''));
        } else if (method === 'save') {
          await this.online().apply(String(args[0]), args[1] as string[], args[2] as boolean);
        } else if (method === 'receipts') {
          await this.online().checkReceipts();
        } else {
          throw new Error('未知操作。');
        }
        return this.snapshot();
      },
      promptDocs: [{
        key: 'worlds.wechatagent.envPrompt', title: '微信助手', description: '微信消息和回复方式',
        role: 'envPrompt', path: fileURLToPath(new URL('./ENV_PROMPT.md', import.meta.url)),
      }],
    };
  }

  async start(host: ChatHost) {
    if (this.host) return;
    this.host = host;
    this.controller = new AbortController();
    await this.runtime.media?.init(this.controller.signal);
    if (this.runtime.ready()) this.run('connect');
    else this.phase = 'setup';
  }

  private run(action: 'login' | 'connect' | 'refresh') {
    if (this.pending || !this.host) return;
    clearTimeout(this.timer);
    const signal = this.controller.signal;
    if (action === 'connect' || action === 'login') this.phase = 'starting';
    this.pending = this.refresh(action, signal).catch(async error => {
      if (signal.aborted) return;
      this.problem = explain(error);
      this.phase = 'error';
      this.qr = undefined;
      this.operation = undefined;
      await this.session?.stop();
      this.session = undefined;
      this.connection = undefined;
      await this.runtime.close();
    }).finally(() => {
      this.pending = undefined;
      if (signal.aborted || this.phase === 'error') return;
      const awaitingContacts = this.phase === 'online' && this.account?.contactSyncReady === false;
      this.timer = setTimeout(() => this.run('refresh'), this.operation || awaitingContacts ? 1200 : 8000);
      this.timer.unref();
    });
  }

  private async refresh(action: string, signal: AbortSignal) {
    this.connection ??= await this.runtime.open(signal);
    const { api, serverId } = this.connection;
    const list = await api.json<{ items: Account[] }>('/accounts', signal);
    if (list.items.length > 1) throw new Error('此微信助手的数据目录中存在多个账号，请检查配置。');
    let account = list.items[0];
    if (action === 'login' && !account) {
      account = await api.json<Account>('/accounts', signal, { alias: 'Coopanion' });
    }
    this.problem = '';
    if (this.account?.id !== account?.id || this.account?.ownUsername !== account?.ownUsername ||
        !account?.authenticated || account.connection !== 'online') {
      await this.session?.stop();
      this.session = undefined;
    }
    this.account = account;
    signal.throwIfAborted();
    if (account?.authenticated && account.ownUsername && account.connection === 'online') {
      this.operation = undefined;
      this.qr = undefined;
      if (!this.session && this.host) {
        this.session = new ChatSession(api, account, serverId, this.directory, this.host, this.speech, this.petPort, this.botName);
        this.session.start();
        this.session.calls.start();
        void this.session.checkReceipts().catch(() => {});
      }
      this.phase = 'online';
      return;
    }
    if (!account) {
      this.phase = 'signin';
      return;
    }
    const prefix = '/accounts/' + segment(account.id);
    if (action === 'login' && !this.operation) {
      this.operation = await api.json<Login>(prefix + '/auth/login', signal,
        { strategy: 'qr', allowQr: true, timeoutSeconds: 180 }, randomUUID());
    } else if (this.operation) {
      this.operation = await api.json<Login>(prefix + '/account-operations/' + segment(this.operation.id), signal);
    }
    const login = this.operation;
    if (!login) {
      this.phase = account.connection === 'reconnecting' || account.authenticated ? 'syncing' : 'signin';
      return;
    }
    if (login.accountId !== account.id) throw new Error('登录账号已变化。');
    if (login.state === 'awaiting_scan') {
      const generation = login.result?.qrGeneration;
      if (generation && login.result?.qrAvailable && generation !== this.qr?.generation) {
        const path = prefix + '/account-operations/' + segment(login.id) + '/qr?generation=' + generation;
        try {
          this.qr = { generation, png: await api.qr(path, signal) };
        } catch (error) {
          if (!(error instanceof NativeError && error.code === 'login_challenge_superseded')) throw error;
          this.qr = undefined;
        }
      }
      this.phase = 'waiting';
    } else if (login.state === 'awaiting_approval') {
      this.phase = 'confirm';
      this.qr = undefined;
    } else if (['queued', 'running', 'starting', 'submitting', 'resuming', 'authenticating'].includes(login.state)) {
      this.phase = 'starting';
    } else {
      this.operation = undefined;
      this.qr = undefined;
      this.phase = login.state === 'succeeded' ? 'syncing' : 'signin';
      if (this.phase === 'signin') this.problem = '本次登录未完成，请重新扫码。';
    }
  }

  async stop() {
    this.host = undefined;
    this.controller.abort();
    clearTimeout(this.timer);
    await this.runtime.media?.settled();
    await this.pending;
    await this.session?.stop();
    this.session = undefined;
    this.speech.reset();
    await this.runtime.close();
    this.connection = undefined;
    this.account = undefined;
    this.operation = undefined;
    this.qr = undefined;
    this.phase = 'off';
  }
}
