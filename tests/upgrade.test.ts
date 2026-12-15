import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fixture } from './fixture.ts';

test('独立会话目录不导入或改写旧账号的自动回复、授权和回执',async t=>{
  const f=await fixture(t);
  const {binding}=await f.invoke('state');
  await f.world.stop();
  const dir=join(f.dir,'wechatagent');
  mkdirSync(dir,{recursive:true});
  const old=join(dir,binding+'.json');
  const data=JSON.stringify({binding,send:true,grants:[{id:'other'}],sources:[{attempt:{state:'unknown'}}]});
  writeFileSync(old,data);
  await f.world.start(f.host);
  await f.phase('online');
  const state=await f.invoke('state');
  assert.ok(!state.send && !state.pending && !state.grants.length);
  await f.grant(['alice']);
  await f.world.stop();
  assert.equal(readFileSync(old,'utf8'),data);
  await f.world.start(f.host);
  await f.phase('online');
  assert.equal((await f.invoke('state')).send,true);
  assert.equal((await f.invoke('state')).grants[0].id,'alice');
  assert.equal(f.sent.length,0);
});
