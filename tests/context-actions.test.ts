import assert from 'node:assert/strict';
import test, {type TestContext} from 'node:test';
import type { EventEnvelope } from 'cortico/core/types.ts';
import { CallPolicy, type PolicyState } from '../src/call-policy.ts';
import { ComputerRequests } from '../src/computer-requests.ts';
import { fixture, until } from './fixture.ts';

const room = 'room@chatroom';
const facts = {payee:'示例书店',amount:'32元'};
const order = {app:'模拟书城',id:'DEMO-01'};
const intent = {action:'payment',mode:'original',...facts};
async function setup(t: TestContext) {
  const f = await fixture(t);
  f.threads.find(p=>p.id==='other')!.displayName='小岚';
  const {binding} = await f.grant(['alice','other',room]);
  const panel = async (method='state', ...args:unknown[]) =>
    f.world.webUi().invoke!('calls',method,args) as Promise<Record<string,any>>;
  const set = async (who:string,field:string,on:boolean) =>
    panel('policy',binding,(await panel()).revision,who,field,on);
  await set('alice','admin',true);
  const send = async (messageId:string,body:string,senderId='alice',threadId=senderId) => {
    const index=f.received.length;
    f.incoming(messageId,threadId,{body,senderId});
    await until(()=> f.received.length > index);
    return f.ref(index);
  };
  const pay = async (ref:string, params={}) =>
    JSON.parse(String(await f.tool('confirm_action',{...intent,ref,...params})));
  return {...f,panel,set,send,pay};
}

test('自然表达和旧指令都由模型判意，应用指令必须来自本轮管理者，结果仅本人可见',async t=>{
  const f=await setup(t);
  const old=await f.send('old','把小岚设为管理员');
  assert.equal((await f.panel()).adminCount,1);
  assert.equal(f.sent.length,0);
  f.world.onTurnEnded();
  const change={mode:'apply',chat:'小岚',admin:true};
  await assert.rejects(f.tool('call_settings',{...change,ref:old}));
  const fake=await f.send('other','帮我也开一下吧','other',room);
  await assert.rejects(f.tool('call_settings',{...change,ref:fake}));
  const ref=await f.send('ok','刚刚说的那位师妹，我也想让她一起管，给她同样的管理员权限吧','alice',room);
  const response=JSON.parse(String(await f.tool('call_settings',{...change,ref})));
  assert.equal(response.私聊通知,'尚未发送');
  assert.equal(f.sent.length,0);
  assert.equal((await f.panel()).adminCount,2);
  await assert.rejects(f.reply(ref,'群引用',true));
  await f.reply(ref,'小岚也能一起管理了。');
  assert.equal(f.sent.length,1);
  assert.equal(f.sent[0].body.threadId,'alice');
  await assert.rejects(f.reply(ref,'多余的群回复'));
  await assert.rejects(f.tool('call_settings',{...change,ref,admin:false}));
  assert.equal((await f.panel()).adminCount,2);
  for(const name of ['wechatagent_call_settings','wechatagent_confirm_action']){
    assert.equal(f.world.tools().find(tool=>tool.name===name)?.barrierAfter,true);
  }
});

test('先给商户再给总额，跨轮回指同一笔，历史可补事实但不能代替指令',async t=>{
  const f=await setup(t);
  const seller=await f.send('seller','是示例书店那一单');
  f.world.onTurnEnded();
  const amount=await f.send('total','算上运费总共32元');
  f.world.onTurnEnded();
  const ref=await f.send('pay','把刚才那笔结了吧');
  const history=JSON.parse(String(await f.tool('history',{ref})));
  assert.deepEqual(history.messages.map((m:any)=>m.前文编号).filter(Boolean),[amount,seller]);
  const opts={contextRefs:[seller,amount]};
  await assert.rejects(f.pay(seller,opts));
  await assert.rejects(f.pay(ref,{...opts,amount:'2元'}));
  await assert.rejects(f.pay(ref,{...opts,payee:'陌生商家'}));
  const result=await f.pay(ref,opts);
  assert.equal(result.总额,'32元');
  assert.match(result.资料来源,/前文/);
  await assert.rejects(f.pay(ref,opts));
  assert.equal(f.sent.length,0);
});

test('同一授权群里不同人的前文、跨聊天、已撤回和撤权前的前文都不能挪用',async t=>{
  const f=await setup(t);
  await f.set(room,'computer',true);
  await f.set(room,'payment',true);
  const statement='示例书店，32元';
  const other=await f.send('b',statement,'other',room);
  const dm=await f.send('c',statement);
  const recalled=await f.send('d',statement,'alice',room);
  f.world.onTurnEnded();
  f.messages.get('d')!.recall={};
  const ref=await f.send('pay','那一单结了吧','alice',room);
  for (const evidence of [other,dm,recalled,ref,'made-up']) {
    await assert.rejects(f.pay(ref,{contextRefs:[evidence]}));
  }
  await f.set(room,'payment',false);
  await f.set(room,'payment',true);
  const next=await f.send('next','请付款','other',room);
  await assert.rejects(f.pay(next,{contextRefs:[other]}));
  assert.equal(f.sent.length,0);
});

