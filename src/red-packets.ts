import type { Message, NativeClient } from './native.ts';

const statuses = { unopened: '未领取', opened: '已领取', all_opened: '已抢完', expired: '已过期' };
function status(value?: string) {
  return value && Object.hasOwn(statuses, value) ? statuses[value as keyof typeof statuses] : '待查询';
}

// Subtype 2001 also covers split bills. Only trust the native parser's structured classification.
export function packetInfo(message: Message, self: string) {
  const s = message.summary;
  if (s?.kind !== 'red_packet') return;
  const targetedElsewhere = !!s.recipientId && s.recipientId !== self;
  const ordinary = message.type === 49 && message.appMessageType === 2001 && s.scene === 'ordinary';
  const eligible = ordinary && !targetedElsewhere && !message.quote;
  return {
    状态: status(s.status),
    类型: !ordinary ? '非普通红包' : targetedElsewhere ? '指定他人' : s.recipientId ? '指定自己' : '普通红包',
    可查询: eligible,
    可尝试领取: eligible && (s.status === 'unknown' || s.status === 'unopened'),
  };
}

export function packetResult(id: string, action: 'inspect' | 'open', result: Awaited<ReturnType<NativeClient['packet']>>) {
  if (result?.messageId !== id) throw new Error('红包回执不匹配，结果不明。');
  const amount = result.detail?.amountCents;
  const own = typeof amount === 'number' && Number.isSafeInteger(amount) && amount > 0
    ? { 本人领取金额分: amount } : {};
  const state = { 状态: status(result.redPacketStatus) };
  // Never send native claim records, account identifiers or arbitrary server text to the model.
  if (action === 'inspect') return JSON.stringify({ ...state, ...own, 可领取: result.canOpen === true && result.isSender === false });
  if (result.outcome === 'done' && result.sent === true) return JSON.stringify({ 结果: '已领取', ...own });
  if (result.outcome === 'settled') return JSON.stringify({ 结果: '已结算或不可领取', ...state, ...own });
  if (result.outcome === 'refused') return JSON.stringify({ 结果: '微信拒绝领取', ...state });
  return packetUnknown;
}

export const packetUnknown = JSON.stringify({ 结果: '领取结果未知，只可查询状态，不要重复领取或声称成功。' });
