import { audioRequest, configure, settings, tokenFor, type ServiceSettings, type VoiceContext } from './voice-service.ts';

export type Synthesizer = (text: string, signal: AbortSignal) => Promise<Buffer>;
export type VoiceSettings = ServiceSettings & { voice: string };

export async function localVoice(options: VoiceSettings, token: string, text: string, signal: AbortSignal) {
  const data = Buffer.from(JSON.stringify({ input: text.trim(), response_format: 'wav',
    model: options.model || undefined, voice: options.voice || undefined }));
  const wav = await audioRequest('speech', options, token, data, 'application/json', signal);
  if (wav.length <= 44 || wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('语音服务没有返回 WAV 音频。');
  }
  return wav;
}

export class VoiceOutput {
  constructor(private readonly system: Synthesizer, private readonly ctx?: VoiceContext) {}

  settings(): VoiceSettings {
    return { ...settings(this.ctx, 'speechOutput'), voice: this.ctx?.cfg.speechOutput?.voice ?? '' };
  }

  configure(value: unknown) {
    configure(this.ctx, 'speechOutput', value);
  }

  synthesize: Synthesizer = async (text, signal) => {
    if (!text.trim() || text.length > 600) throw new Error('请提供 1 到 600 字的语音内容。');
    const s = this.settings();
    if (!s.local) return this.system(text, signal);
    return localVoice(s, tokenFor(this.ctx, 'speechOutput'), text, signal);
  };
}
