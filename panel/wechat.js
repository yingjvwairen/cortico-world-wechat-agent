// This module is served as-is by the Cortico extension host.
const phases = {
  off: ['扩展未启用', '在 World 列表里启用微信助手。'],
  setup: ['准备微信服务', '首次使用将下载约 92 MB 的 Windows 组件，并校验文件。', '准备并启动', 'connect'],
  starting: ['正在连接', '正在准备本机微信服务…'],
  signin: ['登录微信', '扫码后可选择接入的好友和群聊。', '获取登录码', 'login'],
  waiting: ['微信扫码登录', '在手机微信里打开扫一扫。'],
  confirm: ['等待确认', '请在手机微信上确认登录。'],
  syncing: ['正在同步', '等待微信完成连接。'],
  online: ['微信在线', ''],
  signout: ['正在退出账号…', '正在核对微信的退出结果。'],
  error: ['连接中断', '请检查微信服务。', '重新连接', 'connect'],
};

function element(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(title, primary = false) {
  const node = element('button', primary ? 'wca-btn wca-primary' : 'wca-btn', title);
  node.type = 'button';
  return node;
}

// Local read-only conversation view. Browser events never enter the model's event stream.
const glyphs = {
  logout: 'M10 4H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h5 M10 12h11 M16 7l5 5-5 5',
  search: 'M20.6 20.6 16 16 M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0',
  refresh: 'M20 4v6h-6 M4 20v-6h6 M5 9a8 8 0 0 1 14-2l1 3 M19 15a8 8 0 0 1-14 2l-1-3',
  phone: 'M5.5 3h3L10 8 8 10c1.4 3 3 4.6 6 6l2-2 5 1.5v3C21 20 20 21 18.5 21 10 20 4 14 3 5.5 3 4 4 3 5.5 3Z',
  video: 'M5 6h9a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2ZM16 10l5-3v10l-5-3',
  group: 'M14 8a3.6 3.6 0 1 1-7.2 0A3.6 3.6 0 1 1 14 8M3 20c0-4 3-6 7.4-6s7.2 2 7.2 6M17 5a3.6 3.6 0 0 1 0 6.4M19 14c1.8 1 2.5 3 2.5 5',
  chat: 'M21 12a9 9 0 0 1-9 9c-1.6 0-3.2-.4-4.5-1.1L3 21l1.2-4.5A9 9 0 1 1 21 12ZM8 11h8M8 15h5',
  back: 'M15 5 8 12l7 7',
  down: 'M12 4v15m-6-6 6 6 6-6',
  warning: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M12 8v5m0 3v.2',
  close: 'M6 6l12 12M6 18 18 6',
  media: 'M5 3h9l5 5v13H5ZM13 3v6h6M9 13h6m-6 4h4',
};
function glyph(key) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg','svg');
  for (const [name,value] of Object.entries({viewBox:'0 0 24 24',width:18,height:18,fill:'none',stroke:'currentColor',
    'stroke-width':1.8,'stroke-linecap':'round','stroke-linejoin':'round','aria-hidden':true})) svg.setAttribute(name, String(value));
  const path = document.createElementNS(svg.namespaceURI,'path');
  path.setAttribute('d',glyphs[key]);
  svg.append(path);
  return svg;
}

function smallButton(key, label, fn, showLabel=false) {
  const b=button('');
  b.classList.add('wca-icon-btn');
  b.title=label;
  b.setAttribute('aria-label',label);
  b.append(glyph(key));
  if(showLabel)b.append(element('span','',label));
  b.onclick=fn;
  return b;
}
function timeText(value, mode='clock') {
  if(!value) return '';
  const d=new Date(value);
  if(!Number.isFinite(d.getTime()))return '';
  const pad=n=>String(n).padStart(2,'0');
  const clock=pad(d.getHours())+':'+pad(d.getMinutes());
  if(mode==='clock')return clock;
  const now=new Date();
  const yesterday=new Date(now);
  yesterday.setDate(now.getDate()-1);
  const date=(now.getFullYear()===d.getFullYear()?'':d.getFullYear()+'年')+(d.getMonth()+1)+'月'+d.getDate()+'日';
  const day=now.toDateString()===d.toDateString()?'今天':yesterday.toDateString()===d.toDateString()?'昨天':date;
  return mode==='day'?day:mode==='compact'?(day==='今天'?clock:day):date+' '+clock;
}

function badge(name, group=false) {
  let seed=0;
  for(const c of name)seed=(seed*31+c.codePointAt(0))>>>0;
  const node=element('span','wca-avatar wca-tone-'+(group?5:seed%5));
  node.setAttribute('aria-hidden','true');
  node.append(group?glyph('group'):Array.from(name.trim())[0] || '聊');
  return node;
}

function messageNodes(rows, focus, query='', expanded=new Set()) {
  const nodes=[];
  let day='',last;
  for(const item of rows) {
    const current=timeText(item.time,'day');
    if(current && current!==day) {
      day=current;
      nodes.push(element('div','wca-day',day));
      last=null;
    }
    const row=element('div','wca-message'+(item.own?' is-own':'')+(item.system?' is-system':'')+(item.id===focus?' is-target':''));
    row.dataset.mid=item.id;
    const stamp=element('time','',timeText(item.time));
    if(item.time)stamp.title=timeText(item.time,'full');
    if(item.system) {
      row.append(element('span','',item.text),stamp);
    } else {
      const joined=!!last && !last.system && last.own===item.own && last.sender===item.sender &&
        item.time-last.time<120000 && item.id!==focus;
      if(joined)row.classList.add('is-joined');
      const column=element('div','wca-message-body');
      if(!joined) {
        const by=element('div','wca-by');
        by.append(element('span','',item.sender),stamp);
        if(item.id===focus)by.append(element('strong','wca-review-label','待核对回复的原消息'));
        column.append(by);
      }
      const bubble=element('div','wca-bubble');
      if(item.quote)bubble.append(element('div','wca-quote',(item.quotedName?item.quotedName+' · ':'')+item.quote));
      if(item.kind) {
        const type=element('span','wca-content-type');
        type.append(glyph('media'),document.createTextNode(item.kind));
        bubble.append(type);
      }
      if(item.text){
        const body=element('span','wca-msg-text');
        const pos=query ? item.text.toLowerCase().indexOf(query.toLowerCase()) : -1;
        if(pos>=0)body.append(item.text.slice(0,pos),element('mark','',item.text.slice(pos,pos+query.length)),item.text.slice(pos+query.length));
        else body.textContent=item.text;
        if(item.text.length>700) {
          const folded=!expanded.has(item.id);
          body.classList.toggle('is-folded',folded);
          const expand=element('button','wca-text-btn',folded?'展开全文':'收起');
          expand.type='button';
          expand.onclick=()=>{expand.textContent=body.classList.toggle('is-folded')?'展开全文':'收起';};
          bubble.append(body,expand);
        } else bubble.append(body);
      }
      if(item.description)bubble.append(element('span','wca-caption',item.description));
      if(item.truncated)bubble.append(element('span','wca-caption','消息过长，以下内容请在微信查看'));
      row.title=stamp.title;
      column.append(bubble);
      if(!item.own)row.append(badge(item.sender));
      row.append(column);
    }
    nodes.push(row);
    last=item;
  }
  return nodes;
}

function receiptReport(report) {
  if (!report.total) return '目前没有需要核对的回复。';
  const result=[];
  if(report.accepted)result.push(report.accepted+' 条已获微信确认');
  if(report.ended)result.push(report.ended+' 条发送未完成');
  if(report.review)result.push(report.review+' 条结果未知');
  const waiting=report.total-report.ended-report.accepted-report.review;
  if(waiting)result.push(waiting+' 条仍在处理');
  if(report.problems)result.push(report.problems+' 条未查到有效回执');
  return result.join('，')+'。没有重发消息。';
}

