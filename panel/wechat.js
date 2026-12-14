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

function mount(ctx) {
  const wrap = element('div', 'wca-world');
  const heading = element('section', 'wca-heading');
  const status = element('div', 'wca-status');
  const title = element('h3', 'wca-title');
  const detail = element('p', 'wca-detail');
  const action = button('', true);
  const qr = element('img', 'wca-qr');
  qr.alt = '微信登录二维码';
  status.append(title, detail);
  heading.append(status, action);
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
  const top = element('div', 'wca-row');
  const count = element('h3', 'wca-title');
  const sync = element('span', 'wca-detail');
  sync.setAttribute('role', 'status');
  const reload = button('刷新');
  top.append(count, sync, reload);
  const search = element('input', 'wca-search');
  search.type = 'search';
  search.placeholder = '搜索好友或群聊';
  search.setAttribute('aria-label', search.placeholder);
  const list = element('div', 'wca-list');
  const more = button('加载更多');
  const controls = element('div', 'wca-controls');
  const auto = element('label', 'wca-auto');
  const enabled = document.createElement('input');
  enabled.type = 'checkbox';
  enabled.setAttribute('role', 'switch');
  auto.append(enabled, document.createTextNode('允许自动回复'));
  const save = button('保存', true);
  const hint = element('p', 'wca-detail');
  const meta = element('div', 'wca-meta');
  const receipt = element('span', 'wca-detail');
  const recheck = button('核对回执');
  meta.append(receipt, recheck);
  controls.append(auto, save);
  chats.append(top, search, list, more, controls, hint, meta);
  wrap.append(heading, qr, note, feedback, media, chats);
  ctx.root.append(wrap);

  let state;
  let next = '';
  let revision = 0;
  let loading = false;
  let busy = false;
  let dirty = false;
  let timer;
  const known = new Map();
  let choices = new Map();
  const showError = error => {
    if (ctx.signal.aborted) return;
    feedback.textContent = error.message || '操作未完成，请重试。';
    feedback.classList.add('wca-warning');
  };
  function updateControls() {
    count.textContent = '接入聊天 · ' + choices.size;
    enabled.disabled = busy || !choices.size;
    save.disabled = busy || (!dirty && !state?.expired);
    save.textContent = state?.expired ? '从现在接收' : dirty ? '保存' : '已保存';
    hint.textContent = !choices.size ? '勾选后，仅接收所选聊天的新消息。' :
      enabled.checked ? '桌宠会自行判断何时回复。所选聊天和桌宠共用主对话。' :
        '只接收消息。所选聊天和桌宠共用主对话。';
  }

  function drawList() {
    const term = search.value.trim().toLowerCase();
    const rows = new Map([...choices, ...known]);
    const scroll = list.scrollTop;
    const nodes = [];
    for (const row of rows.values()) {
      if (term && !known.has(row.id) && !(row.name + row.id).toLowerCase().includes(term)) continue;
      const label = element('label', 'wca-chat');
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.checked = choices.has(row.id);
      box.disabled = busy;
      box.onchange = () => {
        if (box.checked) choices.set(row.id, row);
        else choices.delete(row.id);
        if (!choices.size) enabled.checked = false;
        dirty = true;
        updateControls();
      };
      const names = element('span', 'wca-names');
      names.append(element('strong', '', row.name));
      if (row.id !== row.name) names.append(element('small', '', row.id));
      label.append(box, names, element('span', 'wca-kind', row.kind === 'group' ? '群聊' : '好友'));
      nodes.push(label);
    }
    if (!nodes.length && state.contactSyncReady !== false) {
      const empty = term ? '没有找到匹配的好友或群聊。' : '通讯录里暂无可接入的好友或群聊。';
      nodes.push(element('p', 'wca-detail wca-empty', empty));
    }
    list.replaceChildren(...nodes);
    list.scrollTop = scroll;
    more.hidden = !next;
    updateControls();
  }

  async function load(append = false) {
    const id = ++revision;
    const binding = state.binding;
    reload.disabled = more.disabled = true;
    try {
      const data = await ctx.invoke('list', [search.value, append ? next : '']);
      if (id !== revision || ctx.signal.aborted || data.binding !== binding || binding !== state.binding) return;
      if (!append) known.clear();
      for (const row of data.items) known.set(row.id, row);
      next = data.next;
      if (!state.problem) feedback.textContent = '';
      drawList();
    } catch (error) {
      if (id === revision) showError(error);
    } finally {
      if (id === revision) reload.disabled = more.disabled = false;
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
      choices.clear();
      known.clear();
      list.replaceChildren();
      dirty = false;
      reload.disabled = more.disabled = false;
      return;
    }
    receipt.textContent = state.pending ? state.pending + ' 条回复待确认' : state.lastReceipt;
    recheck.hidden = !state.pending;
    meta.hidden = !state.pending && !state.lastReceipt;
    sync.textContent = state.contactSyncReady === false ? '正在同步通讯录…' : '';
    const changed = previous?.binding !== state.binding;
    const justSynced = previous?.contactSyncReady === false && state.contactSyncReady === true;
    if (changed || saved) {
      choices = new Map(state.grants.map(g => [g.id, g]));
      enabled.checked = state.send;
      dirty = false;
      if (changed) {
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
    action.disabled = save.disabled = recheck.disabled = true;
    chats.inert = true;
    feedback.textContent = '';
    try {
      render(await ctx.invoke(command, args), command === 'save');
    } catch (error) {
      showError(error);
    } finally {
      busy = false;
      chats.inert = false;
      action.disabled = recheck.disabled = reload.disabled = more.disabled = false;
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

  qr.hidden = action.hidden = note.hidden = chats.hidden = true;
  title.textContent = '正在读取微信状态…';
  enabled.onchange = () => { dirty = true; updateControls(); };
  save.onclick = () => run('save', [state.binding, [...choices.keys()], enabled.checked]);
  recheck.onclick = () => run('receipts');
  reload.onclick = () => load();
  more.onclick = () => load(true);
  search.oninput = () => {
    revision++;
    list.scrollTop = 0;
    clearTimeout(timer);
    timer = setTimeout(() => { if (state?.binding && !busy) void load(); }, 250);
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
  const choices = element('select', 'wca-search');
  choices.setAttribute('aria-label', '选择通话好友');
  const frame = element('section', 'wca-canvas');
  const note = element('p', 'wca-detail');
  const status = element('div', 'wca-status');
  status.append(title, hint);
  heading.append(status);
  const sharing = element('section', 'wca-share');
  const policy = element('section', 'wca-share');
  policy.hidden = true;
  const preview = element('img', 'wca-preview');
  preview.alt = '本次通话外发画面预览';
  frame.append(preview);
  box.append(heading, choices, controls, error, frame, sharing, note, policy);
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
    const key = JSON.stringify([s, availableCameras, showPreview]);
    error.textContent = localError || s.error || '';
    if (key === signature) return;
    signature = key;
    const old = choices.value;
    choices.replaceChildren();
    controls.replaceChildren();
    sharing.replaceChildren();
    note.textContent = '';
    choices.hidden = sharing.hidden = policy.hidden = true;
    policy.replaceChildren();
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
        if (!group || invite.voice) row.append(control(group ? '加入语音' : '接听', 'answer', [invite.id], true));
        if (group && s.conferenceVideo && invite.video) row.append(control('加入视频', 'answer', [invite.id, 'video']));
        row.append(control(group ? '忽略' : '拒绝', 'reject', [invite.id]));
        controls.append(row);
      }
    } else if (!a) {
      title.textContent = '微信通话';
      hint.textContent = '桌宠会用自己的记忆接话，能听到对方说话，也能看视频。';
      const contacts = s.peers.filter(p => p.kind !== 'group');
      choices.hidden = !contacts.length;
      for (const p of contacts) choices.add(new Option(p.name + ' · ' + p.id, p.id));
      if (contacts.some(p => p.id === old)) choices.value = old;
      const voice = control('语音通话', 'dial', () => [choices.value, 'voice'], true);
      const video = control('视频通话', 'dial', () => [choices.value, 'video']);
      const updateButtons = () => {
        const selected = contacts.find(p => p.id === choices.value);
        voice.disabled = !s.speech || s.voice === false || !selected?.voice;
        video.disabled = !s.speech || s.video === false || !selected?.video;
      };
      choices.onchange = updateButtons;
      updateButtons();
      if (contacts.length) controls.append(voice, video);
      note.textContent = s.speech ? '视频接通时先显示桌宠。桌面和摄像头仅在本次通话授权后可用。' :
        '请在「语音配置」中选择可用的识别服务。';
    } else {
      title.textContent = a.name + ' · ' + kind + '通话';
      hint.textContent = callStates[a.phase] || a.phase;
      if (a.phase === 'connected') controls.append(control(a.mute ? '恢复说话' : '静音', 'mute', [a.ref, !a.mute]));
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
        panorama.append(element('strong', '', '正在展示 · ' + names), toggle);
        const permits = element('div', 'wca-buttons');
        if (a.canShare !== false || desktop) {
          permits.append(control(desktop ? '停止共享桌面' : '允许共享桌面', 'allow', [a.ref, !desktop, a.camera]));
        }
        if (a.camera) permits.append(control('停用摄像头', 'allow', [a.ref, desktop, '']));
        else if (a.canShare === false) permits.append(element('p', 'wca-detail', '此好友或群聊未获电脑操作权限，不能共享桌面和摄像头。'));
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
        note.textContent = '获电脑授权的在场好友可确认自己请求的画面。随时可在这里停止共享，挂断后自动收回。';
      }
    }
    policy.hidden = false;
    for (const request of s.pendingChanges || []) {
      const row = element('div', 'wca-approval');
      const buttons = element('div', 'wca-buttons');
      buttons.append(control('批准', 'decision', [s.binding, request.id, true], true),
        control('拒绝', 'decision', [s.binding, request.id, false]));
      row.append(element('strong', '', request.text),
        element('small', 'wca-detail', request.target + ' · ' + new Date(request.expires).toLocaleTimeString() + ' 前有效'), buttons);
      policy.append(row);
    }
    policy.append(element('strong', '', '通话与权限'),
      element('p', 'wca-detail', '开启语音或视频后，桌宠可自行决定是否接听。'));
    if (s.reviewAdmin) policy.append(element('p', 'wca-detail wca-warning',
      '已保留原有通话开关。新版管理员权限更大，旧名单未自动沿用。如需远程管理，请在下方重新选择可信好友。'));
    const peers = element('div', 'wca-list wca-permission-list');
    const columns = [['voice', '语音'], ['video', '视频'], ['computer', '电脑操作'], ['payment', '支付'], ['admin', '管理员']];
    const header = element('div', 'wca-permissions wca-detail');
    header.append(element('span', '', '聊天'), ...columns.map(([, label]) => element('span', '', label)));
    peers.append(header);
    for (const peer of s.peers) {
      const row = element('div', 'wca-permissions');
      const names = element('span', 'wca-names');
      names.append(element('strong', '', peer.name), element('small', '', peer.id));
      row.append(names);
      for (const [field, label] of columns) {
        if (field === 'admin' && peer.kind === 'group') {
          row.append(element('span', 'wca-detail', '—'));
          continue;
        }
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.checked = Boolean(peer[field]);
        if (field !== 'admin' && peer.admin) {
          input.disabled = true;
          input.title = '管理员自动拥有，关闭管理员开关可恢复单独设置';
        } else if (field === 'admin') {
          input.disabled = typeof peer.admin !== 'boolean';
          input.title = '全部权限，含付款和任免其他管理员';
        } else if (field === 'payment') {
          input.disabled = !peer.computer;
          input.title = !peer.computer ? '请先开启电脑操作' : '仅按明确指令核验单笔付款';
        }
        input.setAttribute('aria-label', peer.name + ' · ' + label);
        input.onchange = () => void run('policy', [s.binding, s.revision, peer.id, field, input.checked]);
        row.append(input);
      }
      peers.append(row);
    }
    policy.append(peers,
      element('p', 'wca-detail', '管理员可管理整个微信账号，含查看其他聊天、收退转账、操作电脑、支付和任免管理员。仅限可信好友。'),
      element('p', 'wca-detail', '群权限只在本群生效，适用于所有成员。关闭电脑操作会同时关闭支付。'));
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
    localError = '';
    controls.inert = sharing.inert = policy.inert = true;
    if (method === 'end' || method === 'allow') clearPreview();
    try {
      const result = await ctx.invoke(method, args);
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
      controls.inert = sharing.inert = policy.inert = false;
      busy = false;
    }
  }
  async function refresh() {
    if (busy || loading) return;
    loading = true;
    try {
      const s = await ctx.invoke('state');
      if (!ctx.signal.aborted && !busy) draw(s);
    } catch (e) { error.textContent = e.message; }
    finally { loading = false; }
  }
  ctx.interval(refresh, 1250);
  ctx.interval(getPreview, 2000);
  ctx.signal.addEventListener('abort', clearPreview, { once: true });
  frame.hidden = choices.hidden = sharing.hidden = true;
  title.textContent = '正在读取通话状态…';
  return refresh();
}

export default { panels: { wechat: { mount }, calls: { mount: mountCalls }, speech: { mount: mountSpeech } } };
