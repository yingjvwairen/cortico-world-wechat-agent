import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { nativeRoutes, nativeTypes } from '../src/native-contract.ts';
import { catalog, operationRequest, routeOf } from '../src/native-ops.ts';
import { NativeClient } from '../src/native.ts';
import { SocialTools } from '../src/social.ts';
import { migratePolicy, CallPolicy } from '../src/call-policy.ts';
import { fixture, until } from './fixture.ts';

test('旧版主管理员、审批人和未决申请不自动获得新增权限，保留通话偏好', () => {
  const legacy = { manager: { id: 'owner', since: 100 }, rules: [
    {id:'owner', approver:true, voice:false,video:false},
    {id:'friend', approver:true, paymentManagerGrant:{ id:'x',since:200 },voice:true,video:false},
    {id:'group', approver:false, computerSince:101,voice:false,video:true},
  ] };
  const peers = legacy.rules.map(p=>({id:p.id,name:p.id,kind:p.id === 'group'?'group':'direct'}));
  let state = migratePolicy(legacy, peers);
  const p = new CallPolicy(()=>peers,()=>state,s=>{state=s;});
  assert.deepEqual(p.peers().map(x=>x.admin),[false,false,false]);
  assert.ok(p.snapshot().reviewAdmin);
  assert.equal(p.peers()[0].voice,false);
  assert.equal(p.peers()[1].payment,false);
  assert.equal(p.peers()[2].computer,false);
  assert.equal(p.peers()[2].video,true);
  p.update(state.revision, 'friend','admin',true);
  assert.equal(p.snapshot().reviewAdmin,false);
  p.update(state.revision, 'friend','admin',false);
  assert.equal(p.peers()[1].voice,true);
  assert.equal(p.peers()[1].video,false);
  assert.equal(p.peers()[1].payment,false);
  assert.equal(migratePolicy(legacy, peers.slice(1)).rules.some(x=>x.adminGrant),false);
});

function sample(s: any): any {
  if (s.ref) return sample(nativeTypes[s.ref as keyof typeof nativeTypes]);
  if ('const' in s) return s.const;
  if (s.variants) return sample(s.variants[0]);
  if (s.type === 'object') return Object.fromEntries((s.required || []).map((k:string)=>[k,sample(s.properties[k])]));
  if (s.type === 'array') return [sample(s.items)];
  if (s.type === 'boolean') return false;
  if (s.type === 'integer' || s.type === 'number') return s.minimum ?? 1;
  if (s.type === 'null') return null;
  return 'test';
}

test('每个契约操作都有归属，全部任务路由可构造，路径账号固定，维护接口不进入任务目录', () => {
  const menu = Object.values(JSON.parse(catalog({})) as Record<string,{operations:string[]}>).flatMap(item=>item.operations);
  assert.equal(Object.keys(nativeRoutes).length,166);
  assert.equal(menu.length,131);
  for (const [op, route] of Object.entries(nativeRoutes)) {
    assert.ok(['builtIn','local','action'].includes(route.mode));
    assert.equal(menu.includes(op),route.mode==='action',op);
    if (route.mode!=='action') {
      assert.throws(()=>catalog({operation:op}));
      continue;
    }
    const schema = routeOf(op);
    const info = JSON.parse(catalog({operation:op}));
    assert.ok(info.operation || info.part);
    const path = Object.fromEntries([...route.path.matchAll(/{(\w+)}/g)].filter(m=>m[1]!=='a').map(m=>[m[1],'record']));
    const input = {path, ...(schema.required && {body:sample(schema.body)}),
      ...(schema.query && {query:sample(schema.query)}), ...(schema.revision && {revision:'"'+'a'.repeat(64)+'"'})};
    const req = operationRequest(op,'acct',input,'original');
    assert.ok(req.path.startsWith('/v1/accounts/acct/') || req.path==='/health',op);
    assert.ok(!req.path.includes('{'),op);
    assert.equal(!!req.key,!!schema.idempotent,op);
  }
});

