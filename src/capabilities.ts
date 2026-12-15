import type { CallCommand, CallMediaCommand } from './vendor/calls-types.ts';
import type { ToolDef } from 'cortico/core/types.ts';
import { catalog, routeOf } from './native-ops.ts';

export const commands = {
  'call.hello': '握手', 'call.ready': '协商音视频',
  'call.dial': 'wechatagent_dial · 好友或群聊', 'call.join': 'wechatagent_invitation · join',
  'call.answer': 'wechatagent_invitation · join', 'call.reject': 'wechatagent_invitation · reject',
  'call.cancel': 'wechatagent_invitation · leave', 'call.hangup': 'wechatagent_invitation · leave',
  'call.invite': 'wechatagent_call · invite', 'call.mute': 'wechatagent_call · mute',
  'call.camera': 'wechatagent_call · video', 'call.watch': 'wechatagent_call · watch',
  'call.clear_audio': '打断语音', 'call.clear_video': '切换画面清除旧帧',
  'media.attach': '绑定本次通话', 'track.start': '确认媒体轨道', 'video.request_keyframe': '恢复接收视频后刷新关键帧',
} satisfies Record<CallCommand['type'] | CallMediaCommand['type'] | 'call.hello',string>;

const groups: Record<string, string[]> = {
  messages: ['send','group_members','stickers','attachment','red_packet','history'],
  calls: ['dial','invitation','call','say','look','scene'],
  social: ['native','job'],
  chats: ['chats'],
};

export function discover(args: Record<string,unknown>, tools: Omit<ToolDef,'handler'>[], live: object | undefined) {
  const { operation, category, offset = 0 } = args;
  if (typeof operation === 'string' && operation.startsWith('wechatagent_')) {
    const tool = tools.find(t => t.name === operation);
    if (!tool) throw new Error('没有找到该微信工具。');
    return JSON.stringify(tool);
  }
  if (typeof operation === 'string') {
    const route = routeOf(operation);
    if (route.mode !== 'action') return JSON.stringify({ operation, mode:route.mode,
      description:route.summary, entry:route.category === 'calls' ? '查看 calls 分类' : '由内置流程或本机面板处理' });
    return catalog(args, { permission:'由桌宠结合聊天与记忆判断。' });
  }
  if (args.typeName || typeof category === 'string' && !Object.hasOwn(groups, category)) return catalog(args);
  const builtin = Object.fromEntries(Object.entries(groups).map(([k,names]) =>
    [k,names.map(n => 'wechatagent_'+n)]));
  let result: unknown;
  if (typeof category === 'string') {
    result = { tools: builtin[category],
      ...(category === 'calls' && { commands, available:live ?? '尚未连接' }),
      ...(category === 'messages' && { account:JSON.parse(catalog({category})), daily:'wechatagent_send' }),
      ...(category === 'social' && { status:'wechatagent_job' }),
    };
  } else {
    result = { tools:builtin, runtime:live ?? '未连接', native:JSON.parse(catalog({})),
      usage:'category 查分类，operation 查工具或原生参数。事务由原生组件确认，实际可用性取决于账号和聊天。' };
  }
  const text = JSON.stringify(result);
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || offset > text.length) throw new Error('目录偏移无效。');
  return text.length <= 6500 ? text : JSON.stringify({part:text.slice(offset,offset+5500),
    nextOffset:offset+5500<text.length?offset+5500:null});
}
