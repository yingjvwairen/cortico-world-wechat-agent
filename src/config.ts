import type { WorldSection } from 'cortico/world.ts';
import type { VoiceSettings } from './voice-output.ts';
import type { ServiceSettings } from './voice-service.ts';

export type WechatAgentConfigSection = WorldSection & { speechOutput?: VoiceSettings; speechInput?: ServiceSettings };
export const WECHATAGENT_DEFAULTS: WechatAgentConfigSection = { enabled: false };