test('路径、请求体、条件修改及请求去重按协议检查，错误参数不下发', () => {
  const make=(op:string,args:Record<string,unknown>)=>operationRequest(op,'a',args,'ref');
  assert.throws(()=>make('__proto__',{}));
  assert.throws(()=>make('listContacts',{path:{a:'other'}}));
  assert.throws(()=>make('getContact',{path:{id:'../x'}}));
  assert.throws(()=>make('setThreadPin',{path:{id:'x'},body:{pinned:'yes'}}));
  assert.throws(()=>make('postMoment',{body:{content:{kind:'test'}}}));
  assert.throws(()=>make('removeCustomSticker',{path:{id:'x'}}));
  assert.throws(()=>make('listGroups',{query:{evil:1}}));
  assert.throws(()=>make('createSend',{body:{kind:'transfer',amount:1}}));
  assert.equal(make('postMoment',{body:{content:{kind:'text',text:'sample'}}}).key,
    make('postMoment',{body:{content:{text:'sample',kind:'text'}}}).key);
  assert.match(make('getContact',{path:{id:'test?x=1'}}).path,/test%3Fx%3D1/);
});

test('模拟原生服务验证 GET、POST、PATCH、PUT、DELETE、二进制、分页与敏感字段过滤',async t=>{
  const seen:string[]=[];
  const server=createServer(async(req,res)=>{
    for await (const _ of req) { /* drain */ }
    seen.push(req.method+' '+req.url);
    if(req.url?.includes('avatars/')){res.setHeader('Content-Type','image/png');res.end('sample');return;}
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({id:'record',token:'secret',body:req.url?.includes('article')?'a'.repeat(9100):'ok'}));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  const api=new NativeClient((server.address() as AddressInfo).port,'test');
  const social=new SocialTools(api,'test');
  const call=(args:Record<string,unknown>,ref='a')=>social.invoke(ref,args,AbortSignal.timeout(5000),{
    admin:async()=>()=>{},article:async()=>({id:'original',check:()=>{}}),stage:async()=>null});
  const get=await call({operation:'listContacts',query:{search:'x'}});
  assert.doesNotMatch(String(get),/secret/);
  const post={operation:'postMoment',body:{content:{kind:'text',text:'mock'}}};
  await call(post);
  await assert.rejects(call(post),/已经提交/);
  await call({operation:'updateContact',path:{id:'c'},body:{expectedVersion:'v',remark:'test'}});
  await call({operation:'setThreadPin',path:{id:'c'},body:{pinned:true}});
  await call({operation:'deleteFavorite',path:{id:'record'}});
  const pic=await call({operation:'getAvatar',path:{id:'c'}});
  assert.ok(typeof pic==='object' && pic.blobs[0].bytes.toString()==='sample');
  const first=JSON.parse(String(await call({operation:'getMessageArticle'})));
  assert.ok(first.nextCursor);
  await assert.rejects(call({cursor:first.nextCursor},'b'));
  const last=JSON.parse(String(await call({cursor:first.nextCursor})));
  assert.equal(JSON.parse(first.part+last.part).data.body.length,9100);
  await assert.rejects(call({cursor:first.nextCursor}));
  assert.deepEqual(seen.map(it=>it.split(' ')[0]),['GET','POST','PATCH','PUT','DELETE','GET','GET']);
  assert.ok(seen.every(it=>it.includes('/v1/accounts/test/')));
});

test('在真实 World 调度中，只有本轮管理员可调用全局原生操作，管理权撤销、结束、引用、维护路由均阻断',async t=>{
  const f=await fixture(t);
  const {binding}=await f.grant(['alice','other','room@chatroom']);
  const panel=async(method:string,...args:unknown[])=>f.world.webUi().invoke!('calls',method,args) as Promise<Record<string,any>>;
  const set=async(id:string,field:string,on:boolean)=>panel('policy',binding,(await panel('state')).revision,id,field,on);
  await set('alice','admin',true);
  await set('other','computer',true);
  f.incoming('one','room@chatroom',{senderId:'alice',body:'查群聊'});
  f.incoming('two','other');
  f.incoming('quote','alice',{quote:{embeddedText:'查群聊'}});
  await until(()=>f.received.length===3);
  const invoke=(i:number,operation='listGroups')=>f.tool('native',{ref:f.ref(i),operation});
  assert.match(String(await invoke(0)),/读书会/);
  await assert.rejects(invoke(1));
  await assert.rejects(invoke(2));
  for(const name of ['listTokens','issueToken','forgetCredentials','getOperationQr','shutdownDaemon','openRedPacket']) {
    await assert.rejects(invoke(0,name));
  }
  await set('alice','admin',false);
  await set('alice','admin',true);
  await assert.rejects(invoke(0));
  f.incoming('fresh','alice');
  await until(()=>f.received.length===4);
  f.world.onTurnEnded();
  await assert.rejects(invoke(3));
  assert.equal(f.sent.length,0);
});

test('逐项将任务目录送到隔离 HTTP 服务，核对方法、路径、请求体、条件头和上传', async t=>{
  const records: Array<{url:string;method:string;body:Buffer;key?:string;etag?:string}>=[];
  const server=createServer(async(req,res)=>{
    const chunks:Buffer[]=[];
    for await(const part of req) chunks.push(Buffer.from(part));
    records.push({url:req.url!,method:req.method!,body:Buffer.concat(chunks),
      key:req.headers['idempotency-key'] as string,etag:req.headers['if-match']});
    res.setHeader('content-type','application/json');
    res.end(JSON.stringify({id:'mock',byteLength:1,sha256:'2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881'}));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  const api = new NativeClient((server.address() as AddressInfo).port,'mock');
  const social = new SocialTools(api,'test');
  const signal=AbortSignal.timeout(12000);
  const fakeAccess={admin:async()=>()=>{},article:async()=>({id:'unused',check:()=>{}}),
    stage:async()=>api.upload('/accounts/test',Buffer.from('x'),'test.txt',signal,'text/plain')};
  for (const [op,route] of Object.entries(nativeRoutes)) {
    if (route.mode!=='action') continue;
    const spec=routeOf(op);
    const row=op==='refuseTransfer' ? 'different-transfer' : 'row';
    const path=Object.fromEntries([...route.path.matchAll(/{(\w+)}/g)].filter(m=>m[1]!=='a').map(m=>[m[1],row]));
    const input = op==='uploadSource' ? {handle:'test'} : {path,
      ...(spec.required && {body:sample(spec.body)}), ...(spec.query && {query:sample(spec.query)}),
      ...(spec.revision && {revision:'"'+ '0'.repeat(64)+'"'})};
    await social.invoke('test'+op,{operation:op,...input},signal,fakeAccess).catch(e=>{ throw Error(op, {cause:e}); });
    const got=records.at(-1)!;
    assert.equal(got.method,route.method,op);
    assert.equal(got.url.split('?')[0],route.path.replace('{a}','test').replace(/{\w+}/g,row),op);
    if (op==='acceptTransfer') await assert.rejects(social.invoke('test',{operation:'refuseTransfer',path},signal,fakeAccess),/已经提交/);
    assert.equal(!!got.key,!!spec.idempotent,op);
    assert.equal(!!got.etag,!!spec.revision,op);
    if ('body' in input) assert.deepEqual(JSON.parse(got.body.toString()),input.body,op);
  }
  assert.equal(records.length,131);
});

test('管理员权限是覆盖层，撤销后单独设置的电脑和支付权限恢复，群只接受管理员本人原话',()=>{
  const contacts=[{id:'alice',kind:'direct',name:'A'},{id:'other',kind:'direct',name:'B'},
    {id:'room@chatroom',kind:'group',name:'群'}];
  let state=migratePolicy({manager:{id:'alice',since:1}},contacts);
  const policy=new CallPolicy(()=>contacts,()=>state,v=>{state=v;});
  policy.update(state.revision,'alice','admin',true);
  for(const key of ['computer','payment','admin'])policy.update(state.revision,'other',key,true);
  assert.equal(policy.fromChat(contacts[2],'unknown','添加管理员 B',new Date().toISOString()),null);
  const actor = policy.identify(contacts[2],'alice')!;
  assert.ok(policy.manage(actor, contacts[2], 'apply', {chat:'B',admin:false}));
  const b=policy.peers()[1];
  assert.ok(!b.admin && b.payment && b.computer && !b.video && !b.voice);
  assert.equal(policy.fromChat(contacts[2],'other','添加管理员 B',new Date().toISOString()),null);
});