function receiptsView(ctx,host,recheck,receipt,meta,run) {
  const result=element('div','wca-check-result');
  result.setAttribute('role','status');
  result.setAttribute('aria-live','polite');
  const rows=element('div','wca-receipt-rows');
  host.append(result,rows);
  let binding,lastKey;
  function checking() {
    recheck.textContent='核对中…';
    result.textContent='正在向微信组件查询发送状态…';
    result.classList.remove('wca-warning');
  }
  function draw(s) {
    if(s.binding!==binding){binding=s.binding;lastKey='';result.textContent='';}
    const items=s.outstanding || [];
    const unknown=items.filter(i=>i.review).length;
    receipt.textContent=s.pending ? (unknown ? unknown+' 条消息需人工核对'+(s.pending>unknown?' · '+(s.pending-unknown)+' 条处理中':'') :
      s.pending+' 条消息等待微信确认') : s.lastReceipt;
    recheck.hidden=!s.pending;
    meta.hidden=!s.pending && !s.lastReceipt;
    recheck.textContent='核对回执';
    recheck.onclick=()=>run('receipts',[s.binding]);
    if(s.receiptReport) {
      const r=s.receiptReport;
      result.textContent=new Date(r.time).toTimeString().slice(0,8)+' · '+receiptReport(r);
      result.classList.toggle('wca-warning',!!(r.problems || r.review));
    }
    const key=JSON.stringify(items);
    if(key===lastKey)return;
    if(!s.receiptReport)result.textContent='';
    lastKey=key;
    rows.replaceChildren();
    for(const item of items) {
      const line=element('div','wca-receipt-row');
      const main=element('div','wca-status');
      main.append(element('strong','',item.name+' · '+timeText(item.time,'full')),element('div','wca-detail',item.reason));
      line.append(glyph('warning'), main);
      const actions=element('div','wca-receipt-actions');
      const preview=element('section','wca-context');
      preview.hidden=true;
      if(item.canLocate) {
        const show=button('查看上下文');
        show.setAttribute('aria-expanded','false');
        show.onclick=async()=>{
          preview.hidden=!preview.hidden;
          show.setAttribute('aria-expanded', String(!preview.hidden));
          show.textContent=preview.hidden?'查看上下文':'收起上下文';
          if(preview.hidden){preview.replaceChildren();return;}
          const loading=element('p','wca-detail','正在定位原消息…');
          preview.replaceChildren(loading);
          try {
            const page=await ctx.invoke('receiptContext',[s.binding,item.thread,item.ref]);
            if(ctx.signal.aborted || loading.parentNode!==preview || !rows.contains(preview))return;
            preview.replaceChildren(...messageNodes(page.items,page.anchor));
            const target=preview.querySelector('.is-target');
            if(target)preview.scrollTop+=target.getBoundingClientRect().top-preview.getBoundingClientRect().top-60;
          }catch(e){loading.textContent=e.message || '未能读取上下文，请在微信里按时间核对。';}
        };
        actions.append(show);
      }
      if(item.review) {
        const done=button('停止提醒');
        done.title='仅在本机停止提示，不会重发或更改微信发送结果';
        done.onclick=async()=>{
          const agreed=await ctx.ui.confirm({title:'停止这条消息的提醒？',
            body:item.name+' · '+timeText(item.time,'full')+'。只在本机关闭提醒，实际结果仍未知，不会重新发送。'});
          if(agreed && binding===s.binding && !ctx.signal.aborted)run('acknowledge',[s.binding,item.ref]);
        };
        actions.append(done);
      }
      line.append(actions);
      rows.append(line,preview);
    }
    if(items.some(item=>item.canLocate))rows.append(element('p','wca-detail','在「聊天与通话」中选中对应会话，可定位原消息。'));
  }
  return {draw,checking,failed(e){result.textContent=e.message || '核对未完成，请重试。';result.classList.add('wca-warning');recheck.textContent='核对回执';}};
}