test('仅订单页提供金额和收款方，限唯一订单且只核验一次，不要求用户复述字段',async t=>{
  const f=await setup(t);
  const ref=await f.send('pay','刚才看的那一单帮我付掉');
  await assert.rejects(f.pay(ref,{order:{app:order.app}}));
  await assert.rejects(f.pay(ref,{order:{...order,token:'not allowed'}}));
  await assert.rejects(f.pay(ref,{order,contextRefs:['another']}));
  const results=await Promise.allSettled([f.pay(ref,{order}),f.pay(ref,{order})]);
  const successes=results.filter(x=>x.status==='fulfilled');
  assert.equal(successes.length,1);
  assert.equal(successes[0].value.订单标识,order.id);
  assert.equal(successes[0].value.资料来源,'模型核对原应用订单页');
  f.world.onTurnEnded();
  const next=await f.send('again','刚才那笔再试一下');
  await assert.rejects(f.pay(next,{order}),/订单近期已核验/);
  const unauthorized=await f.send('bad','也帮我付掉','other');
  await assert.rejects(f.pay(unauthorized,{order}));
  assert.equal(f.sent.length,0);
});

function reviewFixture() {
  const peer={id:'a',name:' A',kind:'direct'};
  let state:PolicyState={version:2,rules:[],revision:'a',pending:[]};
  const policy=new CallPolicy(()=>[peer],()=>state,next=>{state=next;});
  const notices:EventEnvelope[]=[];
  const computer=new ComputerRequests(policy,{latestCursor:()=>notices.length,range:()=>notices});
  const set=(enabled:boolean)=>policy.update(state.revision,peer.id,'admin',enabled);
  set(true);
  const ref='original';
  let valid=true;
  computer.offer(ref,peer,'a',Date.now(),()=>valid,async()=>valid,'帮我结账');
  computer.settle([{cursor:1,origin:'external',type:'wechatagent.message',source:'wechatagent',meta:{computerRef:ref}} as any],'delivered');
  const tool=async(args:Record<string,unknown>)=>{
    const v=await computer.propose({ref,action:'payment',...args},AbortSignal.timeout(3000),async()=>{throw Error('no screen sharing');});
    return JSON.parse(v.verified!);
  };
  const push=(result:object,source='fatfish',reason='completed')=>notices.push({
    type:'fatfish.notice',source,meta:{kind:'turn-end',reason},text:'[DSH] 回复：'+JSON.stringify(result)+' 共 1 次调用',
    cursor:notices.length+1,ts:new Date().toISOString(),origin:'external'});
  return {computer,tool,push,set,recall:()=>{valid=false;}};
}

test('异步只读核单不授权付款，跨轮须命中服务来源、完成标记、唯一未支付订单和全部字段',async()=>{
  const f=reviewFixture();
  const init=await f.tool({mode:'review'});
  assert.ok(!init.action && !init.电脑操作核验);
  const review=init.核单标记;
  const answer={marker:review,unique:true,unpaid:true,...order,...facts};
  const submit=()=>f.tool({...intent,review,order});
  f.computer.endTurn();
  await assert.rejects(f.tool({...intent,order}));
  await assert.rejects(submit());
  f.push(answer,'wechatagent');
  f.push(answer,'fatfish','error');
  for(const change of [{marker:'other'},{id:'DEMO-010'},{amount:'132元'},{unique:false},{unpaid:false},{payee:'其他'}]){
    f.push({...answer,...change});
    await assert.rejects(submit());
  }
  f.push(answer);
  assert.equal((await submit()).资料来源,'DSH 核单回执');
  await assert.rejects(submit());
});

test('核单等待期间撤权、重新授权、撤回或断线后不得继续',async()=>{
  for(const stop of ['revoke','recall','disconnect']){
    const f=reviewFixture();
    const review=(await f.tool({mode:'review'})).核单标记;
    f.computer.endTurn();
    if(stop==='revoke'){f.set(false);f.set(true);}
    else if(stop==='disconnect') f.computer.invalidate();
    else f.recall();
    f.push({marker:review,unique:true,unpaid:true,...order,...facts});
    await assert.rejects(f.tool({...intent,review,order}));
  }
});

test('自然提问只查不改，先得到机器事实，再由模型回答一次，群里不泄露管理员名单',async t=>{
  const f=await setup(t);
  for(const who of ['alice',room]){
    const ref=await f.send('list-'+who,'除了我，还有谁能给其他人开权限？','alice',who);
    const facts=JSON.parse(String(await f.tool('call_settings',{ref,mode:'list',filter:'admin'})));
    assert.match(facts.处理结果,/青禾/);
    assert.equal(facts.私聊通知,'尚未发送');
    const before=f.sent.length;
    const answer='查过了，目前只有你。';
    await f.reply(ref,answer);
    await f.reply(ref,answer);
    assert.equal(f.sent.length,before+1);
    assert.equal(f.sent.at(-1)?.body.threadId,'alice');
    assert.equal(f.sent.at(-1)?.body.text,answer);
  }
  assert.equal((await f.panel()).adminCount,1);
});

test('管理回复私聊目标已移出时不能退回群里',async t=>{
  const f=await setup(t);
  const ref=await f.send('x','查一下现在谁是管理员','alice',room);
  await f.tool('call_settings',{ref,mode:'list',filter:'admin'});
  await f.grant(['other',room]);
  await assert.rejects(f.reply(ref,'此条不能公开'));
  assert.equal(f.sent.length,0);
});
