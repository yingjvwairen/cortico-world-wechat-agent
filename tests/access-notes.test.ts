import assert from 'node:assert/strict';
import test, {type TestContext} from 'node:test';
import { readFileSync, writeFileSync, appendFileSync, linkSync, renameSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fixture, until } from './fixture.ts';

const group='room@chatroom';
const text='仅允许阅读示例论文并解释正文，不允许修改或发送文件。';

async function setup(t:TestContext) {
  const f=await fixture(t);
  f.threads.find(p=>p.id==='other')!.displayName='小岚';
  const {binding}=await f.grant(['alice','other',group]);
  const panel=async (method='state',...args:unknown[])=>f.world.webUi().invoke!('calls',method,args) as Promise<Record<string,any>>;
  const set=async(id:string,field:string,on:boolean)=>panel('policy',binding,(await panel()).revision,id,field,on);
  await set('alice','admin',true);
  const note=(id:string)=>{
    const dir=join(f.dir,'workspace','partner',id===group?'groups':'people');
    const name=f.threads.find(p=>p.id===id)!.displayName;
    const file=readdirSync(dir).find(f=>f.startsWith(name+'--'))!;
    return join(dir,file);
  };
  const peer=async(id:string)=>(await panel()).peers.find((p:any)=>p.id===id);
  const send=async(body:string,senderId='alice',thread=senderId)=>{
    const count=f.received.length;
    f.incoming('memory-'+count,thread,{body,senderId});
    await until(()=>f.received.length===count+1);
    return {ref:f.ref(count),fields:JSON.parse(f.received[count].text)};
  };
  const manage=async(chat:string,edit:object)=>{
    const {ref}=await send('请按照刚才的约定调整。');
    const result=await f.tool('call_settings',{ref,mode:'apply',chat,...edit});
    return JSON.parse(String(result)).处理结果;
  };
  const verify=async(ref:string,grant?:string)=>JSON.parse(String(await f.tool('call_settings',{ref,mode:'scope',grant})));
  return {...f,binding,panel,set,note,peer,send,manage,verify};
}

test('使用人物和群聊笔记，限定访问无需电脑权限，授权不扩展到同群或付款',async t=>{
  const f=await setup(t);
  await f.manage('小岚',{scope:text});
  assert.ok(readFileSync(f.note('other'),'utf8').includes(text));
  const original=await f.send('帮我看一下论文', 'other');
  assert.equal(original.fields.有限定授权,true);
  assert.equal(original.fields.可核验电脑操作,undefined);
  assert.ok(original.fields.人物记忆.startsWith('partner/people/'));
  const result=await f.verify(original.ref);
  assert.equal(result.有效约定[0].范围,text);
  assert.equal(result.电脑操作核验,undefined);
  await assert.rejects(f.tool('call_settings',{ref:original.ref}));
  await assert.rejects(f.tool('call_settings',{ref:original.ref,mode:'apply',chat:'我',admin:true}));
  await assert.rejects(f.tool('native',{ref:original.ref,operation:'listGroups'}));
  for(const action of ['payment','send','delete','desktop','camera']){
    await assert.rejects(f.tool('confirm_action',{ref:original.ref,action,mode:'original'}));
  }
  const publicRequest=await f.send('也讲给大家听','other',group);
  assert.equal(publicRequest.fields.人物记忆,original.fields.人物记忆);
  assert.ok(publicRequest.fields.群聊记忆.startsWith('partner/groups/'));
  await assert.rejects(f.verify(publicRequest.ref));
  await f.manage('读书会',{scope:'在本群讨论本周书单'});
  const newcomer=await f.send('书单','unknown',group);
  assert.equal((await f.verify(newcomer.ref)).有效约定[0].范围,'在本群讨论本周书单');
  await assert.rejects(f.verify(newcomer.ref,result.有效约定[0].编号));
  const before=await f.send('撤销后重试','other');
  await f.manage('小岚',{removeScope:result.有效约定[0].编号});
  await assert.rejects(f.verify(before.ref));
  await f.manage('小岚',{scope:text});
  await assert.rejects(f.verify(before.ref));
  const fresh=await f.send('新请求','other');
  f.messages.get('memory-'+(f.received.length-1))!.recall={};
  await assert.rejects(f.verify(fresh.ref));
});

