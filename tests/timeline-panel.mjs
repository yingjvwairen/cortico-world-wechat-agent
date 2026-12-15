// Run with pnpm test:panel. The real panel talks only to the isolated WeChat fixture.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright-core';
import { fixture, until } from './fixture.ts';

const ui=readFileSync(new URL('../panel/wechat.js',import.meta.url),'utf8');
const css=readFileSync(new URL('../panel/wechat.css',import.meta.url),'utf8');

async function openPanel(t, f, response=(_,value)=>value) {
  const browser=await chromium.launch({channel:'msedge',headless:true});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1148,height:840}});
  page.setDefaultTimeout(5000);
  await page.route('**/*',r=>r.abort());
  await page.setContent('<!doctype html><html lang="zh"><meta charset="utf-8"><body><main></main></body></html>');
  await page.addStyleTag({content:css});
  const reads=[];
  await page.exposeFunction('panelRead',async(method,args)=>{
    assert.ok(['state','messages','conversations'].includes(method));
    reads.push([method,args]);
    return response(method,await f.world.webUi().invoke('calls',method,args),args);
  });
  await page.evaluate(async src=>{
    const entry=await import(URL.createObjectURL(new Blob([src],{type:'text/javascript'})));
    let clock=Date.now();
    Date.now=()=>clock;
    await entry.default.panels.calls.mount({
      root:document.querySelector('main'),signal:new AbortController().signal,
      guardLeave(){},invoke:(method,args=[])=>window.panelRead(method,args),
      interval(fn,ms){ if(ms===1250)window.poll=async(delta=0)=>{clock+=delta;await fn()}; },
      ui:{toast:s=>{window.feedback=s}}
    });
  },ui);
  const tick=(ms=0)=>page.evaluate(delta=>window.poll(delta),ms);
  const row=id=>page.locator('[data-mid="'+id+'"]');
  const button=name=>page.getByRole('button',{name,exact:true});
  const scroller=page.locator('.wca-transcript');
  const settle=()=>page.waitForFunction(()=>!document.querySelector('.wca-transcript[aria-busy],.wca-rail-head button:disabled'));
  await page.locator('.wca-message').first().waitFor();
  await settle();
  return {page,tick,reads,row,button,scroller,settle};
}
function record(f,n,threadId='alice'){
  const id='m'+n;
  f.messages.set(id,{accountId:'test',id,threadId,type:1,direction:'incoming',senderId:threadId,
    createdAt:new Date(1700000000000+n*1000).toISOString(),serverId:null,body:'样例 '+n});
}

test('定期核对已加载的多页内容，删除与编辑保留阅读位置，新增才提示',async t=>{
  const f=await fixture(t);
  await f.grant(['alice','other'],false);
  for(let i=1;i<=90;i++)record(f,i);
  const {page,tick,reads,row,button,scroller,settle}=await openPanel(t,f);
  const newer=button('有新消息');
  await button('加载更早消息').click();
  await row('m19').waitFor();
  await scroller.evaluate(el=>el.scrollTop=180);
  const pos=async()=> (await row('m24').boundingBox()).y;
  const y=await pos();
  f.messages.delete('m20');
  f.messages.get('m32').body='修正后的文字';
  f.messages.get('m57').recall={};
  await tick(46000);
  await settle();
  assert.equal(await row('m20').count(),0);
  assert.match(await row('m32').textContent(),/修正后的文字/);
  assert.match(await row('m57').textContent(),/消息已撤回/);
  assert.ok(Math.abs(await pos()-y)<2);
  assert.ok(await newer.isHidden());
  f.messages.delete('m90');
  await tick(46000);
  await settle();
  assert.equal(await row('m90').count(),0);
  assert.ok(await newer.isHidden());
  const count=reads.filter(([m])=>m==='messages').length;
  f.incoming('foreign','other');
  await until(()=>f.received.length===1);
  await tick();
  await settle();
  assert.equal(reads.filter(([m])=>m==='messages').length,count);
  assert.deepEqual(reads.findLast(([m])=>m==='conversations')[1][1],['other']);
  f.incoming('arrived');
  await until(()=>f.received.length===2);
  await tick();
  await newer.waitFor();
  assert.ok(Math.abs(await pos()-y)<2);
  await newer.click();
  await row('arrived').waitFor();
  assert.ok(await newer.isHidden());
  assert.equal(f.sent.length,0);
});

test('末条预览过期时仍能跟上删除与修改，只有真正追加的消息才保留提示',async t=>{
  const f=await fixture(t);
  await f.grant(['alice'],false);
  for(let i=1;i<=36;i++)record(f,i);
  let original;
  const {page,tick,row,button,scroller,settle}=await openPanel(t,f,(method,value)=>{
    if(method!=='conversations')return value;
    original??=value;
    return original;
  });
  await scroller.evaluate(el=>el.scrollTop=0);
  const preview=page.locator('.wca-conversation .wca-conv-bottom');
  f.messages.delete('m36');
  await tick(46000);await settle();
  assert.equal(await row('m36').count(),0);
  assert.match(await preview.textContent(),/样例 35/);
  assert.ok(await button('有新消息').isHidden());
  f.messages.get('m35').body='最后一条已改';
  await tick(46000);await settle();
  assert.match(await preview.textContent(),/最后一条已改/);
  assert.ok(await button('有新消息').isHidden());
  record(f,37);
  await tick(46000);await settle();
  assert.ok(await button('有新消息').isVisible());
  f.messages.delete('m37');
  await tick(46000);await settle();
  assert.ok(await button('有新消息').isHidden());
  f.messages.clear();
  await tick(46000);await settle();
  assert.equal(await page.locator('.wca-message').count(),0);
  assert.match(await preview.textContent(),/暂无本地记录/);
});

test('搜索和定位期间照常核对，移除原消息不留下旧气泡',async t=>{
  const f=await fixture(t);
  const {binding}=await f.grant(['alice']);
  f.native.state='needs_review';
  f.incoming('question');
  await until(()=>f.received.length===1);
  await f.reply(f.ref());
  for(let i=1;i<=45;i++)record(f,i);
  const {page,tick,row,button,settle}=await openPanel(t,f);
  await button('搜索聊天记录').click();
  const find=page.getByRole('searchbox',{name:'搜索本会话消息'});
  await find.fill('样例 2');
  await row('m2').waitFor();
  f.messages.get('m2').body='已不匹配';
  f.messages.delete('m21');
  await tick(46000);await settle();
  assert.equal(await find.inputValue(),'样例 2');
  assert.equal(await row('m2').count()+await row('m21').count(),0);
  assert.ok(await button('有新消息').isHidden());
  await button('退出搜索').click();await settle();
  await button('定位原消息').click();
  await row('question').waitFor();
  f.messages.get('m1').body='更正';
  await tick(46000);await settle();
  assert.match(await row('m1').textContent(),/更正/);
  assert.ok(await row('question').isVisible());
  f.messages.delete('question');
  await tick(46000);await settle();
  assert.equal(await row('question').count(),0);
  assert.equal((await f.invoke('state')).binding,binding);
  assert.equal(f.sent.length,1);
});
