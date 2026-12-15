import {readFileSync, writeFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {nativeRoutes, nativeTypes} from '../src/native-contract.ts';
import {WECHATAGENT_TOOL_DECLS as tools} from '../src/world.ts';
import {commands, discover} from '../src/capabilities.ts';
import {catalog} from '../src/native-ops.ts';
import {kinds} from '../src/media.ts';
import {sendTool} from '../src/outgoing.ts';

const read = (name: string) => readFileSync(name,'utf8').replaceAll('\r\n','\n');
const rows = Object.entries(nativeRoutes);
const by = (mode:string) => rows.filter(([,entry])=>entry.mode===mode).map(([k])=>k);
const actions=by('action'), local=by('local'), builtin=by('builtIn');
assert.equal(rows.length,actions.length+local.length+builtin.length);
const menu=JSON.parse(discover({},tools,undefined));
assert.deepEqual(Object.values(menu.native).flatMap((x:any)=>x.operations).sort(),actions.slice().sort());
const names = new Set(tools.map(t=>t.name));
const listed = new Set(Object.values(menu.tools).flat());
for (const n of listed) assert.ok(names.has(String(n)),String(n));
for (const n of names) assert.ok(listed.has(n) || n==='wechatagent_capabilities',n);
for (const op of actions) {
  const data=JSON.parse(discover({operation:op},tools,undefined));
  assert.ok(data.permission?.includes('由桌宠结合聊天与记忆判断') || data.part, op);
}
const sdk = read('src/vendor/calls-types.ts');
const wire = (name:string) => {
  const union = sdk.split('export type '+name+' = ')[1].split(';\n')[0];
  return [...union.matchAll(/"type": "([^"]+)"/g)].map(match=>match[1]);
};
const control = wire('CallCommand'), media = wire('CallMediaCommand');
assert.deepEqual(['call.hello',...control,...media].sort(),Object.keys(commands).sort());
const calls=read('src/calls.ts');
const upstream=read('src/vendor/native-calls.ts');
for(const key of Object.keys(commands)) assert.ok(upstream.includes('"'+key+'"'),key);
for(const method of ['ready','dial','startConference','invite','answer','joinConference','setCamera','setMute','setWatching','clearVideo','clearAudio','requestKeyframe','end']) {
  assert.ok(calls.includes('.'+method+'('),method+' 没有通话调用方');
}
const content = (sendTool.parameters as any).properties;
const families:Record<string,string[]> = {
  NativeTextSendRequest:['text'], ShareSendRequest:['share','music'], PatSendRequest:['pat'],
  ContactCardSendRequest:['contact_card'], GroupNoteSendRequest:['group_note'],
  StickerSendRequest:['sticker'], MediaSendRequest:kinds.filter(k=>k!=='sticker'),
};
assert.deepEqual(Object.keys(families).sort(),nativeRoutes.createSend.body.variants.map(r=>r.ref).sort());
assert.deepEqual(Object.values(families).flat().sort(),content.kind.enum.slice().sort());
const textFields=Object.keys(nativeTypes.NativeTextSendRequest.properties).sort();
assert.deepEqual(textFields,['mentions','quote','text','threadId']);
assert.deepEqual(Object.keys(nativeTypes.TextMentions.properties).sort(),['all','positions','userIds']);
assert.deepEqual(Object.keys(nativeTypes.TextMentionPosition.properties).sort(),['end','index','start']);
assert.ok(JSON.stringify(JSON.parse(catalog({operation:'createSend'}))).includes('mentions'));
assert.deepEqual(Object.keys(nativeTypes.MomentPostRequest.properties).sort(),['content','mentions','visibility']);
assert.deepEqual(Object.keys(nativeTypes.NativeContactRequestAccept.properties).sort(),['expectedVersion','privacy']);
const lines = [
  '# 微信助手能力审查', '',
  '基线为 agent-wechat 4.7.1。此页由 `pnpm audit:wechat` 校验，用 `node --import tsx scripts/audit.ts --write` 更新。',
  '静态归类说明有哪些入口。实际能否调用还取决于微信账号、客户端、聊天接入范围和实时返回。模拟测试无法证明真人已收到消息。','',
  '## 从场景查入口','',
  '| 场景 | 入口 | 范围 |','| --- | --- | --- |',
  '| 找聊天与历史 | wechatagent_chats、wechatagent_history | 接入范围内可按聊天主动查阅。用短引用 ref 定位消息。当前提问与所选历史消息分别核对。 |',
  '| 会话和发言人 | wechatagent_chats、消息及通话事件 | 用 wechatId 识别发言账号并精确查找好友或群成员，chat 指定目标会话。记忆由 Coopanion 管理。 |',
  '| 发送 | wechatagent_send | 自主联系用 chat，原聊天用 ref。目标与来源分别记录。文字和媒体使用相同的回执机制。 |',
  '| 联系人与朋友圈 | wechatagent_native、wechatagent_job | 自主查看和处理好友申请，发布自己的朋友圈。群管理等账号操作由桌宠按实际情况判断。 |',
  '| 电脑和付款 | 桌宠及外部应用 | 桌宠理解意图和约定，原应用负责身份验证。 |',
  '| 微信登录和账号维护 | 本机面板或托管服务 | 不提供登录密钥、令牌与服务控制工具。 |','',
  '## 发送请求','',
  '七类请求都经过同一发送记录和回执查询。成员提醒、行内位置与引用属于文字字段。全体提醒由原生入口提供，仍受微信自身的群权限约束。媒体协议没有文字引用字段。','',
  '| 上游类型 | 日常入口 kind | 说明 |','| --- | --- | --- |',
  ...Object.entries(families).map(([type,keys])=>'| '+type+' | '+keys.join('、')+' | '+(
    type==='MediaSendRequest'?'日常使用附件句柄。上传源编号、清晰度等参数走原生入口。':
    type==='NativeTextSendRequest'?'文字可同时引用并 @ 多人。':'按聊天和内容核对目标。')+' |'),
  '', '## 实时通话','',
  '协议包含 '+control.length+' 种控制命令、'+media.length+' 种媒体命令和单独的握手。WebSocket 的每条指令单独核对，不能由 HTTP 路由数量推断。','',
  '| 命令 | 模型工具或内部用途 |','| --- | --- |',
  ...Object.entries(commands).map(([cmd,use])=>'| `'+cmd+'` | '+use+' |'),
  '', '## HTTP 接口','',
  '共 '+rows.length+' 条。原生工具分发 '+actions.length+' 条，内置 '+builtin.length+' 条，本机维护 '+local.length+' 条。方法和路径见[原生接口清单](native-operations.md)。',
  '下方按接口用途分类。桌宠自行判断何时使用当前账号的原生工具。技术边界包括真实账号和会话的绑定、设备状态，以及原应用的要求。','',
];
const table=new Map<string,string[]>();
for (const id of actions) {
  const category=nativeRoutes[id as keyof typeof nativeRoutes].category;
  table.set(category,[...(table.get(category)??[]),id]);
}
for(const [k,ops] of [...table,['内置流程',builtin] as const,['本机维护',local] as const]) {
  lines.push('### '+k+'（'+ops.length+'）','',ops.map(op=>'`'+op+'`').join('、'),'');
}
lines.push('## 验证与升级','',
  '更新上游时先用 `node scripts/native-contract.mjs <openapi.json> --check` 检查原文件摘要与转换结果。同步新版类型和客户端后，再运行能力审查、类型检查与测试。新接口不能仅靠名称推断权限。',
  '消息顺序、重试、旧回执、申请变化和跨聊天路由见 `tests/agency.test.ts`。媒体和通话使用隔离 HTTP、WebSocket 服务。原生目录的全部可分发操作在 `tests/native-ops.test.ts` 验证路径与请求结构。','');
const output = lines.join('\n');
if (process.argv.includes('--write')) writeFileSync('docs/capabilities.md',output);
else assert.equal(read('docs/capabilities.md'),output,'能力清单已变化，请重新审查。');
console.log({http:rows.length,action:actions.length,builtIn:builtin.length,local:local.length,call:control.length,media:media.length,send:Object.keys(families).length,tools:names.size});