function conversationPanel(ctx, shell, run) {
  const layout=element('div','wca-inbox');
  const side=element('aside','wca-rail');
  const railHead=element('div','wca-rail-head');
  const count=element('span','wca-count');
  const refresh=smallButton('refresh','刷新会话',()=>void loadList(true));
  railHead.append(element('h3','wca-title','会话'),count,refresh);
  function searchBox(placeholder) {
    const box=element('label','wca-filter');
    const input=element('input','');
    input.type='search';
    input.placeholder=placeholder;
    input.autocomplete='off';
    input.setAttribute('aria-label',placeholder);
    box.append(glyph('search'),input);
    return {box,input};
  }
  const filter=searchBox('搜索会话');
  const list=element('div','wca-conversation-list');
  list.setAttribute('aria-label','已接入的聊天');
  const listError=element('p','wca-list-error wca-warning');
  const footer=element('div','wca-rail-footer');
  side.append(railHead,filter.box,listError,list,footer);

  const main=element('section','wca-thread');
  const head=element('div','wca-thread-head');
  const back=smallButton('back','返回会话列表',()=>{closePicker();layout.classList.remove('show-thread');list.querySelector('[aria-current="true"]')?.focus();});
  back.classList.add('wca-back');
  const identity=element('div','wca-contact');
  const actions=element('div','wca-toolbar');
  head.append(back,identity,actions);
  const find=searchBox('搜索本会话消息');
  const searchRow=element('div','wca-query');
  const exit=smallButton('close','退出搜索',()=>stopSearch());
  searchRow.append(find.box,exit);
  searchRow.hidden=true;
  const notice=element('div','wca-thread-note');
  notice.hidden=true;
  const surface=element('div','wca-surface');
  const scroll=element('div','wca-transcript');
  scroll.tabIndex=0;
  scroll.setAttribute('aria-label','本机聊天记录');
  const nav=element('div','wca-page-nav');
  const messages=element('div','wca-messages');
  const activity=element('div','wca-activity');
  activity.setAttribute('role','status');
  const jump=smallButton('down','回到最新',()=>latest(),true);
  jump.classList.add('wca-jump');
  jump.hidden=true;
  scroll.append(nav,messages);
  surface.append(scroll,activity,jump);
  const picker=element('section','wca-invite');
  picker.hidden=true;
  main.append(head,searchRow,notice,surface,picker);
  layout.append(side,main);
  shell.append(layout);

  let status,selected='',items=[],rows=[],next=null,filterTimer,findTimer,focusRef='',query='';
  let listSeq=0, seq=0, paging=false, watching=false, depth=1;
  let lastCheck=0, lastRead=0, listedVersions={}, readVersion, currentPreview;
  const unseen=new Set();
  const recheckMs=45000;
  const onSmall=()=>getComputedStyle(back).display!=='none';
  const stale=(token)=>ctx.signal.aborted || token!==seq;
  const nearBottom=()=>scroll.scrollHeight-scroll.clientHeight-scroll.scrollTop<55;
  const selectedPeer=()=>items.find(x=>x.id===selected);
  const pending=()=>status?.outstanding?.filter(x=>x.thread===selected) || [];
  const fmtType=peer=>peer.kind==='group'?'群聊':'好友';
  function syncPreview() {
    if(currentPreview && currentPreview.id===selected){
      items=items.map(p=>p.id===selected?{...p,...currentPreview}:p);
    }
    items.sort((a,b)=>(b.time||0)-(a.time||0));
  }
  function paintList() {
    const term=filter.input.value.trim().toLowerCase();
    const top=list.scrollTop;
    const nodes=[];
    count.textContent=String(items.length);
    for(const peer of items) {
      if(term && !(peer.name+' '+peer.id).toLowerCase().includes(term))continue;
      const row=element('button','wca-conversation');
      row.type='button';
      row.setAttribute('aria-current', String(peer.id===selected));
      row.setAttribute('aria-label',peer.name+' · '+fmtType(peer));
      row.title=peer.name+' · '+peer.id;
      const desc=element('span','wca-stripe');
      const topLine=element('span','wca-conv-title');
      topLine.append(element('strong','',peer.name),element('time','',timeText(peer.time,'compact')));
      const bottom=element('span','wca-conv-bottom');
      bottom.append(element('span','',peer.preview || (peer.unavailable?'暂时无法读取预览':'暂无本地记录')));
      if(status.outstanding?.some(x=>x.thread===peer.id)) {
        const alert=element('span','wca-review-dot');
        alert.title='有回复待核对';
        alert.setAttribute('aria-label','有回复待核对');
        bottom.append(alert);
      }
      desc.append(topLine,bottom);
      row.append(badge(peer.name,peer.kind==='group'),desc);
      row.onclick=()=>select(peer.id,true);
      nodes.push(row);
    }
    if(!nodes.length)nodes.push(element('p','wca-empty wca-detail',term?'没有匹配的会话':'暂无会话'));
    list.replaceChildren(...nodes);
    list.scrollTop=top;
    footer.textContent='本机聊天记录 · 只读';
  }
  let picking;
  function closePicker() {
    if (!picking) return;
    const previous = picking;
    picking = undefined;
    picker.replaceChildren();
    picker.hidden = true;
    surface.hidden = false;
    searchRow.hidden = !previous.search;
    if (!ctx.signal.aborted) {
      paintNotice();
      scroll.scrollTop = previous.top;
      showJump();
      actions.querySelector('[aria-label="'+previous.label+'"]')?.focus();
    }
  }

  async function chooseMembers(peer, kind, label, callRef) {
    closePicker();
    const state = { chat: peer.id, binding: status.binding, kind, label, callRef, search: !searchRow.hidden, top: scroll.scrollTop };
    picking = state;
    const valid = () => picking === state && !ctx.signal.aborted && selected === state.chat && state.binding === status.binding &&
      (callRef ? status.active?.ref === callRef && status.active.phase === 'connected' : !status.active && !status.incoming);
    const selectedIds = new Set();
    const title = element('strong', '', callRef ? '邀请成员加入当前通话' : '邀请成员参加' + label);
    const heading = element('div', 'wca-row');
    const count = element('span', 'wca-detail');
    count.setAttribute('role', 'status');
    const field = searchBox('搜索群成员');
    const memberList = element('div', 'wca-member-list');
    const info = element('p', 'wca-detail', '正在读取本机群成员…');
    const footer = element('div', 'wca-row');
    const buttons = element('div', 'wca-buttons');
    const cancel = button('取消');
    cancel.onclick = closePicker;
    const dial = button(callRef ? '发送邀请' : '发起' + label, true);
    dial.onclick = () => {
      if (!valid() || watching || dial.disabled) return;
      const ids = [...selectedIds];
      closePicker();
      if (callRef) void run('invite', [callRef, ids]);
      else void run('dial', [state.chat, kind, state.binding, ids]);
    };
    const update = () => {
      count.textContent = '已选 ' + selectedIds.size + ' 人';
      dial.disabled = selectedIds.size === 0;
    };
    update();
    buttons.append(cancel, dial);
    footer.append(count, buttons);
    heading.append(title, smallButton('close', '关闭成员选择', closePicker));
    searchRow.hidden = notice.hidden = surface.hidden = true;
    picker.hidden = false;
    picker.replaceChildren(heading,field.box,info,memberList,footer);
    picker.onkeydown = e => { if (e.key === 'Escape') closePicker(); };
    field.input.focus();
    try {
      const page = await ctx.invoke('groupMembers', [state.binding, peer.id]);
      if (!valid()) return;
      const busyIds = new Set(callRef ? status.active?.unavailable : []);
      const entries = page.items.filter(p=>!busyIds.has(p.id)).map(person => {
        const row = element('label', 'wca-chat');
        const box = document.createElement('input');
        box.type = 'checkbox';
        box.onchange = () => {
          if (!valid()) return;
          if (box.checked && selectedIds.size >= 100) {
            box.checked = false;
            info.textContent = '一次最多邀请 100 位成员。';
            return;
          }
          if (box.checked) selectedIds.add(person.id);
          else selectedIds.delete(person.id);
          update();
        };
        const names = element('span','wca-names');
        names.append(element('strong','',person.name), element('small','',
          [person.nickname, person.id].filter(Boolean).join(' · ')));
        row.append(box,badge(person.name),names);
        return { row, key: names.textContent.toLowerCase() };
      });
      const filterMembers = () => {
        const q = field.input.value.trim().toLowerCase();
        let found = 0;
        for (const entry of entries) {
          entry.row.hidden = !entry.key.includes(q);
          if (!entry.row.hidden) found++;
        }
        info.textContent = !entries.length ? (callRef ? '暂无可追加邀请的成员。' : '本机还没有可邀请的群成员，请等待微信同步。') :
          !found ? '未找到匹配的成员。' : page.partial ? '本机成员名单可能不完整。' : '';
        memberList.scrollTop = 0;
      };
      memberList.replaceChildren(...entries.map(entry => entry.row));
      field.input.oninput = filterMembers;
      filterMembers();
    } catch (error) {
      if (valid()) info.textContent = error.message || '读取群成员失败，请关闭后重试。';
    }
  }

  function paintHeader() {
    const p=selectedPeer();
    if(!p) {identity.replaceChildren();actions.replaceChildren();notice.hidden=true;return;}
    const info=element('div','wca-identity');
    const name=element('h3','wca-title',p.name);
    name.title=p.name+' · '+p.id;
    const dialing=!!(status.active || status.incoming);
    const group=p.kind==='group';
    const note=!status.send?'仅接收':!status.speech?'请先配置语音识别':
      group && status.conferenceCreate===false?'仅可加入群通话':'';
    const subtitle=fmtType(p)+(note?' · '+note:'');
    info.append(name,element('span','wca-detail',subtitle));
    identity.replaceChildren(badge(p.name,group),info);
    actions.replaceChildren();
    const toggle=smallButton('search','搜索聊天记录',()=>{
      closePicker();
      if(!searchRow.hidden){stopSearch();return;}
      searchRow.hidden=false;toggle.setAttribute('aria-expanded','true');find.input.focus();
    });
    toggle.setAttribute('aria-expanded',String(!searchRow.hidden));
    actions.append(toggle);
    const canInvite = group && status.active?.threadId === selected &&
      status.active.phase === 'connected' && status.conferenceInvite;
    if (canInvite) {
      const call = status.active;
      actions.append(smallButton('group','邀请成员',()=>{
        if (selected===p.id && !watching && status.active?.ref===call.ref) {
          void chooseMembers(p,call.kind,'邀请成员',call.ref);
        }
      },true));
    } else for(const type of ['voice','video']){
      const label=type==='voice'?'语音通话':'视频通话';
      const b=smallButton(type==='voice'?'phone':'video',label,()=>{
        if (selected!==p.id || watching || b.disabled) return;
        if (group) void chooseMembers(p,type,label);
        else void run('dial',[p.id,type,status.binding]);
      },true);
      const available=group ? status.conferenceCreate && status.conferenceAudio &&
        (type==='voice' || status.conferenceVideo) : status[type]!==false;
      const why=dialing?'当前已有通话或邀请':!status.send?'请先允许自主互动':!status.speech?'请先配置语音识别':
        !available?'微信组件暂不支持'+label:'';
      b.disabled=!!why;
      if(why)b.title=why;
      else if(group)b.title='选择群成员发起'+label;
      else if(type==='video')b.title='视频通话 · 接通后默认显示桌宠';
      actions.append(b);
    }
    if (picking?.callRef) {
      if (!canInvite || picking.callRef!==status.active.ref) closePicker();
    } else if (picking && (dialing || !status.send || !status.speech ||
        !status.conferenceCreate || !status.conferenceAudio || picking.kind==='video' && !status.conferenceVideo)) closePicker();
    paintNotice();
  }
  function paintNotice() {
    if (picking) { notice.hidden=true; return; }
    const review=pending().filter(item=>item.canLocate);
    notice.replaceChildren();
    notice.hidden=!review.length && !focusRef;
    if(notice.hidden)return;
    const item=review.find(r=>r.ref===focusRef) || review[0];
    const label=element('span','',focusRef?'正在查看待核对消息附近的记录':timeText(item.time,'full')+' · '+
      (item.review?'回复结果未知':'回复待确认'));
    const locate=element('button','wca-text-btn',focusRef?'返回最新消息':'定位原消息');
    locate.type='button';
    locate.onclick=()=>focusRef?latest():locateMessage(item.ref);
    notice.append(glyph('warning'),label);
    if (review.length>1 && !focusRef) {
      const options=element('select','wca-review-select');
      options.setAttribute('aria-label','选择待核对记录');
      for (const r of review) options.add(new Option(timeText(r.time,'full'), r.ref));
      options.onchange=()=>locateMessage(options.value);
      notice.append(options);
      label.textContent=review.length+' 条待核对';
    }
    notice.append(locate);
  }
  function empty(title,detail) {
    const node=element('div','wca-no-messages');
    node.append(glyph('chat'),element('strong','',title),element('span','wca-detail',detail));
    return node;
  }
  function showJump() {
    jump.hidden=!!query || !!focusRef || !rows.length || (!unseen.size && nearBottom());
    const label=unseen.size?'有新消息':'回到最新';
    if(jump.title!==label){
      jump.title=label;
      jump.setAttribute('aria-label',label);
      jump.querySelector('span').textContent=label;
    }
  }
  function latest() {
    clearTimeout(findTimer);
    if(!focusRef && !query && searchRow.hidden && rows.length) {
      unseen.clear();
      scroll.scrollTop=scroll.scrollHeight;showJump();return;
    }
    find.input.value=query=focusRef='';
    searchRow.hidden=true;
    paintHeader();
    void load('replace');
  }
  function locateMessage(ref) {
    clearTimeout(findTimer);
    query=find.input.value='';
    searchRow.hidden=true;
    focusRef=ref;
    paintHeader();
    void load('replace');
  }
  function stopSearch() {
    clearTimeout(findTimer);
    searchRow.hidden=true;
    find.input.value='';
    if(query || focusRef || scroll.hasAttribute('aria-busy')){query=focusRef='';void load('replace');}
    paintHeader();
  }
  function select(id,open) {
    if(!items.some(p=>p.id===id))return;
    const opening=open && onSmall() && !layout.classList.contains('show-thread');
    if(open)layout.classList.add('show-thread');
    if(id===selected) {
      if(opening) {
        back.focus();
        if(!focusRef && !query && scroll.scrollTop===0)scroll.scrollTop=scroll.scrollHeight;
        showJump();
      }
      return;
    }
    clearTimeout(findTimer);
    closePicker();
    selected=id;
    query=focusRef=find.input.value='';
    searchRow.hidden=true;
    paintList();
    paintHeader();
    void load('replace');
  }

  // Read the same window again from the head. Native cursors describe an older
  // snapshot, so merging by the newest overlapping ID would keep deleted rows.
  async function readWindow(mode, token, dest) {
    const older=mode==='older';
    const quiet=mode==='update';
    const read=(cursor,ref)=>ctx.invoke('messages',[status.binding,dest,query,cursor,ref]);
    const page=await read(older?next:null,!older && focusRef || null);
    if(stale(token) || dest!==selected)return;
    if(!quiet || page.missingAnchor)return page;
    const chunks=[page.items];
    const first=!nearBottom() && readingPosition();
    const mark=first && rows.find(r=>r.id===first.id);
    // New arrivals can push the reading position just past a page boundary.
    // Allow one extra page for it, without walking the rest of a large history.
    const seen=new Set();
    while(page.next) {
      if(chunks.length>=depth) {
        const oldest=chunks.at(-1)[0];
        if(chunks.length>depth || !mark || !oldest || oldest.time<mark.time ||
            chunks.some(c=>c.some(m=>m.id===mark.id)))break;
      }
      if(seen.has(page.next))throw Error('微信返回了重复的翻页位置。');
      seen.add(page.next);
      const more=await read(page.next,null);
      if(stale(token) || dest!==selected)return;
      chunks.push(more.items);
      page.partial ||= more.partial;
      page.next=more.next;
    }
    page.items=chunks.reverse().flat();
    return page;
  }

  function readingPosition(available) {
    const top=scroll.getBoundingClientRect().top;
    let previous;
    for (const node of messages.children) {
      if(!node.dataset.mid || (available && !available.has(node.dataset.mid)))continue;
      const rect=node.getBoundingClientRect();
      const mark={id:node.dataset.mid,offset:rect.top-top};
      if(rect.bottom>top)return mark;
      previous=mark;
    }
    return previous;
  }

  function trackArrivals(before, after, ids, following) {
    if(following || query || focusRef || !before.length) { unseen.clear();return; }
    for(const id of unseen)if(!ids.has(id))unseen.delete(id);
    const tail=before.at(-1);
    const boundary=after.findIndex(m=>m.id===tail.id);
    const old=new Set(before.map(m=>m.id));
    // A changed preview, an edited bubble or a backfilled older row isn't an arrival.
    for(let i=after.length-1;i>boundary;i--){
      const m=after[i];
      if(old.has(m.id))break;
      if(boundary>=0 || (tail.time && m.time>tail.time))unseen.add(m.id);
    }
  }

  async function load(mode='replace') {
    const older=mode==='older';
    const quiet=mode==='update';
    if(!selected || ctx.signal.aborted || ((older || quiet) && paging) || (older && !next))return;
    const token=++seq;
    const dest=selected;
    paging=true;
    if(!older){
      readVersion=status.timelineVersions?.[dest];
      lastRead=Date.now();
    }
    if(!older && !quiet){
      currentPreview=undefined;
      rows=[];next=null;depth=1;unseen.clear();
      nav.replaceChildren();
      messages.replaceChildren();
      scroll.scrollTop=0;
      jump.hidden=true;
      activity.textContent=focusRef?'正在定位原消息…':'正在读取聊天记录…';
    }
    scroll.setAttribute('aria-busy','true');
    if(older)nav.textContent='正在加载…';
    try{
      const page=await readWindow(mode,token,dest);
      if(!page || stale(token) || dest!==selected)return;
      if(page.missingAnchor && focusRef){
        focusRef='';
        paintNotice();
        ctx.ui.toast('未找到原消息，已返回最新记录。');
        return load('replace');
      }
      const anchor=page.anchor || (older?messages.querySelector('.is-target')?.dataset.mid:'');
      if(focusRef && !older && !anchor)throw Error('未找到原消息，请在微信中按时间核对。');
      const before=rows;
      const ids=new Map((older?[...page.items,...before]:page.items).map(m=>[m.id,m]));
      if(quiet && page.partial && before.some(m=>!ids.has(m.id)))return;
      const current=[...ids.values()];
      const same=quiet && JSON.stringify(before)===JSON.stringify(current);
      const follow=quiet && !query && !focusRef && nearBottom();
      const mark=!same && (older || (quiet && !follow)) && readingPosition(ids);
      if(quiet)trackArrivals(before,current,ids,follow);
      if(older)depth++;
      rows=current;
      next=page.next;
      // A native thread summary can lag behind the actual last message.
      // Search results and receipt locations are not the head of a chat.
      if(!same && !older && !focusRef && !query && !page.partial){
        const last=rows.at(-1);
        const sender=last?.own?'我':selectedPeer()?.kind==='group'?last?.sender:'';
        const text=last?.text || (last?.kind?'['+last.kind+']':'');
        currentPreview={id:dest,lastId:last?.id,time:last?.time||0,unavailable:false,
          preview:text?((sender?sender+'：':'')+text.replace(/\s+/g,' ')).slice(0,128):''};
        syncPreview();
        paintList();
      }
      nav.replaceChildren();
      if(next){
        const more=element('button','wca-text-btn','加载更早消息');
        more.type='button';more.onclick=()=>void load('older');nav.append(more);
      }else if(rows.length)nav.textContent=query?'没有更多结果':'已到本机记录起点';
      if(page.partial)nav.append(element('span','wca-partial','本机记录可能不完整'));
      if(same){showJump();return;}
      const expanded=new Set([...messages.querySelectorAll('.wca-msg-text:not(.is-folded)')]
        .filter(n=>n.nextElementSibling?.tagName==='BUTTON').map(n=>n.closest('[data-mid]').dataset.mid));
      messages.replaceChildren(...messageNodes(rows,anchor,query,expanded));
      if(!rows.length) messages.append(empty(query?'没有匹配的消息':'暂无本地消息',query?'换个关键词试试':'此聊天的新消息同步后会显示在这里'));
      if(mark){
        const n=[...messages.children].find(el=>el.dataset.mid===mark.id);
        if(n)scroll.scrollTop+=n.getBoundingClientRect().top-scroll.getBoundingClientRect().top-mark.offset;
      }else if(anchor && !older){
        const target=[...messages.children].find(el=>el.dataset.mid===anchor);
        if(target)scroll.scrollTop+=target.getBoundingClientRect().top-scroll.getBoundingClientRect().top-scroll.clientHeight/2+target.offsetHeight/2;
      }else if(!older && (!quiet || follow))scroll.scrollTop=scroll.scrollHeight;
      showJump();
    }catch(err){
      if(stale(token))return;
      const errMsg=err?.message||'聊天记录读取失败';
      nav.replaceChildren(element('span','wca-warning',errMsg));
      const retry=element('button','wca-text-btn','重新加载');
      retry.type='button';retry.onclick=()=>void load('replace');nav.append(retry);
    }finally{
      if(!stale(token)){
        paging=false;activity.textContent='';scroll.removeAttribute('aria-busy');
      }
    }
  }

  async function loadList(force=false,threads) {
    if(!status?.binding || ctx.signal.aborted)return;
    const token=++listSeq;
    listedVersions=status.timelineVersions || {};
    if(!threads)lastCheck=Date.now();
    const binding=status.binding;
    refresh.disabled=true;
    refresh.classList.add('is-busy');
    try{
      const value=await ctx.invoke('conversations',threads?[binding,threads]:[binding]);
      if(ctx.signal.aborted || token!==listSeq || binding!==status.binding)return;
      listError.textContent='';
      const updated=new Map(value.map(r=>[r.id,r]));
      const previous=new Map(items.map(r=>[r.id,r]));
      items=status.grants.map(p=>updated.get(p.id) || previous.get(p.id) || p);
      syncPreview();
      paintList();
      if(!selectedPeer() && items.length)select(items[0].id,false);
      else if(force){paintHeader();void load('replace');}
    }catch(e){
      if(token!==listSeq || ctx.signal.aborted)return;
      listError.textContent='未能更新列表，点刷新重试';
      if(!selected && items.length)select(items[0].id,false);
    }finally{
      if(token===listSeq){refresh.disabled=false;refresh.classList.remove('is-busy');}
    }
  }
  function reset() {
    closePicker();
    seq++;listSeq++;
    selected=query=focusRef=find.input.value=filter.input.value='';
    items=[];rows=[];next=null;paging=false;
    unseen.clear();depth=1;lastRead=lastCheck=0;listedVersions={};readVersion=currentPreview=undefined;
    refresh.disabled=false;refresh.classList.remove('is-busy');
    list.replaceChildren();messages.replaceChildren();nav.replaceChildren();
    identity.replaceChildren();actions.replaceChildren();notice.replaceChildren();
    notice.hidden=searchRow.hidden=jump.hidden=true;
    listError.textContent=activity.textContent='';
    clearTimeout(findTimer);clearTimeout(filterTimer);
    layout.classList.remove('show-thread');
  }
  filter.input.oninput=()=>{clearTimeout(filterTimer);filterTimer=setTimeout(paintList,100);};
  find.input.oninput=()=>{
    clearTimeout(findTimer);
    seq++;paging=false;
    findTimer=setTimeout(()=>{
      if(ctx.signal.aborted)return;
      query=find.input.value.trim();focusRef='';paintNotice();void load('replace');
    },240);
  };
  find.input.onkeydown=e=>{if(e.key==='Escape')stopSearch();};
  scroll.onscroll=()=>{if(nearBottom())unseen.clear();showJump();};
  ctx.signal.addEventListener('abort',reset,{once:true});
  return {
    busy(value){watching=value;actions.inert=value;},
    draw(s) {
      const prev=status;
      const available=!s.offline && !!s.grants?.length && !!s.binding;
      const accountChanged=prev?.binding!==s.binding;
      const peersChanged=JSON.stringify(prev?.grants)!==JSON.stringify(s.grants);
      const noticesChanged=JSON.stringify(prev?.outstanding)!==JSON.stringify(s.outstanding);
      status=s;
      layout.hidden=!available;
      if(!available){if(items.length)reset();return;}
      if(accountChanged || peersChanged || !items.length){
        reset();items=[...s.grants];paintList();void loadList();
      }else {
        // Preview refreshes and history refreshes have separate clocks. Events in
        // another thread must neither invalidate this view nor postpone a local check.
        const now=Date.now();
        if(!refresh.disabled){
          const changed=s.grants.filter(p=>s.timelineVersions?.[p.id]!==listedVersions[p.id]);
          if(now-lastCheck>=recheckMs)void loadList();
          else if(changed.length)void loadList(false,changed.map(p=>p.id));
        }
        if(selected && !paging && find.input.value.trim()===query){
          if(focusRef && !pending().some(item=>item.ref===focusRef && item.canLocate)){
            focusRef='';paintNotice();void load('replace');
          }else if(readVersion!==s.timelineVersions?.[selected] || now-lastRead>=recheckMs)void load('update');
        }
        if(noticesChanged)paintList();
        const controlsChanged=noticesChanged || JSON.stringify([prev.peers,prev.speech,prev.voice,prev.video,prev.conferenceCreate,prev.conferenceAudio,prev.conferenceVideo,prev.conferenceInvite,prev.active?.ref,prev.active?.phase,!!prev.incoming])!==
          JSON.stringify([s.peers,s.speech,s.voice,s.video,s.conferenceCreate,s.conferenceAudio,s.conferenceVideo,s.conferenceInvite,s.active?.ref,s.active?.phase,!!s.incoming]);
        if(controlsChanged)paintHeader();
      }
    },
  };
}


