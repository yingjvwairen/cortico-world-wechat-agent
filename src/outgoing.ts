import type { ToolDef } from 'cortico/core/types.ts';
import { kinds, type MediaRequest } from './media.ts';
import { memberIds } from './group-members.ts';
import { hash } from './outbox.ts';
import { stable } from './native-ops.ts';

type Bag = Record<string, unknown>;
const cards = ['share', 'music', 'pat', 'contact_card', 'group_note'];
const supported = ['text', ...kinds, ...cards];
export const sendTool: Omit<ToolDef, 'handler'> = {
  name: 'wechatagent_send', tags: ['speak'],
  description: '给已接入的聊天发送一条消息。回复用 ref，自主联系用 chat，可连续调用，每次一条。文字可引用和 @。已发出或结果不明时不要重发。卡片字段用能力目录查询 createSend。',
  parameters: { type:'object', additionalProperties:false, properties:{
    ref:{type:'string', description:'微信原消息的短引用 ref。回应原消息时提供，主动联系使用目标 chat。'},
    chat:{type:'string', description:'目标唯一名称或聊天编号，自主发起时必填。'},
    kind:{type:'string', enum:supported, description:'默认 text。'},
    text:{type:'string', description:'正文。voice 可合成语音，file 可生成文本文件。'},
    quote:{type:'boolean', description:'原生引用 ref 的原消息，仅限同聊天文字。'},
    quoteId:{type:'string', description:'选用同一聊天的目标消息 ref 作为引用对象，保留提问消息的 ref。'},
    mentions:{type:'array',items:{type:'string'},description:'本群需 @ 的成员编号，微信会添加名字。'},
    positions:{type:'array',description:'可选，指定正文里的 @ 位置，按微信 UTF-16 协议。',items:{
      type:'object',required:['start','end','index'],additionalProperties:false,
      properties:{start:{type:'integer'},end:{type:'integer'},index:{type:'integer'}}}},
    handle:{type:'string',description:'同一聊天收到的附件或 mem:blobs/wechat/ 下的文件。'},
    name:{type:'string'}, stickerId:{type:'string'},
    card:{type:'object',description:'卡片、拍一拍等原生字段，省略 kind 和 threadId。拍一拍填 userId，网页卡片填 title、url。'},
  } },
};

function string(value: unknown, key:string) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('请填写有效的 ' + key + '。');
  return value;
}

// The destination and upstream quote are always supplied by the session, never by a card.
export function messageIntent(input: Bag) {
  const { ref, chat, kind = 'text', ...payload } = input;
  const only = (...keys:string[]) => {
    if (Object.keys(payload).some(k => !keys.includes(k))) throw new Error('该消息类型不支持这些字段，未发送。');
  };
  if (typeof kind !== 'string' || !supported.includes(kind)) throw new Error('请选择支持的消息类型。');
  if (kind === 'text') {
    only('text','quote','quoteId','mentions','positions');
    const text = string(input.text, 'text');
    if (Buffer.byteLength(text) > 65536) throw new Error('文字不能超过 64 KiB。');
    if (input.quote !== undefined && typeof input.quote !== 'boolean') throw new Error('引用选项应为布尔值。');
    const quote = input.quote === true;
    const quoteId = input.quoteId === undefined ? undefined : string(input.quoteId, 'quoteId');
    if (quote && (quoteId || !ref)) throw new Error('引用原消息须有 ref，引用历史只传 quoteId。');
    const ids = input.mentions === undefined ? undefined : memberIds(input.mentions, 128);
    const positions = input.positions;
    if (positions !== undefined && (!ids || !Array.isArray(positions) || !positions.length)) throw new Error('行内提醒必须指定群成员和位置。');
    const body: Bag = { text, ...(ids && { mentions: { userIds:ids, ...(positions && { positions }) } }) };
    const digest = quoteId || positions ? hash([stable(body),quote,quoteId]) : ids ? hash([text,quote,ids]) : hash([text,quote]);
    return { kind, body, digest, quote, quoteId, ids };
  }
  if (cards.includes(kind)) {
    only('card');
    const card = input.card;
    if (!card || typeof card !== 'object' || Array.isArray(card) || 'threadId' in card || 'kind' in card) {
      throw new Error('请在 card 里填写原生内容，目标聊天由微信助手核对。');
    }
    const body: Bag = {kind,...card};
    return { kind, body, digest:hash([stable(body)]) };
  }
  only('name','handle','text','stickerId');
  for (const [key,value] of Object.entries(payload)) string(value,key);
  const media = {kind,...payload} as MediaRequest;
  const digest = hash([kind,media.text,media.handle,media.name,media.stickerId]);
  return {kind,media,digest};
}
