import { request } from 'node:http';
import type { WorldContext } from 'cortico/world.ts';
import type { WechatAgentConfigSection } from './config.ts';

export type ServiceSettings = { local: boolean; port: number; model: string; authenticated: boolean };
export type VoiceContext = Pick<WorldContext<WechatAgentConfigSection>, 'cfg' | 'secret' | 'storeSecret' | 'persist'>;
type Service = 'speechInput' | 'speechOutput';
const secrets = { speechInput: 'WECHATAGENT_TRANSCRIPTION_TOKEN', speechOutput: 'WECHATAGENT_SPEECH_TOKEN' };

function validPort(port: unknown): port is number {
  return typeof port === 'number' && Number.isInteger(port) && port > 0 && port <= 65535;
}

export function settings(ctx: VoiceContext | undefined, kind: Service) {
  const s = ctx?.cfg[kind];
  return { local: s?.local ?? false, port: s?.port ?? 0, model: s?.model ?? '', authenticated: s?.authenticated ?? false };
}

export function configure(ctx: VoiceContext | undefined, kind: Service, value: unknown) {
  if (!ctx || !value || typeof value !== 'object') throw new Error('无法保存语音设置。');
  const { local, port, model, voice = '', token = '', clearToken } = value as Record<string, unknown>;
  const before = settings(ctx, kind);
  if (local === false) {
    ctx.persist({ [kind]: { local: false } });
    return;
  }
  if (local !== true || !validPort(port) || typeof model !== 'string' || typeof voice !== 'string' ||
      model.length > 128 || voice.length > 128 || /[\r\n\0]/.test(model + voice) ||
      typeof token !== 'string' || token.length > 1024 || /[^\x21-\x7e]/.test(token)) {
    throw new Error('请检查语音端口、模型和令牌。');
  }
  if (kind === 'speechInput' && !model.trim()) throw new Error('请填写识别服务使用的模型名称。');
  // A key is never copied between input and output, or forwarded to a different endpoint.
  const authenticated = !!token || (before.authenticated && port === before.port && clearToken !== true);
  if (token) ctx.storeSecret(secrets[kind], token);
  ctx.persist({ [kind]: { local, port, model: model.trim(), authenticated,
    ...(kind === 'speechOutput' && { voice: voice.trim() }) } });
}

export function tokenFor(ctx: VoiceContext | undefined, kind: Service) {
  return ctx?.cfg[kind]?.authenticated ? ctx.secret(secrets[kind]) : '';
}

// Loopback only. No redirects, proxy discovery, or access to another World's private settings.
export function audioRequest(path: 'speech' | 'transcriptions', s: ServiceSettings, token: string,
  data: Buffer, contentType: string, signal: AbortSignal): Promise<Buffer> {
  signal.throwIfAborted();
  if (!validPort(s.port)) throw new Error('本机语音端口无效。');
  if (s.authenticated && !token) throw new Error('请重新填写本机语音接口令牌。');
  const synthesis = path === 'speech';
  const limit = synthesis ? 16 * 1024 * 1024 : 256 * 1024;
  return new Promise((resolve, reject) => {
    const req = request({
      hostname: '127.0.0.1', port: s.port, path: '/v1/audio/' + path, method: 'POST', agent: false,
      headers: { 'Content-Type': contentType, 'Content-Length': data.length, Accept: synthesis ? 'audio/wav' : 'application/json',
        ...(s.authenticated && { Authorization: 'Bearer ' + token }) },
      signal: AbortSignal.any([signal, AbortSignal.timeout(synthesis ? 90000 : 20000)]),
    }, res => {
      if (res.statusCode !== 200) {
        reject(new Error(res.statusCode === 401 || res.statusCode === 403 ? '请核对本机语音接口令牌。' :
          synthesis ? '本机语音接口暂时无法合成，请检查服务和音色设置。' : '本机语音识别失败，请检查服务和模型。'));
        res.destroy();
        return;
      }
      let size = 0;
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > limit) {
          reject(new Error(synthesis ? '合成音频过长，请分成短句。' : '语音识别返回的数据过大。'));
          res.destroy();
        } else chunks.push(chunk);
      });
      res.on('error', () => reject(signal.aborted ? signal.reason : new Error('本机语音传输中断。')));
      res.on('end', () => resolve(Buffer.concat(chunks)));
    });
    req.on('error', () => reject(signal.aborted ? signal.reason : new Error('本机语音服务未响应，请检查端口和运行状态。')));
    req.end(data);
  });
}