function mount(ctx) {
  const wrap = element('div', 'wca-world wca-account');
  const heading = element('section', 'wca-heading');
  const status = element('div', 'wca-status');
  const title = element('h3', 'wca-title');
  const detail = element('p', 'wca-detail');
  const action = button('', true);
  const qr = element('img', 'wca-qr');
  qr.alt = '微信登录二维码';
  status.append(title, detail);
  const signOut = smallButton('logout', '退出账号', confirmLogout, true);
  signOut.classList.add('wca-sign-out');
  const savedAccounts = element('section', 'wca-profiles');
  let profilesKey = '';
  const card = element('div', 'wca-account-card');
  heading.append(status, action, signOut);
  const feedback = element('div', 'wca-feedback');
  feedback.setAttribute('role', 'status');
  const note = element('p', 'wca-detail wca-note',
    '使用非官方客户端 agent-wechat，有账号受限或电脑微信下线的风险。建议使用测试账号。');
  const chats = element('section', 'wca-chats');
  const media = element('section', 'wca-heading wca-note');
  const mediaStatus = element('p', 'wca-detail wca-status');
  const installMedia = button('准备音视频组件');
  installMedia.onclick = () => run('prepareMedia');
  media.append(mediaStatus, installMedia);
  media.hidden = true;
  const top = element('div', 'wca-row wca-chat-top');
  const count = element('h3', 'wca-title');
  const sync = element('span', 'wca-detail');
  sync.setAttribute('role', 'status');
  const toolbar = element('div', 'wca-picker');
  const filters = element('div', 'wca-tabs');
  const all = button('全部');
  const chosen = button('已选');
  filters.setAttribute('role', 'group');
  filters.setAttribute('aria-label', '筛选聊天');
  filters.append(all, chosen);
  const reload = smallButton('refresh', '刷新通讯录', () => load());
  const searchBox = element('label', 'wca-filter');
  const search = element('input', '');
  search.type = 'search';
  search.placeholder = '搜索好友或群聊';
  search.setAttribute('aria-label', search.placeholder);
  searchBox.append(glyph('search'), search);
  toolbar.append(searchBox, filters, reload);
  const list = element('div', 'wca-list');
  list.tabIndex = 0;
  list.setAttribute('aria-label', '好友与群聊');
  const more = button('加载更多');
  const controls = element('div', 'wca-controls');
  const auto = element('label', 'wca-auto');
  const enabled = document.createElement('input');
  enabled.type = 'checkbox';
  enabled.setAttribute('role', 'switch');
  auto.append(document.createTextNode('允许自主互动'), enabled);
  const save = button('保存', true);
  const hint = element('p', 'wca-detail');
  const meta = element('div', 'wca-meta');
  const receipt = element('span', 'wca-detail');
  const recheck = button('核对回执');
  const details = button('查看详情');
  details.classList.add('wca-detail-toggle');
  meta.append(receipt, details, recheck);
  controls.append(auto, save);
  top.append(count, sync, controls);
  const receipts = element('section', 'wca-receipts');
  receipts.append(meta);
  const receiptPanel = receiptsView(ctx, receipts, recheck, receipt, meta, run);
  function showReceipts(open) {
    receipts.classList.toggle('is-expanded', open);
    details.textContent = open ? '收起详情' : '查看详情';
    details.setAttribute('aria-expanded', String(open));
  }
  details.onclick = () => showReceipts(!receipts.classList.contains('is-expanded'));
  card.append(heading, receipts);
  chats.append(top, hint, toolbar, list);
  wrap.append(card, feedback, savedAccounts, qr, note, media, chats);
  ctx.root.append(wrap);

  let state;
  let next = '';
  let revision = 0;
  let loading = false;
  let busy = false;
  let dirty = false;
  let chosenOnly = false;
  let timer;
  const known = new Map();
  let choices = new Map();
  const showError = error => {
    if (ctx.signal.aborted) return;
    feedback.textContent = error.message || '操作未完成，请重试。';
    feedback.classList.add('wca-warning');
  };
  async function confirmLogout() {
    if (busy || state?.phase !== 'online') return;
    const { account, binding } = state;
    const ok = await ctx.ui.confirm({
      title: '退出当前微信账号？',
      body: account + ' 将停止收发消息并结束当前通话。接入设置和本机记录会保留，退出后可扫码登录其他账号。' +
        (dirty ? '本页未保存的选择会丢失。' : ''),
      danger: true,
    });
    if (ok && !ctx.signal.aborted && state?.binding === binding) await run('logout', [binding]);
  }

  function drawAccount(current) {
    const profiles = current.profiles || [];
    const show = current.phase === 'signin' && profiles.length > 0;
    const key = show ? JSON.stringify(profiles) : '';
    savedAccounts.hidden = !show;
    if (show) {
      action.textContent = '使用其他账号';
      action.onclick = () => run('login', ['']);
      detail.textContent = '选择已有账号恢复原设置，或使用其他账号重新扫码。';
    } else if (current.phase === 'signin') {
      action.onclick = () => run('login', ['']);
    } else if (current.loginId) {
      const id = current.loginId;
      action.hidden = false;
      action.classList.remove('wca-primary');
      action.textContent = '取消登录';
      action.onclick = () => run('cancelLogin', [id]);
      if (current.loginTarget) detail.textContent = current.loginTarget + ' · ' + detail.textContent;
    }
    if (profilesKey === key) return;
    profilesKey = key;
    savedAccounts.replaceChildren();
    if (!show) return;
    savedAccounts.append(element('h3', 'wca-title', '已登录过的账号'));
    for (const profile of profiles) {
      const row = element('div', 'wca-row wca-profile');
      const login = button('扫码登录');
      login.setAttribute('aria-label', '扫码登录 ' + profile.name);
      login.onclick = () => run('login', [profile.id]);
      row.append(badge(profile.name), element('strong', 'wca-status', profile.name), login);
      savedAccounts.append(row);
    }
  }

  function updateControls() {
    count.textContent = '接入聊天';
    chosen.textContent = '已选 ' + choices.size;
    all.setAttribute('aria-pressed', String(!chosenOnly));
    chosen.setAttribute('aria-pressed', String(chosenOnly));
    enabled.disabled = busy || !choices.size;
    save.disabled = busy || (!dirty && !state?.expired);
    save.textContent = state?.expired ? '从现在接收' : dirty ? '保存' : '已保存';
    hint.textContent = !choices.size ? '勾选后，仅接收所选聊天的新消息。' :
      enabled.checked ? '桌宠会结合对话和记忆自主行动，包括处理支付和选择通话画面。' :
        '只接收消息。所选聊天和桌宠共用主对话。';
  }

  function markDirty() {
    const saved = state.grants;
    dirty = enabled.checked !== state.send || saved.length !== choices.size || saved.some(p => !choices.has(p.id));
    updateControls();
  }

  function switchFilter(value) {
    if (chosenOnly === value) return;
    clearTimeout(timer);
    chosenOnly = value;
    list.scrollTop = 0;
    revision++;
    reload.disabled = more.disabled = false;
    reload.classList.remove('is-busy');
    if (chosenOnly) drawList();
    else { drawList(); void load(); }
  }
  all.onclick = () => switchFilter(false);
  chosen.onclick = () => switchFilter(true);

  function drawList() {
    const term = search.value.trim().toLowerCase();
    const rows = chosenOnly ? choices : new Map([...choices, ...known]);
    const scroll = list.scrollTop;
    const nodes = [];
    for (const row of rows.values()) {
      if (term && (chosenOnly || !known.has(row.id)) && !(row.name + row.id).toLowerCase().includes(term)) continue;
      const label = element('label', 'wca-chat');
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.checked = choices.has(row.id);
      box.disabled = busy;
      box.onchange = () => {
        if (box.checked) choices.set(row.id, row);
        else choices.delete(row.id);
        if (!choices.size) enabled.checked = false;
        markDirty();
        if (chosenOnly) drawList();
      };
      const names = element('span', 'wca-names');
      names.append(element('strong','',row.name));
      if (row.id !== row.name) names.append(element('small', '', row.id));
      const group=row.kind==='group';
      label.append(box, badge(row.name,group), names,element('span','wca-kind',group?'群聊':'好友'));
      nodes.push(label);
    }
    if (!nodes.length && state.contactSyncReady !== false) {
      const empty = term ? '没有找到匹配的好友或群聊。' : chosenOnly ? '还没有选择聊天。' : '通讯录里暂无可接入的好友或群聊。';
      nodes.push(element('p', 'wca-detail wca-empty', empty));
    }
    if (!chosenOnly && next) nodes.push(more);
    list.replaceChildren(...nodes);
    list.scrollTop = scroll;
    updateControls();
  }

  async function load(append = false) {
    const id = ++revision;
    const binding = state.binding;
    const keyword = search.value;
    reload.disabled = more.disabled = true;
    reload.classList.add('is-busy');
    try {
      const data = await ctx.invoke('list', [keyword, append ? next : '']);
      if (id !== revision || ctx.signal.aborted || data.binding !== binding || binding !== state.binding) return;
      if (!append) known.clear();
      for (const row of data.items) known.set(row.id, row);
      next = data.next;
      if (!state.problem) feedback.textContent = '';
      drawList();
    } catch (error) {
      if (id === revision) showError(error);
    } finally {
      if (id === revision) {
        reload.disabled = more.disabled = false;
        reload.classList.remove('is-busy');
      }
    }
  }

  function render(current, saved = false) {
    if (ctx.signal.aborted) return;
    const previous = state;
    state = current;
    const [name, description, label, command] = phases[state.phase];
    const online = state.phase === 'online';
    heading.classList.toggle('wca-online', online);
    title.textContent = name;
    media.hidden = !state.mediaTools || state.mediaTools === 'ready';
    installMedia.disabled = state.mediaTools === 'working';
    installMedia.textContent = installMedia.disabled ? '正在准备…' : '准备音视频组件';
    mediaStatus.textContent = state.mediaTools === 'error'
      ? '未能准备组件。可重试，或将 FFmpeg 和 FFprobe 加入 PATH 后重启。'
      : '语音和视频需要 FFmpeg。点击从 GitHub 下载并校验约 114 MiB 的组件。只用文字可跳过。';
    detail.textContent = online ? state.account + '  ·  本次已接收 ' + state.received + ' 条' : description;
    action.hidden = !command;
    action.textContent = label || '';
    action.onclick = () => run(command);
    action.classList.add('wca-primary');
    signOut.hidden = !online;
    drawAccount(state);
    note.hidden = !['signin', 'waiting', 'confirm', 'setup'].includes(state.phase);
    qr.hidden = !state.qr;
    if (state.qr && state.qr !== previous?.qr) qr.src = 'data:image/png;base64,' + state.qr;
    if (!state.qr) qr.removeAttribute('src');
    chats.hidden = !online;
    if (state.problem || previous?.problem || saved || previous?.phase !== state.phase) {
      feedback.textContent = state.problem || '';
      feedback.classList.toggle('wca-warning', Boolean(state.problem));
    }
    if (!online) {
      revision++;
      clearTimeout(timer);
      chosenOnly = false;
      choices.clear();
      known.clear();
      list.replaceChildren();
      next = search.value = '';
      enabled.checked = false;
      receipts.hidden = true;
      receiptPanel.draw({});
      reload.classList.remove('is-busy');
      dirty = false;
      reload.disabled = more.disabled = false;
      return;
    }
    if (previous?.binding !== state.binding || !state.pending) showReceipts(false);
    receiptPanel.draw(current);
    details.hidden = !state.pending;
    receipts.hidden = !state.pending && !state.lastReceipt && !current.receiptReport;
    sync.textContent = state.contactSyncReady === false ? '正在同步通讯录…' : '';
    const changed = previous?.binding !== state.binding;
    const justSynced = previous?.contactSyncReady === false && state.contactSyncReady === true;
    if (changed || saved) {
      choices = new Map(state.grants.map(g => [g.id, g]));
      enabled.checked = state.send;
      dirty = false;
      if (changed) {
        clearTimeout(timer);
        chosenOnly = false;
        known.clear();
        search.value = '';
        next = '';
      }
      drawList();
    }
    // Keep unsaved selections and the current search when the first sync finishes.
    if (changed || justSynced) void load();
    updateControls();
  }

  async function run(command, args = []) {
    if (busy) return;
    busy = true;
    revision++;
    action.disabled = signOut.disabled = save.disabled = recheck.disabled = true;
    savedAccounts.inert = true;
    reload.classList.remove('is-busy');
    chats.inert = true;
    feedback.textContent = '';
    if (command === 'receipts') {
      showReceipts(true);
      receiptPanel.checking();
    }
    try {
      const response = await ctx.invoke(command, args);
      render(response, command === 'save');
      if (command === 'acknowledge' && response.binding === args[0] && !ctx.signal.aborted) {
        ctx.ui.toast('已停止提醒，未重发消息。');
      }
    } catch (error) {
      if (command === 'receipts' || command === 'acknowledge') receiptPanel.failed(error);
      else showError(error);
    } finally {
      busy = false;
      chats.inert = false;
      savedAccounts.inert = false;
      action.disabled = signOut.disabled = recheck.disabled = reload.disabled = more.disabled = false;
      if (state?.binding) drawList();
    }
  }

  async function refresh() {
    if (loading || busy) return;
    loading = true;
    const before = revision;
    try {
      const response = await ctx.invoke('state');
      if (before === revision && !busy) render(response);
    } catch (error) { showError(error); }
    finally { loading = false; }
  }

  qr.hidden = action.hidden = signOut.hidden = savedAccounts.hidden = receipts.hidden = note.hidden = chats.hidden = true;
  title.textContent = '正在读取微信状态…';
  enabled.onchange = markDirty;
  save.onclick = () => run('save', [state.binding, [...choices.keys()], enabled.checked]);
  reload.onclick = () => { clearTimeout(timer); void load(); };
  more.onclick = () => load(true);
  search.oninput = () => {
    revision++;
    list.scrollTop = 0;
    clearTimeout(timer);
    next = '';
    more.remove();
    if (chosenOnly) { reload.disabled = false; reload.classList.remove('is-busy'); drawList(); return; }
    timer = setTimeout(() => { if (state?.binding && !busy) void load(); }, 220);
  };
  ctx.signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
  ctx.guardLeave(() => dirty ? '接入聊天有未保存的改动。' : null);
  ctx.interval(refresh, 1600);
  return refresh();
}

