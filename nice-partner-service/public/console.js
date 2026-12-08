const $ = id => document.getElementById(id);
const pages = {
  devices: ['设备', '查看连接状态，为每台语音设备指定模型服务。', '设备列表', '添加设备'],
  users: ['用户账户', '创建登录账户，在设备编辑页分配归属。用户可以为自己的设备选择角色与音色。', '账户列表', '创建账户'],
  keys: ['API 密钥', '管理模型地址、语音模式和凭据，检查每把密钥的可用性。', '密钥配置', '添加密钥'],
  pools: ['调度池', '将允许共同承担请求的密钥放入同一个池，再将设备绑定到该池。', '调度池列表', '创建调度池'],
  activity: ['运行记录', '按设备和轮次查看服务端耗时、调用结果与失败阶段。', '最近记录', '导出当前结果'],
  guide: ['接入指南', '将 Arduino 语音设备连接到局域网服务。']
};
const modeName = {live:'语音级联', realtime:'实时语音', fixture:'本地试音'};
let state = {keys:[],devices:[],pools:[],providers:[],users:[]}, diagnostics;
let csrf = '', page = '', requestSerial = 0, mutations = 0, flashTimer;
const dialog = $('dialog');
function el(tag, className, value) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (value != null) node.textContent = String(value);
  return node;
}
function button(label, fn, cls = '') {
  const b = el('button', cls, label);
  b.type = 'button';
  b.addEventListener('click', () => busy(b, fn));
  return b;
}
async function busy(control, fn) {
  if (control.disabled) return;
  control.disabled = true;
  mutations++;
  try { await fn(); }
  catch (err) { message(err.message, true); }
  finally { control.disabled = false; mutations--; }
}
function showLogin() {
  csrf = ''; requestSerial++; state = {keys:[],devices:[],providers:[],pools:[],users:[]}; diagnostics = null;
  if (dialog.open) dialog.close();
  $('console').hidden = true; $('starting').hidden = true; $('login-view').hidden = false;
  $('records').replaceChildren(); $('password').focus();
}
function message(value, error = false) {
  const box = dialog.open ? $('dialog-message') : $('console').hidden ? $('login-error') : $('flash');
  if (!box) return;
  box.textContent = value; box.hidden = false; box.dataset.error = String(error);
  box.classList.toggle('error', error);
  clearTimeout(flashTimer);
  if (box.id === 'flash' && !error) flashTimer = setTimeout(() => { box.hidden = true; }, 8000);
}
async function api(path, method = 'GET', data) {
  const headers = {};
  if (method !== 'GET' && csrf) headers['X-CSRF-Token'] = csrf;
  if (data !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch('/api/admin/' + path, {method, headers, credentials:'same-origin', cache:'no-store',signal:AbortSignal.timeout(20000),
    body:data === undefined ? undefined : JSON.stringify(data)});
  const result = await res.json();
  if (!res.ok) {
    if (res.status === 401 && path !== 'login') showLogin();
    throw new Error(result.message || '请求失败（HTTP ' + res.status + '）');
  }
  return result;
}
function formatDate(value) {
  if (value == null) return '—';
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? '—' : date.toLocaleString('zh-CN', {hour12:false});
}
function field(caption, value, options = {}) {
  const label = el('label', '', caption);
  const input = el(options.choices ? 'select' : 'input');
  if (options.choices) for (const [id, name] of options.choices) input.add(new Option(name, id));
  else input.type = options.type || 'text';
  input.value = value ?? ''; input.required = !!options.required;
  if (options.placeholder) input.placeholder = options.placeholder;
  if (options.type === 'password') input.autocomplete = 'new-password';
  if (options.type === 'number') { input.min = options.min ?? 0; input.max = options.max ?? 100; }
  label.append(input);
  return {label,input,read:() => input.value.trim()};
}
function modal(title, ...children) {
  $('dialog-title').textContent = title;
  const msg = el('p'); msg.id = 'dialog-message'; msg.hidden = true; msg.setAttribute('role','status');
  $('dialog-body').replaceChildren(...children, msg);
  if (!dialog.open) dialog.showModal();
}
$('close-dialog').onclick = () => dialog.close();
dialog.addEventListener('close', () => { if (!dialog.open) $('dialog-body').replaceChildren(); });
function formModal(title, content, onSave, submitText = '保存') {
  const f = el('form'), actions = el('div','actions'), save = el('button','primary', submitText);
  actions.append(button('取消', () => dialog.close()), save);
  f.append(...content, actions);
  f.addEventListener('submit', ev => { ev.preventDefault(); busy(save, onSave); });
  modal(title, f);
}
function confirmAction(title, detail, run) {
  formModal(title, [el('p','',detail)], run, '确认' + title.split(' · ')[0]);
}
function secretResult(title, text, help) {
  const output = el('textarea','secret-out'); output.readOnly = true; output.value = text;
  output.setAttribute('aria-label',title); output.spellcheck = false;
  modal(title, el('p','hint',help), output, button('复制', async () => {
    try { await navigator.clipboard.writeText(text); message('已复制。'); }
    catch { output.focus(); output.select(); message('已选中，可手动复制。'); }
  }));
}
async function saved(text) { if (dialog.open) dialog.close(); await refresh(); message(text); }
function named(item) {
  const node = el('div','',item.name); node.append(el('span','sub',item.id)); return node;
}
function tag(label, style) { return el('span','tag ' + (style || ''),label); }
function actions(primary, other) {
  const node = el('div','row-actions');
  if (primary) node.append(primary);
  if (other.length) {
    const menu = el('details'), contents = el('div','action-list');
    contents.append(...other); menu.append(el('summary','','更多'), contents); node.append(menu);
  }
  return node;
}
function showTable(headers, rows, empty) {
  const target = $('records'); target.replaceChildren();
  if (!rows.length) { target.append(el('div','empty',empty)); return; }
  const table = el('table'), head = table.createTHead().insertRow(), body = table.createTBody();
  for (const h of headers) { const cell = el('th','',h); cell.scope = 'col'; head.append(cell); }
  for (const row of rows) { const tr = body.insertRow(); for (const content of row) {
    const td = tr.insertCell();
    if (content instanceof Node) td.append(content); else td.textContent = content ?? '—';
  }}
  target.append(table);
}
function stats(cards) {
  $('stats').replaceChildren(...cards.map(([label,value]) => {
    const card = el('div','stat' + (typeof value === 'number' ? '' : ' text-stat'));
    card.append(el('span','',label),el('strong','',value)); return card;
  }));
}
function matches(...values) {
  const term = $('search').value.trim().toLowerCase();
  return values.some(x => String(x ?? '').toLowerCase().includes(term));
}
function keyName(id) { return state.keys.find(k => k.id === id)?.name || id || '未配置'; }
function poolName(id) { return state.pools?.find(p => p.id === id)?.name || id; }
function deviceForm(device) {
  const name = field('设备名称',device?.name,{required:true});
  const choose = [['','继承默认路由'],['fixture','本地试音'],
    ...state.keys.map(k => ['key/' + k.id, '密钥 · ' + k.name + (k.enabled ? '' : '（停用）')]),
    ...(state.pools || []).map(p => ['pool/' + p.id, '调度池 · ' + p.name])];
  const route = field('语音服务',device?.mode === 'fixture' ? 'fixture' : device?.keyId ? 'key/' + device.keyId : device?.poolId ? 'pool/' + device.poolId : '',{choices:choose});
  const owners = (state.users || []).filter(user => user.enabled || user.id === device?.ownerId);
  const owner = field('所属用户',device?.ownerId,{choices:[['','未分配'],...owners.map(user=>[user.id,accountName(user) + (user.enabled ? '' : '（已停用）')])]});
  formModal(device ? '编辑设备' : '添加设备',[name.label,route.label,owner.label,el('p','hint','分配后，所属用户即可登录用户控制台设置这台设备。选择「未分配」可清除归属。')],async () => {
    const choice = route.read();
    const result = await api(device ? 'devices/' + device.id : 'devices',device ? 'PATCH' : 'POST',
      {name:name.read(),mode:choice === 'fixture' ? 'fixture' : 'inherit',keyId:choice.startsWith('key/') ? choice.slice(4) : null,poolId:choice.startsWith('pool/') ? choice.slice(5) : null,ownerId:owner.read() || null});
    if (result.token) {
      secretResult('设备令牌',result.token,'设备 ID 为 ' + result.device.id + '。将 ID 和令牌写入设备。关闭此窗口后可通过轮换取得新令牌。');
      await refresh();
    } else await saved('设备已保存。');
  });
}
function accountName(user) {
  return user?.displayName && user.displayName !== user.username ? user.displayName + '（' + user.username + '）' : user?.username || '未分配';
}
function passwordField(label) {
  const result = field(label,'',{type:'password',required:true});
  result.input.maxLength=256;
  result.input.oninput=()=>{
    const length=Array.from(result.input.value).length;
    result.input.setCustomValidity(length<12 || length>128 ? '密码长度为 12 至 128 个字符。' : '');
  };
  return result;
}
function userForm() {
  const username=field('登录名','',{required:true});
  username.input.minLength=3; username.input.maxLength=48; username.input.autocomplete='off'; username.input.spellcheck=false;
  username.input.pattern='[A-Za-z0-9][A-Za-z0-9_.\\-]{2,47}';
  username.input.title='3 至 48 个英文字母、数字、下划线、点或短横线，以字母或数字开头。';
  const displayName=field('显示名称','');
  const password=passwordField('初始密码');
  formModal('创建用户账户',[username.label,el('p','hint',username.input.title),displayName.label,password.label,el('p','hint','密码长度为 12 至 128 个字符。')],async()=>{
    await api('users','POST',{username:username.read(),displayName:displayName.read() || username.read(),password:password.input.value});
    await saved('账户已创建。可前往设备页分配设备。');
  },'创建账户');
}
function userList() {
  const users=state.users || [];
  stats([['账户总数',users.length],['已启用',users.filter(u=>u.enabled).length],['已分配设备',state.devices.filter(d=>d.ownerId).length]]);
  const rows=users.filter(u=>matches(u.username,u.displayName)).map(user=>{
    const owned=state.devices.filter(d=>d.ownerId===user.id);
    const account=el('div','',user.displayName || user.username);account.append(el('span','sub',user.username));
    const enabledLabel=user.enabled ? '停用账户' : '启用账户';
    const reset=button('重置密码',()=>{
      const pass=passwordField('新密码');
      formModal('重置密码 · '+user.username,[pass.label,el('p','hint','请输入 12 至 128 个字符。该账户需要使用新密码重新登录。')],async()=>{
        await api('users/'+encodeURIComponent(user.id),'PATCH',{password:pass.input.value});
        await saved('用户密码已重置。');
      },'重置密码');
    });
    const toggleUser=button(enabledLabel,()=>confirmAction(enabledLabel+' · '+user.username,
      user.enabled ? '该用户将退出控制台，设备归属仍保留。' : '该用户可以重新登录控制台，管理名下设备。',async()=>{
        await api('users/'+encodeURIComponent(user.id),'PATCH',{enabled:!user.enabled});await saved('账户状态已更新。');
      }));
    return [account,tag(user.enabled?'启用':'停用',user.enabled?'live':'blocked'),owned.map(d=>d.name).join('、') || '尚未分配',formatDate(user.createdAt),actions(reset,[toggleUser])];
  });
  showTable(['账户','状态','名下设备','创建时间','操作'],rows,'没有匹配的账户。');
}
function keyForm(key) {
  const preset = id => state.providers.find(p => p.id === id);
  const initial = preset(key?.provider || state.providers[0].id);
  const name = field('配置名称',key?.name,{required:true});
  const provider = field('服务类型',initial.id,{choices:state.providers.map(p=>[p.id,p.name])});
  const url = field('服务基础 URL',key?.baseUrl || initial.baseUrl,{required:true,type:'url'});
  const secret = field('API Key', '',{type:'password',placeholder:key?.hasSecret ? '留空保留已保存的密钥' : '输入服务商提供的密钥'});
  const mode = field('语音模式','',{choices:[]});
  const languageNames = new Intl.DisplayNames(['zh-CN'],{type:'language'});
  const language = field('输入语音的语言',key?.inputLanguage || '',{choices:[['','自动识别'],
    ...state.inputLanguages.map(code=>[code,languageNames.of(code)+'（'+code+'）'])]});
  const models = Object.fromEntries(Object.entries({asrModel:'语音识别模型',chatModel:'对话模型',ttsModel:'语音合成模型',realtimeModel:'实时语音模型',voice:'合成音色'}).map(([id, caption])=>[id,field(caption,key?.[id] ?? initial[id])]));
  const advanced = el('details','details'), fields = el('div','fields');
  fields.append(...Object.values(models).map(m => m.label)); advanced.append(el('summary','','模型与音色'),fields);
  const pool = field('参与调度池',key?.poolId || '',{choices:[['','独立密钥'],...(state.pools || []).map(p=>[p.id,p.name])]});
  const priority = field('优先级（0 最高）',key?.priority ?? 50,{type:'number',max:100});
  const weight = field('权重',key?.weight ?? 1,{type:'number',min:1,max:100});
  const capacity = field('最大在途轮次（0 表示不限）',key?.maxConcurrent ?? 0,{type:'number',min:0,max:256,required:true});
  const sched = el('div','fields'); sched.append(priority.label,weight.label);
  const showScheduling = () => { sched.hidden = !pool.read(); };
  pool.input.onchange = showScheduling; showScheduling();
  function showModes(p,selected) {
    mode.input.replaceChildren(...p.modes.map(id => new Option(modeName[id] || id,id)));
    mode.input.value = p.modes.includes(selected) ? selected : p.modes[0];
    for (const [id,m] of Object.entries(models)) m.label.hidden = id !== 'voice' && (mode.input.value === 'realtime' ? id !== 'realtimeModel' : id === 'realtimeModel');
    url.input.readOnly = p.id === 'openai';
    secret.input.required = p.requiresSecret && !(key?.hasSecret && key.provider === p.id);
  }
  showModes(initial,key?.mode);
  provider.input.onchange = () => {
    const p = preset(provider.read()); url.input.value = p.baseUrl;
    for (const [id,m] of Object.entries(models)) m.input.value = p[id] ?? '';
    showModes(p);
  };
  mode.input.onchange = () => showModes(preset(provider.read()),mode.read());
  formModal(key ? '编辑密钥' : '添加密钥',[name.label,provider.label,url.label,secret.label,mode.label,language.label,advanced,pool.label,sched,capacity.label],
    async () => {
      const data = {name:name.read(),provider:provider.read(),baseUrl:url.read(),mode:mode.read(),inputLanguage:language.read() || null,poolId:pool.read() || null,priority:Number(priority.read()),weight:Number(weight.read()),maxConcurrent:Number(capacity.read())};
      for (const [id,m] of Object.entries(models)) if (m.read()) data[id] = m.read();
      if (secret.read()) data.secret = secret.read();
      await api(key ? 'keys/' + key.id : 'keys',key ? 'PATCH' : 'POST',data);
      await saved('密钥配置已保存，下一轮对话使用新配置。');
    });
}
function toggle(group,item) {
  const title = item.enabled ? '停用' : '启用';
  return button(title, () => confirmAction(title + ' · ' + item.name,
    item.enabled ? '绑定此配置的设备或请求可能中断。' : '启用后可再次接受请求。', async () => {
      await api(group + '/' + item.id,'PATCH',{enabled:!item.enabled}); await saved('已' + title + '。');
    }));
}
function remove(group,item) {
  return button('删除', () => confirmAction('删除 · ' + item.name,'删除后无法恢复此配置。',async () => {
    await api(group + '/' + item.id,'DELETE'); await saved('已删除。');
  }),'danger');
}
function deviceList() {
  stats([['设备总数',state.devices.length],['当前在线',state.devices.filter(d=>d.online).length],['已停用',state.devices.filter(d=>!d.enabled).length]]);
  const ownerLabel=d=>accountName((state.users || []).find(u=>u.id===d.ownerId));
  const rows = state.devices.filter(d=>matches(d.name,d.id,ownerLabel(d))).map(d => {
    const base = 'devices/' + d.id + '/';
    const route = d.mode === 'fixture' ? '本地试音' : d.poolId ? '池 · ' + poolName(d.poolId) : d.keyId ? keyName(d.keyId) : state.defaultPoolId ? '默认池 · ' + poolName(state.defaultPoolId) : state.defaultKeyId ? '默认 · ' + keyName(state.defaultKeyId) : '默认 · 本地试音';
    return [named(d),tag(!d.enabled ? '停用' : d.online ? '在线' : '离线', !d.enabled ? 'blocked' : d.online ? 'live' : ''),ownerLabel(d),route,formatDate(d.lastSeen),
      actions(button('编辑',()=>deviceForm(d)),[
        button('查看记录',()=>{ activityType='turns'; activityOutcome=''; activityDevice = d.id; location.hash='activity'; }),
        button('生成配对码',async()=>{const r=await api(base+'pair','POST',{}); secretResult('一次性配对码',r.code,'有效期至 ' + formatDate(r.expiresAt) + '。领取后设备需使用新令牌连接。');}),
        button('轮换令牌',()=>confirmAction('轮换令牌 · '+d.name,'已配置的旧令牌立即失效。',async()=>{const r=await api(base+'rotate','POST',{}); secretResult('新设备令牌',r.token,'设备 ID 为 ' + d.id + '。将新令牌写入设备后重新连接。'); await refresh();})),
        toggle('devices',d),remove('devices',d)])];
  });
  showTable(['设备','连接状态','所属用户','语音服务','最后在线','操作'],rows,'没有符合条件的设备。');
}
function keyList() {
  stats([['密钥配置',state.keys.length],['已启用',state.keys.filter(k=>k.enabled).length],['默认路由',state.defaultPoolId ? poolName(state.defaultPoolId) : keyName(state.defaultKeyId)]]);
  const rows = state.keys.filter(k=>matches(k.name,k.id,k.provider,k.baseUrl)).map(k => {
    const desc = el('div','',modeName[k.mode] || k.mode); desc.append(el('span','sub',k.baseUrl));
    const more = [button('查看指标',()=>modal('密钥指标 · '+k.name, keyMetrics(k))),button('测试连接', async()=>{const r=await api('keys/'+k.id+'/test','POST',{}); await refresh(); message(r.message,!r.ok);})];
    if (k.quotaBlocked) more.push(button('额度恢复后重新启用',()=>confirmAction('恢复额度调度 · '+k.name,
      '请先在供应商账户补足额度或调整项目预算。密钥将恢复调度，下次使用时验证额度。本次操作会记入配置变更。',
      async()=>{await api('keys/'+k.id+'/resume-quota','POST',{}); await saved('已解除额度暂停。');})));
    if (k.enabled && state.defaultKeyId !== k.id) more.push(button('设为默认',()=>confirmAction('设为默认 · '+k.name,'继承默认配置的设备将在下一轮使用此密钥。',async()=>{await api('keys/'+k.id+'/default','POST',{}); await saved('默认密钥已更新。');})));
    more.push(toggle('keys',k),remove('keys',k));
    const status = !k.enabled ? '停用' : k.quotaBlocked ? '额度耗尽' : k.cooldownUntil && new Date(k.cooldownUntil) > Date.now() ? '冷却中' : '启用';
    const name = named(k); if (k.id === state.defaultKeyId) name.prepend(tag('默认','live'),' ');
    const availability = el('div'); availability.append(tag(status,status === '启用' ? 'live' : 'blocked'));
    if (status === '冷却中') availability.append(el('span','sub',formatDate(k.cooldownUntil)));
    const load = el('div','',(k.inFlight ?? 0) + ' / ' + (k.maxConcurrent || '不限'));
    load.append(el('span','sub',k.poolId ? poolName(k.poolId)+' · 优先级 '+k.priority : '独立密钥'));
    return [name,desc,availability,load,k.testedAt ? (k.testOk ? '通过 · ' : '失败 · ') + formatDate(k.testedAt) : '尚未测试',actions(button('编辑',()=>keyForm(k)),more)];
  });
  showTable(['密钥','模式与地址','状态','在途 / 上限','访问测试','操作'],rows,'添加第一把密钥后，继承默认配置的设备即可使用模型服务。');
}
function pairs(items) {
  const node = el('dl','kv');
  for (const [label,value] of items) node.append(el('dt','',label),el('dd','',value ?? '—'));
  return node;
}
const policyNames = {'least-inflight':'最少在途请求',weighted:'加权轮询'};
function keyMetrics(k) {
  return pairs([['调度池',poolName(k.poolId) || '独立'],['优先级 / 权重',k.priority + ' / ' + k.weight],['在途 / 上限',(k.inFlight ?? 0) + ' / ' + (k.maxConcurrent || '不限')],
    ['成功 / 错误 / 取消',[k.successes,k.failures,k.cancellations].map(v=>v ?? 0).join(' / ')],['最近失败',k.lastFailure || '—'],['失败时间',formatDate(k.lastFailureAt)],['冷却至',formatDate(k.cooldownUntil)]]);
}
function poolForm(pool) {
  const name=field('池名称',pool?.name,{required:true});
  const policy=field('同优先级调度策略',pool?.policy || 'least-inflight',{choices:Object.entries(policyNames)});
  const cooldown=field('故障冷却秒数',pool?.cooldownSeconds ?? 60,{type:'number',required:true,min:1,max:3600});
  formModal(pool ? '编辑调度池' : '创建调度池',[name.label,policy.label,cooldown.label,el('p','hint','在密钥编辑页选择此池、优先级及权重。将可能使用同一预算和模型能力的密钥放在一起。')],async()=>{
    await api(pool ? 'pools/'+pool.id : 'pools',pool ? 'PATCH':'POST',{name:name.read(),policy:policy.read(),cooldownSeconds:Number(cooldown.read())}); await saved('调度池已保存。');
  });
}
function poolList() {
  const pools=state.pools || [], pooled=state.keys.filter(k=>k.poolId);
  stats([['调度池',pools.length],['池内密钥',pooled.length],['在途请求',pooled.reduce((a,k)=>a+(k.inFlight || 0),0)]]);
  const rows=pools.filter(p=>matches(p.name,p.id)).map(p=>{
    const members=pooled.filter(k=>k.poolId===p.id);
    const memberNames=el('div','',members.length+' 把');
    memberNames.append(el('span','sub',members.map(k=>k.name).join('、') || '请在密钥页加入成员'));
    const name=named(p); if(p.id===state.defaultPoolId) name.prepend(tag('默认','live'),' ');
    const extra=[];
    if(state.defaultPoolId!==p.id) extra.push(button('设为默认',()=>confirmAction('设为默认 · '+p.name,'继承默认配置的设备将在下一轮从此池选取密钥。',async()=>{await api('pools/'+p.id+'/default','POST',{});await saved('默认调度池已更新。');})));
    extra.push(remove('pools',p));
    return [name,policyNames[p.policy] || p.policy,memberNames,p.cooldownSeconds+' 秒',actions(button('编辑',()=>poolForm(p)),extra)];
  });
  showTable(['池名称','分配策略','成员','故障冷却','操作'],rows,'创建调度池后，在密钥编辑页加入成员，再选择使用该池的设备。');
}
let activityDevice='', activityType='turns', activityOutcome='';
async function getDiagnostics() {
  if(activityType === 'audit') return api('audit');
  return api('diagnostics' + (activityDevice ? '?deviceId='+encodeURIComponent(activityDevice) : ''));
}
const outcomes={success:'成功',error:'失败',cancelled:'取消'};
const auditActions={create:'创建',update:'更新配置',delete:'删除',default:'设为默认路由',rotate:'轮换设备令牌',pair:'签发配对码',claim:'领取配对码','resume-quota':'恢复额度调度',preferences:'修改设备对话设置'};
const resources={device:'设备',key:'API 密钥',pool:'调度池',user:'用户账户'};
const routeNames={pool:'调度池',pinned:'固定密钥',default:'默认密钥',fixture:'本地试音'};
const errorHelp={
  PoolUnavailable:'检查池中是否有已启用的成员，以及每把密钥的在途上限和冷却截止时间。',
  KeyBusy:'指定密钥已达到在途上限。查看密钥指标中的在途数及上限。',
  ProfileUnavailable:'在设备页核对绑定的密钥及其启用状态。',
  ProviderAuthenticationFailed:'上游拒绝了凭据。检查密钥是否已撤销，必要时在密钥编辑页更换。',
  ProviderPermissionDenied:'上游拒绝了该操作。核对账号、项目和对应阶段的模型权限。',
  UpstreamRateLimited:'检查密钥的供应商限流和配额，再查看调度池的冷却记录。',
  RateLimited:'检查供应商的短期请求或吞吐限额，以及该密钥的冷却时间。',
  QuotaExhausted:'上游账户额度已耗尽。在供应商处充值或调整项目预算，然后在 API 密钥的更多菜单中选择“额度恢复后重新启用”。',
  UpstreamTimeout:'按识别、对话和合成耗时定位等待的位置，再检查对应模型端点。',
  UpstreamError:'用密钥访问测试检查地址和凭据，再核对失败阶段所选模型。',
  NoSpeech:'用 VoiceStarter 的 loopback 确认麦克风能采到说话声。',
  OutputOverrun:'检查设备回放任务是否持续消费音频，并核对网络连通情况。'
};
const stages={asr:'语音识别',chat:'对话模型',tts:'语音合成',realtime:'实时语音',routing:'密钥调度',route:'密钥调度',input:'输入',capture:'录音',transport:'传输',output:'音频输出',complete:'已完成',response:'生成回复',playback:'播放'};
function milliseconds(n) { return n == null ? '—' : Math.round(n)+' ms'; }
function activityFilters() {
  const filter=$('filters');
  if (filter.childElementCount) return;
  const type=field('记录',activityType,{choices:[['turns','对话轮次'],['audit','配置变更']]});
  const device=field('设备',activityDevice,{choices:[['','全部设备'],...state.devices.map(d=>[d.id,d.name])]});
  const outcome=field('结果',activityOutcome,{choices:[['','全部结果'],...Object.entries(outcomes)]});
  type.input.onchange=()=>{activityType=type.read();filter.replaceChildren();$('search').value='';updateActivity();};
  device.input.onchange=()=>{activityDevice=device.read();updateActivity();};
  outcome.input.onchange=()=>{activityOutcome=outcome.read();activityList();};
  filter.append(type.label);
  if(activityType==='turns') filter.append(device.label,outcome.label);
}
async function updateActivity() {
  diagnostics=null; $('records').replaceChildren(); $('stats').replaceChildren();
  try {await refresh();} catch(err) {message(err.message,true);}
}
const deviceName=id=>state.devices.find(d=>d.id===id)?.name || id || '—';
function filteredRecords() {
  if(!diagnostics) return [];
  if(activityType==='audit') return (diagnostics.events || []).filter(e=>matches(e.action,auditActions[e.action],e.resource,resources[e.resource],e.id,e.at));
  return (diagnostics.turns || []).filter(t=>(!activityOutcome || activityOutcome===t.outcome) && matches(t.id,t.deviceId,deviceName(t.deviceId),t.keyId,keyName(t.keyId),t.poolId,t.stage,t.code,t.retryCode,t.previousKeyId,t.route,t.outcome));
}
function showTurn(t) {
  const info=pairs([['时间',formatDate(t.at)],['记录 ID',t.id],['设备',deviceName(t.deviceId)],['调度路径',routeNames[t.route] || t.route],
    ['使用密钥',t.keyId ? keyName(t.keyId) : '—'],['调度池',poolName(t.poolId)],['语音模式',modeName[t.mode] || t.mode],
    ['结果',outcomes[t.outcome] || t.outcome],['阶段',stages[t.stage] || t.stage],['错误代码',t.code],
    ['首次尝试',t.previousKeyId ? keyName(t.previousKeyId)+' · '+t.retryCode : '—'],['轮次耗时',milliseconds(t.durationMs)],['服务首音频',milliseconds(t.firstAudioMs)],['识别',milliseconds(t.asrMs)],['对话模型',milliseconds(t.chatMs)],['语音合成',milliseconds(t.ttsMs)],
    ['合成请求数',t.ttsRequests ?? '—'],['协商提前发送',milliseconds(t.playbackLeadMs)],['发送音频帧数',t.txFrames ?? '—'],['服务最大发包间隔',milliseconds(t.maxTxGapMs)],
    ['发包间隔超过 100 ms 的次数',t.txGapsOver100Ms ?? '—'],['播放中等待下一段 PCM 最长耗时',milliseconds(t.maxPcmWaitMs)]]);
  modal('对话轮次详情',info,el('p','hint',errorHelp[t.code] || '首音频以服务端收到提交到产生首段回复音频计时。扬声器实际发声还受网络和播放队列影响。'));
}
function activityList() {
  activityFilters(); const rows=filteredRecords(), s=diagnostics?.summary || {};
  $('turn-summary').hidden = activityType !== 'turns' || !s.total;
  if(activityType==='audit') {
    const events=diagnostics?.events || [];
    stats([['保留的变更',events.length],['涉及资源',new Set(events.map(e=>e.resource)).size],['最近变更',formatDate(events[0]?.at)]]);
    showTable(['时间','操作','资源','资源 ID'],rows.map(e=>[formatDate(e.at),auditActions[e.action] || e.action,resources[e.resource] || e.resource,e.id]),'没有匹配的配置变更。');
    return;
  }
  stats([['所选设备的轮次',s.total ?? 0],['失败轮次',s.error ?? 0],['服务首音频 P95',milliseconds(s.p95FirstAudioMs)]]);
  const turns=diagnostics?.turns || [], errors=new Map();
  for (const t of turns) if(t.outcome==='error' && t.code) errors.set(t.code,(errors.get(t.code) || 0)+1);
  const errorButtons=el('div','row-actions');
  for (const [code,count] of [...errors].sort((a,b)=>b[1]-a[1]).slice(0,5)) {
    errorButtons.append(button(code+' · '+count+' 次',()=>{
      activityOutcome='error'; $('search').value=code; $('filters').replaceChildren(); activityList();
    }));
  }
  $('summary-body').replaceChildren(pairs([
    ['成功 / 失败 / 取消',[s.success ?? 0,s.error ?? 0,s.cancelled ?? 0].join(' / ')],
    ['服务首音频均值 / P95',milliseconds(s.avgFirstAudioMs)+' / '+milliseconds(s.p95FirstAudioMs)],
    ['轮次总耗时均值 / P95',milliseconds(s.avgDurationMs)+' / '+milliseconds(s.p95DurationMs)],
    ['首音频样本数',turns.filter(t=>t.firstAudioMs!=null).length]
  ]),errorButtons);
  showTable(['时间','设备','密钥','结果','耗时','详情'],rows.map(t=>[
    formatDate(t.at), deviceName(t.deviceId), t.keyId ? keyName(t.keyId) : '—',tag(outcomes[t.outcome] || t.outcome,t.outcome==='success'?'live':t.outcome==='error'?'blocked':''),
    milliseconds(t.durationMs),button(t.code || '查看',()=>showTurn(t))
  ]),'没有匹配的轮次。设备结束对话后会生成记录。');
}
function exportActivity() {
  const records=filteredRecords();
  const url=URL.createObjectURL(new Blob([JSON.stringify({type:activityType,exportedAt:new Date().toISOString(),records},null,2)],{type:'application/json'}));
  const a=el('a');a.href=url;a.download='nice-partner-'+activityType+'-'+new Date().toISOString().slice(0,10)+'.json';a.click();
  setTimeout(()=>URL.revokeObjectURL(url),1500);
}
async function refresh() {
  if (!csrf) return;
  const serial = ++requestSerial, target = page;
  let snapshot, logs;
  try {
    [snapshot, logs] = await Promise.all([api('state'),target === 'activity' ? getDiagnostics() : null]);
  } catch (err) {
    if (serial === requestSerial && csrf) {
      $('service-dot').classList.add('stale'); $('sync-status').textContent = '同步失败，显示上次数据';
    }
    throw err;
  }
  if (serial !== requestSerial || target !== page || !csrf) return;
  state = snapshot; diagnostics = logs;
  $('service-dot').classList.remove('stale');
  $('sync-status').textContent = '上次同步 ' + new Date().toLocaleTimeString('zh-CN',{hour12:false});
  render();
}
function render() {
  if (page === 'devices') deviceList();
  if (page === 'users') userList();
  if (page === 'keys') keyList();
  if (page === 'pools') poolList();
  if (page === 'activity') activityList();
}
function navigate() {
  page = Object.hasOwn(pages, location.hash.slice(1)) ? location.hash.slice(1) : 'devices';
  const [title,desc,list,add] = pages[page];
  $('page-title').textContent = $('breadcrumb').textContent = title;
  $('page-desc').textContent = desc;
  $('search').value = ''; $('flash').hidden = true; $('list-title').textContent = list || '';
  $('filters').hidden = page !== 'activity'; $('filters').replaceChildren();
  $('turn-summary').hidden = true; $('turn-summary').open = false;
  $('listing').hidden = $('stats').hidden = page === 'guide';
  $('guide').hidden = page !== 'guide'; $('add').hidden = !add; $('add').textContent = add || '';
  $('records').replaceChildren(); $('stats').replaceChildren();
  for (const a of document.querySelectorAll('[data-route]')) {
    if (a.dataset.route === page) a.setAttribute('aria-current','page'); else a.removeAttribute('aria-current');
  }
  refresh().catch(err => message(err.message,true));
}
function enter(session) {
  csrf = session.csrfToken; $('login-view').hidden = true; $('starting').hidden = true; $('console').hidden = false; navigate();
}
$('login-form').addEventListener('submit', ev => {
  ev.preventDefault(); $('login-error').hidden = true;
  busy(ev.currentTarget.querySelector('button'), async()=>{ const result=await api('login','POST',{password:$('password').value}); $('password').value=''; enter(result); });
});
$('logout').onclick = () => busy($('logout'), async()=>{await api('logout','POST',{}); showLogin();});
$('search').oninput = render;
$('add').onclick = () => { if(page === 'devices') deviceForm(); if(page === 'users') userForm(); if(page === 'keys') keyForm(); if(page === 'pools') poolForm(); if(page === 'activity') exportActivity(); };
window.addEventListener('hashchange',()=>{ if(csrf) navigate(); });
setInterval(()=>{ if(csrf && !document.hidden && !dialog.open && !mutations && !document.querySelector('.row-actions details[open]')) refresh().catch(err => message(err.message,true)); },10000);
api('session').then(s=>s.authenticated ? enter(s) : showLogin()).catch(err=>{showLogin();message(err.message,true);});
