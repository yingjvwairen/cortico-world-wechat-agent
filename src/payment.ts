// A payment may be grounded in the speaker's earlier messages or in the original checkout UI.
// This module validates facts and scope. Only the model can interpret the user's intent and see that UI.
const numeral = /(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|[零〇一二两三四五六七八九十百千万亿点]+/u.source;
const currency = /人民币|美元|港元|欧元|英镑|日元|[A-Z]{3}|\p{Sc}/u.source;
const unit = /(?:元|块钱?|圆)(?:[零〇一二两三四五六七八九0-9]{1,2}[角毛分]?){0,2}/u.source;
const money = new RegExp('(?:' + currency + ')(?:' + numeral + ')(?:' + unit + ')?|' +
  '(?:' + numeral + ')(?:' + currency + '|' + unit + ')', 'gu');
const normalize = (s: string) => s.normalize('NFKC').replace(/\s+/gu, '');
const textField = (s: unknown, max: number): s is string =>
  typeof s === 'string' && s.length <= max && !!s.trim() && !/[\p{Cc}\p{Cf}]/u.test(s);

export interface Order {
  app: string;
  id: string;
}
export interface Terms { 收款方: string; 总额: string; 应用?: string; 订单标识?: string }

export function termsFor(args: Record<string, unknown>, originals: string[]): Terms {
  const { payee, amount, order } = args;
  if (!textField(payee, 100) || !textField(amount, 48)) throw new Error('请核对收款方和含币种的总额。');
  const sum = normalize(amount);
  const recipient = normalize(payee);
  if (recipient === sum || sum.match(money)?.[0] !== sum || !/[1-9一二两三四五六七八九十百千万亿]/u.test(sum)) {
    throw new Error('付款信息不符，请核对收款方、币种和完整总额。');
  }
  const result = { 收款方: payee.trim(), 总额: amount.trim() };
  if (order !== undefined) {
    if (!order || typeof order !== 'object' || Array.isArray(order) || Object.keys(order).some(k => !['app', 'id'].includes(k))) {
      throw new Error('需提供来自原应用的订单信息。');
    }
    const { app, id } = order as Order;
    if (!textField(app, 80) || !textField(id, 160)) throw new Error('请先核对原应用和能唯一定位这笔订单的标识。');
    return { ...result, 应用: app.trim(), 订单标识: id.trim() };
  }
  const sources = originals.map(normalize);
  if (!sources.some(s => s.includes(recipient)) || !sources.some(s => s.match(money)?.includes(sum))) {
    throw new Error('与指定发言的收款方或总额不符。可引用同一人同一聊天的前文，或先在原应用核对唯一订单。');
  }
  return result;
}

// A reply can have a host prefix. Require the entire tuple in one flat result, not
// substrings assembled from several candidates, or an ID that prefixes a different order.
export function matchesReview(notice: string, marker: string, terms: Terms) {
  if (!terms.应用 || !terms.订单标识 || !notice.includes(marker)) return false;
  const start = notice.indexOf('{');
  const end = notice.lastIndexOf('}');
  if (start < 0 || end <= start) return false;
  try {
    const value = JSON.parse(notice.slice(start, end + 1));
    return value.marker === marker && value.unique === true && value.unpaid === true &&
      value.app === terms.应用 && value.id === terms.订单标识 &&
      value.payee === terms.收款方 && value.amount === terms.总额;
  } catch { return false; }
}