const callStates = {
  starting: '正在准备', dialing: '正在呼叫', ringing: '等待接听',
  connecting: '正在连接', connected: '通话中', ending: '正在挂断',
};
const sourceNames = { pet: '桌宠', desktop: '桌面', camera: '摄像头' };

function mountSpeech(ctx) {
  const page = element('div', 'wca-world wca-speech');
  const dirty = new Set();
  ctx.guardLeave(() => dirty.size ? '语音配置有未保存的更改。' : null);
  const build = (input) => {
    const title = input ? '语音识别' : '语音输出';
    const method = input ? 'inputSettings' : 'voiceSettings';
    const section = element('section', 'wca-speech-card');
    section.setAttribute('aria-label', title);
    const provider = element('select', 'wca-search');
    provider.setAttribute('aria-label', input ? '识别服务' : '合成服务');
    provider.add(new Option(input ? 'SenseVoice · 离线识别' : 'Windows 系统语音', 'system'));
    provider.add(new Option(input ? '本机识别服务' : '本机语音服务', 'local'));
    const heading = element('div', 'wca-heading');
    heading.append(element('h3', 'wca-title', title), provider);
    const help = element('p', 'wca-detail');
    const fields = element('div', 'wca-voice-fields');
    const field = (name, type, hint) => {
      const label = element('label', 'wca-detail', name);
      const control = element('input', 'wca-search');
      control.type = type;
      control.autocomplete = 'off';
      control.placeholder = hint;
      label.append(control);
      fields.append(label);
      return control;
    };
    const port = field('本机端口', 'number', input ? '例如 8000' : '例如 9880');
    port.min = '1';
    port.max = '65535';
    const model = field('模型', 'text', input ? '例如 whisper-1' : '使用服务默认值');
    const voice = input ? null : field('音色', 'text', '跟随语音服务');
    const token = field('访问令牌', 'password', '按需填写');
    const clearLabel = element('label', 'wca-detail');
    const clear = element('input', '');
    clear.type = 'checkbox';
    clearLabel.append(clear, ' 停用原令牌');
    const buttons = element('div', 'wca-buttons');
    const save = button('保存', true);
    const test = button(input ? '测试识别' : '试听');
    const feedback = element('p', 'wca-detail');
    feedback.setAttribute('role', 'status');
    const player = element('audio', 'wca-audio');
    player.controls = true;
    player.hidden = true;
    buttons.append(save, test, feedback);
    section.append(heading, help, fields, clearLabel, buttons, player);
    page.append(section);
    let current;
    function sync() {
      fields.hidden = provider.value !== 'local';
      const hasToken = current?.authenticated && Number(port.value) === current.port;
      clearLabel.hidden = fields.hidden || !hasToken || !!token.value;
      token.placeholder = hasToken ? '留空保留原令牌' : '按需填写';
      if (input) {
        help.textContent = fields.hidden ? '使用桌宠已下载的模型，首次识别时独立加载。测试使用示例语音，不开启麦克风。'
          : '将音频交给本机 /v1/audio/transcriptions 接口。测试只发送示例语音。';
      } else {
        help.textContent = fields.hidden ? '使用 Windows 已安装的中文音色。'
          : '使用本机 /v1/audio/speech 接口。音色留空时跟随服务设置。';
      }
    }
    function show(s) {
      current = s;
      provider.value = s.local ? 'local' : 'system';
      port.value = s.port || '';
      model.value = s.model;
      if (voice) voice.value = s.voice;
      token.value = '';
      clear.checked = false;
      save.disabled = true;
      test.disabled = false;
      dirty.delete(method);
      sync();
    }
    section.oninput = () => {
      dirty.add(method);
      sync();
      player.pause();
      player.hidden = true;
      feedback.textContent = '尚未保存';
      save.disabled = false;
      test.disabled = true;
    };
    async function execute(action) {
      section.inert = true;
      feedback.classList.remove('wca-warning');
      feedback.textContent = '';
      try {
        if (action === 'test') {
          feedback.textContent = input ? '识别中…' : '合成中…';
          if (input) {
            const result = await ctx.invoke('inputTest');
            feedback.textContent = '识别结果　' + result.text;
          } else {
            player.pause();
            player.hidden = true;
            const { wav } = await ctx.invoke('voicePreview');
            if (ctx.signal.aborted) return;
            player.src = 'data:audio/wav;base64,' + wav;
            player.hidden = false;
            feedback.textContent = '';
            await player.play().catch(() => { feedback.textContent = '点击播放试听'; });
          }
        } else {
          const args = action === 'save' ? [{ local: provider.value === 'local', port: Number(port.value),
            model: model.value, ...(voice && { voice: voice.value }), token: token.value.trim(), clearToken: clear.checked }] : [];
          show(await ctx.invoke(method, args));
          if (args.length) feedback.textContent = '已保存';
        }
      } catch (e) {
        feedback.classList.add('wca-warning');
        feedback.textContent = e.message || '语音服务不可用';
      } finally { section.inert = false; }
    }
    save.disabled = test.disabled = fields.hidden = clearLabel.hidden = true;
    save.onclick = () => execute('save');
    test.onclick = () => execute('test');
    ctx.signal.addEventListener('abort', () => { player.pause(); player.removeAttribute('src'); }, { once: true });
    return execute('load');
  };
  ctx.root.append(page);
  page.append(element('p', 'wca-detail', '语音消息、语音通话和视频通话共用以下设置。'));
  return Promise.all([build(true), build(false)]).then(() => {});
}

