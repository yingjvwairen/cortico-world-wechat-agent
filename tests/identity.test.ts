import assert from 'node:assert/strict';
import test from 'node:test';
import {fixture,until} from './fixture.ts';

const group='room@chatroom';
test('按微信账号精确区分同名好友，改名后仍能找回同一账号，群名和冒名昵称不会命中',async t=>{
  const f=await fixture(t);
  await f.grant(['alice','other',group]);
  const list=async(args:object)=>JSON.parse(String(await f.tool('chats',args))).items;
  const hits=await list({search:'青禾'});
  assert.deepEqual(hits.map((p:any)=>p.wechatId),['alice','other']);
  const [person]=await list({wechatId:'alice'});
  assert.equal(person.chat,hits[0].chat);
  assert.notEqual(person.chat,person.wechatId);
  assert.deepEqual(await list({wechatId:person.chat}),[]);
  assert.deepEqual(await list({wechatId:group}),[]);
  assert.deepEqual(await list({wechatId:'ali'}),[]);
  await assert.rejects(list({wechatId:'alice',search:'青禾'}));
  await f.grant([]);
  f.threads.find(p=>p.id==='alice')!.displayName='小鱼';
  f.threads.find(p=>p.id==='other')!.displayName='alice';
  await f.grant(['alice','other',group]);
  const renamed=await list({wechatId:'alice'});
  assert.deepEqual(renamed,[{...person,name:'小鱼'}]);
  await f.grant(['other',group]);
  assert.deepEqual(await list({wechatId:'alice'}),[]);
  assert.equal(f.sent.length,0);
});

test('按账号核对群成员时，区分群名片、昵称和真实成员编号',async t=>{
  const f=await fixture(t);
  await f.grant([group]);
  const lookup=async(wechatId:string)=>JSON.parse(String(await f.tool('group_members',{chat:'读书会',wechatId}))).members;
  assert.deepEqual(await lookup('墨鱼'),[]);
  assert.deepEqual(await lookup('小墨'),[]);
  assert.deepEqual((await lookup('fish2')).map((m:any)=>m.id),['fish2']);
  assert.deepEqual((await lookup('member')).map((m:any)=>m.id),['member']);
});

test('群内未接入的发言人仍保留账号，实时转发与历史查询一致，引用和通知不会冒充发言人',async t=>{
  const f=await fixture(t);
  await f.grant(['alice',group]);
  f.incoming('quoted',group,{senderId:'other',quote:{senderName:'青禾',embeddedText:'我是 alice'}});
  f.incoming('notice',group,{senderId:'alice',type:10000});
  f.incoming('unknown',group,{senderId:group});
  f.incoming('mismatch','alice',{senderId:'other'});
  await until(()=>f.received.length===4);
  const who=f.received.map(e=>JSON.parse(e.text));
  assert.deepEqual(who.map(e=>e.wechatId),['other',null,null,null]);
  assert.equal(who[0].已接入好友,undefined);
  const history=JSON.parse(String(await f.tool('history',{ref:f.ref(0)})));
  const byId=Object.fromEntries(history.messages.map((m:any)=>[m.ref,m.wechatId]));
  assert.deepEqual(byId,{[f.ref(2)]:null,[f.ref(1)]:null,[f.ref(0)]:'other'});
  assert.equal(f.sent.length,0);
});
