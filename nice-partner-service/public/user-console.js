const get = id => document.getElementById(id);
const drafts = new Map();
let csrf = '', generation = 0, request = 0, selectedId = '', devices = [], editorSignature = '';
let saving = false, synced = false;

function clearDevices() {
  get('owned-devices').replaceChildren(); get('user-voice').replaceChildren();
  get('role-prompt').value=''; get('default-role').checked=true; get('custom-role').hidden=true;
  for (const id of ['device-count','device-title','device-id','editor-status','last-seen','role-count','draft-status']) get(id).textContent='';
}
function notice(text, error = false) {
  const box = get(csrf ? 'user-notice' : 'user-login-error');
  box.hidden = !text;
  box.textContent = text;
  box.classList.toggle('error',error);
}
function loginView(reason = '') {
  ++generation; ++request; csrf = ''; selectedId = ''; devices = []; drafts.clear(); editorSignature = ''; synced = false;
  resetMemory();
  clearDevices(); get('user-identity').textContent = ''; get('user-identity').removeAttribute('title');
  get('user-password').value = ''; get('user-notice').hidden = true;
  get('user-workspace').hidden = true; get('user-starting').hidden = true; get('user-login').hidden = false;
  notice(reason,!!reason); get('username').focus();
}
async function api(path, method = 'GET', data) {
  const headers = {};
  if (data !== undefined) headers['Content-Type'] = 'application/json';
  if (method !== 'GET' && csrf) headers['X-CSRF-Token'] = csrf;
  const session = generation;
  const response = await fetch('/api/user/' + path,{method,headers,cache:'no-store',credentials:'same-origin',
    signal:AbortSignal.timeout(20000),body:data === undefined ? undefined : JSON.stringify(data)});
  const result = await response.json();
  if (!response.ok) {
    if (response.status === 401 && path !== 'login' && session === generation) {
      loginView('登录已失效，请重新登录。'); throw new Error('登录已失效，请重新登录。');
    }
    const error=new Error(result.message || '请求失败，请重试。');
    error.status=response.status; throw error;
  }
  return result;
}
function device() { return devices.find(d=>d.id === selectedId); }
function status(d) {
  if (!d.enabled) return ['已停用','blocked'];
  return d.online ? ['在线','live'] : ['离线',''];
}
function setTag(node,d) {
  const [label,kind] = status(d); node.className = 'tag ' + kind; node.textContent = label;
}
function renderList() {
  get('device-count').textContent = devices.length + ' 台';
  const focusedId = document.activeElement?.dataset.device;
  const buttons = devices.map(d=>{
    const btn=document.createElement('button'); btn.type='button'; btn.className='device-option'; btn.dataset.device=d.id;
    btn.setAttribute('aria-pressed',String(selectedId === d.id)); btn.disabled=saving;
    const texts=document.createElement('span'), title=document.createElement('strong'), id=document.createElement('small'), tag=document.createElement('span');
    title.textContent=d.name; id.className='sub'; id.textContent=d.id; texts.append(title,id);
    setTag(tag,d);btn.append(texts,tag);
    btn.onclick=()=>{selectedId=d.id;notice('');render();};
    return btn;
  });
  get('owned-devices').replaceChildren(...buttons);
  if (focusedId) buttons.find(b=>b.dataset.device===focusedId)?.focus({preventScroll:true});
}
function fromDevice(d) {
  return {inherit:!d.rolePrompt,rolePrompt:d.rolePrompt || '',voice:d.voice || ''};
}
function applyForm(d) {
  const draft=drafts.get(d.id) ?? fromDevice(d);
  const choices=d.voiceOptions || [];
  get('voice-hint').hidden=choices.length>0;
  const signature=JSON.stringify([d.id,d.rolePrompt,d.voice,choices]);
  if (signature !== editorSignature) {
    get('default-role').checked=draft.inherit; get('role-prompt').value=draft.rolePrompt;
    const select=get('user-voice'); select.replaceChildren(new Option('继承默认音色',''));
    for (const value of choices) if (value && ![...select.options].some(o=>o.value===value)) select.add(new Option(value,value));
    if (draft.voice && !choices.includes(draft.voice)) select.add(new Option(draft.voice+'（当前服务未列出）',draft.voice));
    select.value=draft.voice; editorSignature=signature;
  }
  updateFields(d);
}
function readDraft() {
  return {inherit:get('default-role').checked,rolePrompt:get('role-prompt').value,voice:get('user-voice').value};
}
function changed(d,draft) {
  return draft.inherit !== !d.rolePrompt || (!draft.inherit && draft.rolePrompt.trim() !== (d.rolePrompt || '')) ||
    draft.voice !== (d.voice || '');
}
function updateFields(d) {
  const draft=readDraft(), length=Array.from(draft.rolePrompt).length, dirty=changed(d,draft);
  get('custom-role').hidden=draft.inherit; get('role-prompt').disabled=draft.inherit || saving;
  get('role-prompt').required=!draft.inherit;
  get('role-prompt').setCustomValidity(draft.inherit ? '' : length>1200 ? '角色提示词最多 1200 个字符。' : !draft.rolePrompt.trim() ? '请输入角色提示词，或选择使用默认角色。' : '');
  get('role-count').textContent=length + ' / 1200 个字符';
  get('default-role').disabled=saving; get('user-voice').disabled=saving;
  get('draft-status').textContent=saving ? '正在保存…' : dirty ? '有未保存的修改' : '设置已同步';
  get('save-settings').disabled=saving || !dirty;
}
function render() {
  const d=device();
  get('user-refresh').disabled=saving;
  get('no-devices').hidden=!!d || !synced; get('user-devices').hidden=!d;
  if (!d) {clearDevices(); return;}
  renderList(); get('device-title').textContent=d.name; get('device-id').textContent=d.id; setTag(get('editor-status'),d);
  const seen=d.lastSeen ? new Date(d.lastSeen) : null;
  get('last-seen').textContent=seen && !Number.isNaN(seen.valueOf()) ? '最后连接 '+seen.toLocaleString('zh-CN',{hour12:false}) : '尚无连接记录';
  applyForm(d);
}
async function refresh() {
  if (!csrf) return;
  const revision=++request, session=generation;
  const data=await api('state');
  if (revision!==request || session!==generation || !csrf) return;
  devices=data.devices; synced=true;
  for (const id of drafts.keys()) if (!devices.some(d=>d.id===id)) drafts.delete(id);
  if (!device()) {selectedId=devices[0]?.id || '';editorSignature='';}
  get('user-identity').textContent=data.user.displayName || data.user.username;
  get('user-identity').title=data.user.username; render();
}
async function enter(session) {
  ++generation; csrf=session.csrfToken; get('user-login').hidden=true; get('user-starting').hidden=true;
  get('user-workspace').hidden=false; get('user-devices').hidden=true; get('no-devices').hidden=true;
  get('user-identity').textContent=session.user.displayName || session.user.username; notice('');
  await Promise.all([refresh(),refreshMemory()]);
}
async function act(control,operation) {
  if (control.disabled) return;
  control.disabled=true;
  try {await operation();} catch(error) {notice(error.message,true);}
  finally {control.disabled=false;}
}
get('user-login-form').onsubmit=e=>{
  e.preventDefault(); const control=e.currentTarget.querySelector('button');
  act(control,async()=>{notice('');const result=await api('login','POST',{username:get('username').value.trim(),password:get('user-password').value});
    get('user-password').value=''; await enter(result);});
};
get('user-logout').onclick=()=>act(get('user-logout'),async()=>{await api('logout','POST',{});loginView();});
get('user-refresh').onclick=()=>act(get('user-refresh'),async()=>{await Promise.all([refresh(),refreshMemory()]);notice('已刷新。');});
function edit() {
  const d=device(); if (!d) return;
  const draft=readDraft(); if (changed(d,draft)) drafts.set(d.id,draft); else drafts.delete(d.id);
  notice(''); updateFields(d);
}
get('default-role').onchange=edit; get('role-prompt').oninput=edit; get('user-voice').onchange=edit;
get('device-form').onsubmit=async event=>{
  event.preventDefault(); const d=device(); if (!d || saving) return;
  const draft=readDraft(); if (!changed(d,draft)) return;
  const patch={}; const role=draft.inherit ? '' : draft.rolePrompt.trim();
  if (role!==(d.rolePrompt || '')) patch.rolePrompt=role;
  if (draft.voice!==(d.voice || '')) patch.voice=draft.voice || null;
  const session=generation; ++request; saving=true; get('user-refresh').disabled=true;renderList();updateFields(d);notice('');
  try {
    const result=await api('devices/'+encodeURIComponent(d.id),'PATCH',patch);
    if (session!==generation) return;
    ++request;drafts.delete(d.id);devices=devices.map(item=>item.id===d.id ? result.device : item);editorSignature='';
    notice('已保存「'+result.device.name+'」的设置，将从下一轮对话起生效。');
  } catch(error) {
    if (error.status===404 && session===generation) {
      drafts.delete(d.id); devices=devices.filter(item=>item.id!==d.id);
      selectedId=devices[0]?.id || ''; editorSignature=''; render();
      try {await refresh();} catch(refreshError) {notice(refreshError.message,true);return;}
      notice('这台设备已移除或已转交其他用户。设备列表已更新。',true);
    } else {notice(error.message,true);}
  }
  finally {saving=false;if (session===generation) render();}
};
let memories=null, editingMemory=null, memoryRequest=0, memoryBusy=false;
function clearMemoryForm() {
  editingMemory=null; get('memory-form').reset();
  get('memory-save').textContent='添加记忆'; get('memory-cancel').hidden=true;
}
function resetMemory() {
  ++memoryRequest; memories=null; memoryBusy=false; clearMemoryForm();
  get('memory-enabled').checked=false; get('memory-list').replaceChildren();
  get('memory-count').textContent=''; get('memory-status').textContent=''; get('personal-memory').hidden=true;
}
function showMemory() {
  if (!memories) return;
  get('personal-memory').hidden=false;
  get('memory-count').textContent=memories.items.length+' / 32';
  get('memory-enabled').checked=memories.enabled;
  const rows=memories.items.map(item=>{
    const row=document.createElement('li'), text=document.createElement('span');
    text.textContent=item.label+' · '+item.value;
    const edit=document.createElement('button'), remove=document.createElement('button');
    edit.type=remove.type='button';edit.textContent='编辑';remove.textContent='删除';
    edit.onclick=()=>{
      editingMemory=item.id; get('memory-label').value=item.label; get('memory-value').value=item.value;
      get('memory-save').textContent='保存修改';get('memory-cancel').hidden=false;get('memory-value').focus();
    };
    remove.onclick=()=>{if (window.confirm('删除「'+item.label+'」这条长期记忆？'))
      changeMemory('memory/'+item.id,'DELETE',undefined,'已删除。',editingMemory===item.id);};
    row.append(text,edit,remove); return row;
  });
  get('memory-list').replaceChildren(...rows);
  for (const control of get('personal-memory').querySelectorAll('input,button')) control.disabled=memoryBusy;
}
async function refreshMemory() {
  if (memoryBusy) return;
  const revision=++memoryRequest, session=generation;
  let result;
  try { result=await api('memory'); }
  catch (error) {
    if (session!==generation || revision!==memoryRequest) return;
    get('personal-memory').hidden=false;
    get('memory-status').textContent=error.message;
    for (const control of get('personal-memory').querySelectorAll('input,button')) control.disabled=true;
    memories=null;
    return;
  }
  if (session!==generation || revision!==memoryRequest) return;
  if (memories && JSON.stringify(result)===JSON.stringify(memories)) return;
  if (!memories) get('memory-status').textContent='';
  memories=result; showMemory();
}
async function changeMemory(path,method,data,message,clear=false) {
  if (memoryBusy) return;
  const session=generation;
  ++memoryRequest;memoryBusy=true;showMemory();
  try {
    const result=await api(path,method,data);
    if (session!==generation) return;
    memories=result;
    if (clear) clearMemoryForm();
    get('memory-status').textContent=message;
  } catch(error) {
    if (session===generation) get('memory-status').textContent=error.message;
  } finally {
    if (session===generation) {memoryBusy=false;showMemory();}
  }
}
get('memory-cancel').onclick=clearMemoryForm;
get('memory-enabled').onchange=e=>changeMemory('memory/settings','PATCH',{enabled:e.target.checked},e.target.checked?'长期记忆已开启。':'已暂停，现有条目已保留。');
get('memory-form').onsubmit=e=>{
  e.preventDefault();
  changeMemory(editingMemory?'memory/'+editingMemory:'memory',editingMemory?'PATCH':'POST',
    {label:get('memory-label').value.trim(),value:get('memory-value').value.trim()},'已保存。',true);
};
setInterval(()=>{if (csrf && !saving && !document.hidden) Promise.all([refresh(),refreshMemory()]).catch(e=>notice(e.message,true));},10000);
api('session').then(result=>result.authenticated ? enter(result) : loginView()).catch(e=>{if (!csrf) loginView(e.message);else notice(e.message,true);});