function mountCalls(ctx) {
  const box = element('div', 'wca-world wca-calls');
  const heading = element('section', 'wca-heading');
  const title = element('h3', 'wca-title');
  const hint = element('p', 'wca-detail');
  const error = element('div', 'wca-feedback wca-warning');
  error.setAttribute('role', 'status');
  const controls = element('div', 'wca-buttons');
  const frame = element('section', 'wca-canvas');
  const note = element('p', 'wca-detail');
  const status = element('div', 'wca-status');
  status.append(title, hint);
  heading.append(status);
  const sharing = element('section', 'wca-share');
  const preview = element('img', 'wca-preview');
  preview.alt = '本次通话外发画面预览';
  frame.append(preview);
  box.append(heading, controls, error, frame, sharing, note);
  const inbox = conversationPanel(ctx, box, run);
  let actionRevision = 0;
  ctx.root.append(box);
  let current;
  let loading = false;
  let busy = false;
  let signature = '';
  let localError = '';
  let availableCameras = [];
  let previewRequest = 0;
  let showPreview = false;

  function clearPreview() {
    previewRequest++;
    preview.removeAttribute('src');
    frame.hidden = true;
  }
  function control(label, method, args, primary = false) {
    const b = button(label, primary);
    if (method === 'end' || method === 'reject') b.classList.add('wca-end');
    b.onclick = () => run(method, typeof args === 'function' ? args() : args);
    return b;
  }
  function draw(s) {
    const a = s.active;
    const incoming = s.incoming;
    if (a?.ref !== current?.active?.ref) {
      availableCameras = [];
      showPreview = false;
      clearPreview();
    }
    current = s;
    inbox.draw(s);
    heading.hidden = !s.offline && !!s.grants?.length && !a && !incoming;
    const key = JSON.stringify([s, availableCameras, showPreview]);
    error.textContent = localError || s.error || '';
    if (key === signature) return;
    signature = key;
    controls.replaceChildren();
    sharing.replaceChildren();
    note.textContent = '';
    sharing.hidden = true;
    heading.classList.toggle('wca-online', a?.phase === 'connected');
    if (s.offline || !s.peers?.length) {
      title.textContent = s.offline ? '等待微信登录' : '还没有接入好友';
      hint.textContent = s.offline ? '在「微信」页完成登录。' : '在「微信」页勾选好友或群聊，允许回复并保存。';
      return;
    }
    const kind = (a || incoming)?.kind === 'video' ? '视频' : '语音';
    if (incoming) {
      title.textContent = '通话邀请';
      hint.textContent = '接听后由桌宠和对方交谈。';
      for (const invite of s.invitations || [incoming]) {
        const group = invite.kind === 'group';
        const row = element('div', 'wca-buttons');
        row.append(element('strong', '', invite.name + ' · ' + (group ? '群聊' : invite.kind === 'video' ? '视频' : '语音')));
        row.append(control(group ? '加入语音' : '接听', 'answer', [invite.id], true));
        if (group && s.conferenceVideo) row.append(control('加入视频', 'answer', [invite.id, 'video']));
        row.append(control(group ? '忽略' : '拒绝', 'reject', [invite.id]));
        controls.append(row);
      }
    } else if (a) {
      title.textContent = a.name + ' · ' + kind + '通话';
      hint.textContent = callStates[a.phase] || a.phase;
      if (a.phase === 'connected') controls.append(control(a.mute ? '恢复说话' : '静音', 'mute', [a.ref, !a.mute]));
      if (a.phase === 'connected' && a.kind === 'video') {
        controls.append(control(a.videoOn === false ? '恢复发送画面' : '暂停发送画面', 'video', [a.ref, a.videoOn === false]));
      }
      controls.append(control('挂断', 'end', [a.ref]));
      if (a.scene && a.phase === 'connected') {
        sharing.hidden = false;
        const allowed = a.scene.available;
        const desktop = allowed.includes('desktop');
        const panorama = element('div', 'wca-row');
        const names = a.scene.layers.map(layer => sourceNames[layer.source] || '窗口').join(' + ');
        const toggle = button(showPreview ? '收起预览' : '预览画面');
        toggle.onclick = () => {
          showPreview = !showPreview;
          if (!showPreview) clearPreview();
          draw(current);
          if (showPreview) void getPreview();
        };
        panorama.append(element('strong', '', (a.videoOn === false ? '已暂停 · ' : '正在展示 · ') + names), toggle);
        const permits = element('div', 'wca-buttons');
        permits.append(control(desktop ? '停止共享桌面' : '允许共享桌面', 'allow', [a.ref, !desktop, a.camera]));
        if (a.camera) permits.append(control('停用摄像头', 'allow', [a.ref, desktop, '']));
        else if (availableCameras.length) {
          const devices = element('select', 'wca-search');
          devices.setAttribute('aria-label', '摄像头设备');
          for (const device of availableCameras) devices.add(new Option(device, device));
          permits.append(devices, control('允许使用此摄像头', 'allow', () => [a.ref, desktop, devices.value]));
        } else permits.append(control('选择摄像头', 'cameras', [a.ref]));
        const show = element('div', 'wca-buttons');
        for (const source of allowed) {
          if (sourceNames[source]) show.append(control('展示' + sourceNames[source], 'show', [a.ref, source]));
        }
        sharing.append(panorama, permits, show);
        note.textContent = '由桌宠选择本次通话画面。' + (a.group ? '群内后来加入的成员也能看到。' : '') + '可在这里暂停画面或停止共享。';
      }
    }
  }
  async function getPreview() {
    if (!showPreview || !current?.active?.scene || busy || ctx.signal.aborted) return;
    const id = ++previewRequest;
    try {
      const { jpeg } = await ctx.invoke('preview', [current.active.ref]);
      if (id !== previewRequest || ctx.signal.aborted) return;
      preview.src = 'data:image/jpeg;base64,' + jpeg;
      frame.hidden = false;
    } catch { if (id === previewRequest) clearPreview(); }
  }
  async function run(method, args) {
    if (busy) return;
    busy = true;
    actionRevision++;
    inbox.busy(true);
    localError = '';
    controls.inert = sharing.inert = true;
    if (method === 'end' || method === 'allow') clearPreview();
    try {
      const result = await ctx.invoke(method, args);
      if (ctx.signal.aborted) return;
      if (method === 'cameras') {
        availableCameras = result;
        if (!result.length) localError = '未检测到可用摄像头。';
        draw(current);
      } else draw(result);
    } catch (e) {
      localError = e.message || '通话操作失败。';
      signature = '';
      if (current) draw(current);
      error.textContent = localError;
    } finally {
      controls.inert = sharing.inert = false;
      busy = false;
      inbox.busy(false);
    }
  }
  async function refresh() {
    if (busy || loading) return;
    loading = true;
    const before = actionRevision;
    try {
      const s = await ctx.invoke('state');
      if (!ctx.signal.aborted && !busy && before === actionRevision) draw(s);
    } catch (e) { error.textContent = e.message; }
    finally { loading = false; }
  }
  ctx.interval(refresh, 1250);
  ctx.interval(getPreview, 2000);
  ctx.signal.addEventListener('abort', clearPreview, { once: true });
  frame.hidden = sharing.hidden = true;
  title.textContent = '正在读取会话…';
  return refresh();
}

export default { panels: { wechat: { mount }, calls: { mount: mountCalls }, speech: { mount: mountSpeech } } };
