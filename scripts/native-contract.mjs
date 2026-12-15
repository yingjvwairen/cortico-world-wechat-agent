// Regenerate using agent-wechat 4.7.1's openapi.json. No network access or account required.
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
const source = readFileSync(process.argv[2]);
const api = JSON.parse(source);
if (api.info.title !== 'agent-wechat daemon API') throw Error('Expected the native agent-wechat contract.');
const definitions = {};
const routes = {};
const compact = value => {
  if (value.$ref) {
    const key = value.$ref.split('/').at(-1);
    if (!Object.hasOwn(definitions, key)) {
      definitions[key] = {};
      definitions[key] = compact(api.components.schemas[key]);
    }
    return { ref: key };
  }
  const result = {};
  for (const key of ['type','const','minimum','maximum','required','additionalProperties']) {
    if (Object.hasOwn(value, key)) result[key] = value[key];
  }
  if (value.items) result.items = compact(value.items);
  if (value.properties) result.properties = Object.fromEntries(Object.entries(value.properties).map(([k,v]) => [k,compact(v)]));
  if (value.oneOf || value.anyOf) result.variants = (value.oneOf ?? value.anyOf).map(compact);
  return result;
};
const integrated = new Set(('listAccounts getAccount getAccountOperation getAccountOperationQr login connect getCurrentCall ' +
  'openCallControlSocket openCallMediaSocket streamEvents listEvents getRedPacket openRedPacket getStatus').split(' '));
const local = new Set(('createAccount removeAccount updateAccount cancelAccountOperation disconnectAuth logoutLocal ' +
  'createCallSocketTicket acknowledgeEvents disconnect forgetCredentials logout createMediaTicket cancelOperation getOperation ' +
  'getOperationQr recoverProjection shutdownDaemon prepareOfficialProfile listTokens issueToken revokeToken').split(' '));
for (const [path, methods] of Object.entries(api.paths)) for (const [method, op] of Object.entries(methods)) {
  const id = op.operationId;
  if (!id || routes[id]) throw Error('Duplicate route: ' + id);
  const params = op.parameters ?? [];
  const q = params.filter(p => p.in === 'query');
  if (q.length > 1 || q.some(p=>p.style !== 'form' || !p.explode)) throw Error('Unexpected query type on ' + id);
  const headers = params.filter(p => p.in === 'header').map(p => p.name);
  if (headers.some(k=>!['Idempotency-Key','If-Match'].includes(k))) throw Error('Unexpected header: ' + id);
  const content = op.requestBody?.content?.['application/json'];
  const body = content?.['x-agent-wechat-untyped'] && op['x-agent-wechat-sdk-request']?.length
    ? {oneOf:op['x-agent-wechat-sdk-request']} : content?.schema;
  const mode = integrated.has(id) ? 'builtIn' : local.has(id) ? 'local' : 'action';
  if (mode === 'action' && !path.startsWith('/v1/accounts/{a}/') && id !== 'health') throw Error('Unclassified: ' + id);
  routes[id] = { method:method.toUpperCase(), path, category:op.tags[0], mode, summary:op.summary,
    ...(q.length && { query:compact(q[0].schema) }), ...(body && { body:compact(body), required:!!op.requestBody.required }),
    ...(headers.includes('Idempotency-Key') && {idempotent:true}), ...(headers.includes('If-Match') && {revision:true}),
    ...(!Object.entries(op.responses).some(([status,v])=>status.startsWith('2') && v.content?.['application/json']) && {binary:true}) };
}
const section=(name,obj)=>'export const '+name+' = {\n'+Object.entries(obj).map(([k,v])=>'  '+JSON.stringify(k)+': '+JSON.stringify(v)+',').join('\n')+'\n};\n';
const digest=createHash('sha256').update(source).digest('hex');
const data='// Generated from agent-wechat v4.7.1 (MIT) by scripts/native-contract.mjs. Input SHA256 '+digest+'\n'+
  section('nativeRoutes',routes)+section('nativeTypes',definitions);
const docs=['# 微信原生接口清单','', '按 agent-wechat 4.7.1 的 OpenAPI 文件生成。每行是一个 HTTP 方法和路径组合。','',
  '「工具」由原生工具分发，由桌宠结合来源和记忆判断。「内置」由专用流程处理。「本机」仅供本机服务维护。详见[使用范围与能力审查](capabilities.md)。',
  '', '| 操作 | 分类 | 入口 | 方法和路径 |', '| --- | --- | --- | --- |'];
const labels={action:'工具',builtIn:'内置',local:'本机'};
for (const [id,r] of Object.entries(routes)) docs.push('| '+id+' | '+r.category+' | '+labels[r.mode]+' | '+r.method+' '+r.path+' |');
for (const [path,s] of [['src/native-contract.ts',data],['docs/native-operations.md',docs.join('\n')+'\n']]) {
  if (process.argv.includes('--check')) {
    if (readFileSync(resolve(path),'utf8').replaceAll('\r\n','\n')!==s) throw Error('Regenerate '+path);
  } else writeFileSync(resolve(path),s);
}
for (const mode of Object.keys(labels)) console.log(mode, Object.values(routes).filter(r=>r.mode===mode).length);