test('管理指令可以限时，重启后读取原笔记，过期不能再核验',async t=>{
  const f=await setup(t);
  await assert.rejects(f.manage('小岚',{scope:text,until:'2025-01-01T00:00:00Z'}));
  await f.manage('小岚',{scope:text,until:new Date(Date.now()+1800).toISOString()});
  const path=f.note('other');
  const prose='\n## 相处\n\n今天聊了读书。\n';
  appendFileSync(path,prose);
  await f.set('other','video',true);
  assert.ok(readFileSync(path,'utf8').endsWith(prose));
  await f.world.stop();
  await f.world.start(f.host);
  await f.phase('online');
  assert.equal((await f.peer('other')).video,true);
  const req=await f.send('读一下','other');
  const id=(await f.verify(req.ref)).有效约定[0].编号;
  const cp=readFileSync(join(f.dir,'wechatagent',f.binding+'.json'),'utf8');
  assert.ok(!cp.includes(text));
  assert.equal(JSON.parse(cp).callPolicy.version,3);
  await new Promise(resolve=>setTimeout(resolve,1820));
  await assert.rejects(f.verify(req.ref,id));
  assert.equal((await f.send('到期以后','other')).fields.有限定授权,undefined);
});

test('手动改正文不影响授权，伪造或复制授权没有效力，手动新增由本机核对',async t=>{
  const f=await setup(t);
  const path=f.note('other');
  const root=readFileSync(f.note('alice'),'utf8');
  const before=readFileSync(path,'utf8');
  writeFileSync(path,root);
  assert.equal((await f.peer('other')).admin,false);
  const copied=(await f.panel()).drafts[0];
  assert.ok(copied.text.includes('管理员'));
  const manual=before.replace('<!-- /coo:access -->','- 语音通话\n- 本人可查看这周的行程\n<!-- /coo:access -->')+'\n这是普通笔记。';
  writeFileSync(path,manual);
  await assert.rejects(f.panel('adopt',f.binding,(await f.panel()).revision,'other',copied.digest));
  assert.ok(!(await f.peer('other')).voice);
  const current=await f.panel();
  await f.panel('adopt',f.binding,current.revision,'other',current.drafts[0].digest);
  assert.ok((await f.peer('other')).voice);
  const req=await f.send('能看看行程吗','other');
  assert.match((await f.verify(req.ref)).有效约定[0].范围,/行程/);
  const approved=readFileSync(path,'utf8');
  writeFileSync(path,before);
  await assert.rejects(f.verify(req.ref));
  writeFileSync(path,approved);
  assert.equal((await f.peer('other')).voice,false);
  const pending=await f.panel();
  assert.equal(pending.drafts.length,1);
  assert.ok(!readFileSync(f.note(group),'utf8').includes('行程'));
});

test('取消接入只清空授权保留经历，拒绝硬链接替换笔记，不向其他文件写入',async t=>{
  const f=await setup(t);
  const path=f.note('other');
  appendFileSync(path,'\n## 经历\n一次早茶\n');
  await f.manage('小岚',{scope:text});
  await f.grant(['alice',group]);
  const retained=readFileSync(path,'utf8');
  assert.match(retained,/早茶/);
  assert.ok(!retained.includes(text));
  await f.grant(['alice','other',group]);
  assert.equal((await f.send('上次的约定','other')).fields.有限定授权,undefined);
  const dest=resolve(f.dir,'unrelated.md');
  writeFileSync(dest,'personal');
  renameSync(path,path+'.old');
  linkSync(dest,path);
  await assert.rejects(f.set('other','computer',true));
  assert.equal(readFileSync(dest,'utf8'),'personal');
  assert.equal((await f.peer('other')).computer,false);
});
