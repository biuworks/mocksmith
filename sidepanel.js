import { matchUrl, METHODS, MATCH_TYPES, SCOPES, uuid } from './shared.js';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const DEFAULT_BODY = '{\n  "code": 0,\n  "message": "ok",\n  "data": []\n}';
const ICON_TRASH = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" width="13" height="13"><path d="M2.5 4h11M5 4V2.8c0-.5.4-.8.9-.8h4.2c.5 0 .9.3.9.8V4M4.2 4l.7 9.2c0 .5.5.9 1 .9h4.2c.5 0 1-.4 1-.9L11.8 4M6.5 7.2v4.5M9.5 7.2v4.5"/></svg>';
const ICON_SUN = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" width="15" height="15"><circle cx="8" cy="8" r="3"/><path d="M8 1.5v1.4M8 13.1v1.4M14.5 8h-1.4M2.9 8H1.5M12.6 3.4l-1 1M4.4 11.6l-1 1M12.6 12.6l-1-1M4.4 4.4l-1-1"/></svg>';
const ICON_MOON = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" width="15" height="15"><path d="M11.7 10.6A5.2 5.2 0 0 1 5.4 4.3 5.6 5.6 0 1 0 11.7 10.6z"/></svg>';
const STATUS_OPTIONS = [200, 201, 204, 301, 302, 400, 401, 403, 404, 418, 500, 502, 503].map((s) => ({
  label: String(s),
  value: s,
}));

let port = null;
let reqSeq = 0;
const pending = new Map();

function onPortMessage(msg) {
  if (!msg) return;
  if (msg.type === 'response' && pending.has(msg.reqId)) {
    const { resolve, reject } = pending.get(msg.reqId);
    pending.delete(msg.reqId);
    msg.ok ? resolve(msg.result) : reject(new Error(msg.error || 'rpc error'));
    return;
  }
  if (msg.type === 'broadcast') handleBroadcast(msg);
}

function ensurePort() {
  if (port) return port;
  try {
    port = chrome.runtime.connect({ name: 'mock-panel' });
    port.onMessage.addListener(onPortMessage);
    port.onDisconnect.addListener(() => {
      port = null; // SW 重启/休眠导致断开,清空以便下次 rpc 重连
      setTimeout(() => { if (ensurePort()) refreshAll(); }, 300);
    });
  } catch (e) { port = null; }
  return port;
}
ensurePort();

function rpc(type, payload = {}) {
  const reqId = ++reqSeq;
  return new Promise((resolve, reject) => {
    pending.set(reqId, { resolve, reject });
    const post = (p) => p.postMessage({ type, reqId, ...payload });
    try {
      const p = ensurePort();
      if (!p) throw new Error('no port');
      post(p);
    } catch (e) {
      port = null;
      try {
        const p2 = ensurePort();
        if (!p2) throw e;
        post(p2);
      } catch (e2) {
        pending.delete(reqId);
        reject(new Error('连接已断开,请重试'));
      }
    }
    setTimeout(() => {
      if (pending.has(reqId)) { pending.delete(reqId); reject(new Error('rpc timeout: ' + type)); }
    }, 8000);
  });
}

async function refreshAll() {
  try {
    state = await rpc('getInitState');
    renderRules();
    updateGlobalSub();
    renderCapture();
    if (typeof renderEnvLabel === 'function') renderEnvLabel();
  } catch (e) {}
}
let captureLogs = [];
let currentTabId = null;
let captureRenderTimer;
const CAP_METHOD_GROUPS = [
  { m: 'ALL', label: '全部', methods: [] },
  { m: 'GET', label: 'GET', methods: ['GET'] },
  { m: 'POST', label: 'POST', methods: ['POST'] },
  { m: 'OTHER', label: '其他', methods: ['PUT', 'PATCH', 'DELETE'] },
];
let capMethodSet = new Set();
function handleBroadcast(msg) {
  if (msg.event === 'log' && msg.entry) {
    if (state.settings?.captureEnabled === false) return;
    if (currentTabId != null && msg.entry.tabId === currentTabId) {
      const idx = captureLogs.findIndex((l) => l.id === msg.entry.id);
      if (idx >= 0) captureLogs[idx] = msg.entry;
      else captureLogs.push(msg.entry);
      const limit = state.settings?.captureLimit || 200;
      while (captureLogs.length > limit) captureLogs.shift();
      $('#cntCapture').textContent = captureLogs.length;
      scheduleCaptureRender();
    }
  } else if (msg.event === 'logsCleared') {
    if (msg.tabId != null && msg.tabId !== currentTabId) return;
    captureLogs = [];
    $('#cntCapture').textContent = '';
    renderCapture();
  }
}
function scheduleCaptureRender() {
  clearTimeout(captureRenderTimer);
  captureRenderTimer = setTimeout(renderCapture, 120);
}

let state = { rules: [], groups: [], envs: [], currentEnv: null, globalEnabled: true, settings: {} };
async function refreshRules() {
  const s = await rpc('getInitState');
  state = s;
  renderRules();
  updateGlobalSub();
  renderCapture();
}

let tTimer;
function toast(msg, cls = '', opt = {}) {
  const t = $('#toast');
  t.className = 'toast show ' + (cls || '');
  t.innerHTML =
    '<span class="' + (cls === 'ok' ? 'ok' : '') + '">' + (cls === 'ok' ? '✓ ' : '') + '</span>' +
    '<span>' + msg + '</span>' +
    (opt.undo ? '<button class="undo">撤销</button>' : '');
  clearTimeout(tTimer);
  tTimer = setTimeout(() => t.classList.remove('show'), 3200);
  if (opt.undo) $('.undo', t).addEventListener('click', () => { opt.undo(); t.classList.remove('show'); });
}

async function copyText(text, label) {
  const value = String(text ?? '');
  try {
    await navigator.clipboard.writeText(value);
    toast('已复制' + label, 'ok');
  } catch (e) {
    const area = document.createElement('textarea');
    area.value = value;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.left = '-9999px';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    toast(ok ? '已复制' + label : '复制失败', ok ? 'ok' : '');
  }
}

function customPrompt(title, def = '') {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    overlay.innerHTML =
      '<div class="modal">' +
      '<div class="modal-head">' + esc(title) + '</div>' +
      '<div class="modal-body"><input class="input" id="__modalInput" /></div>' +
      '<div class="modal-foot"><button class="btn ghost" id="__modalCancel">取消</button><button class="btn primary" id="__modalOk">确定</button></div>' +
      '</div>';
    $('.sp-content').appendChild(overlay);
    const input = $('#__modalInput', overlay);
    input.value = def;
    input.focus(); input.select();
    const close = (v) => { overlay.remove(); resolve(v); };
    $('#__modalOk', overlay).addEventListener('click', () => close(input.value));
    $('#__modalCancel', overlay).addEventListener('click', () => close(null));
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') close(input.value);
      if (e.key === 'Escape') close(null);
    });
    overlay.addEventListener('click', (e) => { if (e.target === overlay) close(null); });
  });
}
function customConfirm(title, message) {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    overlay.innerHTML =
      '<div class="modal">' +
      '<div class="modal-head">' + esc(title) + '</div>' +
      '<div class="modal-body"><div class="modal-msg">' + esc(message || '') + '</div></div>' +
      '<div class="modal-foot"><button class="btn ghost" id="__modalCancel">取消</button><button class="btn primary" id="__modalOk">确定</button></div>' +
      '</div>';
    $('.sp-content').appendChild(overlay);
    const ok = $('#__modalOk', overlay);
    ok.focus();
    const close = (v) => { overlay.remove(); resolve(v); };
    $('#__modalOk', overlay).addEventListener('click', () => close(true));
    $('#__modalCancel', overlay).addEventListener('click', () => close(false));
    overlay.addEventListener('click', (e) => { if (e.target === overlay) close(false); });
    const onKey = (e) => { if (e.key === 'Escape') { close(false); document.removeEventListener('keydown', onKey); } if (e.key === 'Enter') { close(true); document.removeEventListener('keydown', onKey); } };
    document.addEventListener('keydown', onKey);
  });
}

function closeAllDropdowns() { $$('.dropdown-pop').forEach((m) => m.remove()); }
document.addEventListener('click', closeAllDropdowns);
function attachDropdown(btn, options, getVal, setVal) {
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    const anchor = btn.closest('.select') || btn.parentElement;
    const wasOpen = !!$('.dropdown-pop', anchor);
    closeAllDropdowns();
    if (wasOpen) return; // 再次点击同一按钮 → 收起(toggle)
    const menu = document.createElement('div');
    menu.className = 'menu dropdown-pop open';
    menu.style.cssText = 'position:absolute;top:calc(100% + 4px);left:0;min-width:120px;z-index:60';
    options.forEach((opt) => {
      const b = document.createElement('button');
      b.textContent = opt.label;
      if (opt.value === getVal()) b.classList.add('cur');
      b.addEventListener('click', (ev) => { ev.stopPropagation(); setVal(opt.value); menu.remove(); });
      menu.appendChild(b);
    });
    anchor.style.position = 'relative';
    anchor.appendChild(menu);
  });
}

function switchView(view) {
  $$('.sp-tab').forEach((x) => x.classList.toggle('active', x.dataset.view === view));
  $$('.view').forEach((x) => x.classList.toggle('active', x.dataset.view === view));
  closeEditor();
}
$$('.sp-tab').forEach((t) => t.addEventListener('click', () => switchView(t.dataset.view)));

function setGlobalSwitch(on, subText) {
  $('#globalSwitch').classList.toggle('on', on);
  $('#globalLabel').innerHTML = on
    ? 'Mock 运行中<div class="sub">' + esc(subText) + '</div>'
    : 'Mock 已暂停<div class="sub">全部透传真实响应</div>';
}
function updateGlobalSub() {
  const mockCount = getActiveMockResponseRules().length;
  const rewriteCount = getActiveRewriteOnlyRules().length;
  const text = mockCount + ' 条返回 Mock' + (rewriteCount ? ' · ' + rewriteCount + ' 条参数透传' : '');
  setGlobalSwitch(state.globalEnabled !== false, text);
}
$('#globalSwitch').addEventListener('click', async () => {
  const on = !$('#globalSwitch').classList.contains('on');
  state.globalEnabled = on;
  updateGlobalSub();
  renderCapture();
  try { await rpc('setGlobal', { enabled: on }); } catch (e) {}
  toast(on ? 'Mock 已恢复 · 规则生效' : 'Mock 已暂停 · 透传真实响应', on ? 'ok' : '');
});

const envBtn = $('#envBtn'), envMenu = $('#envMenu');
envBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  renderEnvMenu();
  envMenu.classList.toggle('open');
  envMenu.style.top = envBtn.offsetTop + envBtn.offsetHeight + 4 + 'px';
  envMenu.style.right = '8px';
  envMenu.style.left = 'auto';
});
document.addEventListener('click', () => envMenu.classList.remove('open'));

function renderEnvMenu() {
  const envs = state.envs || [];
  const countIn = (id) => (state.rules || []).filter((r) => r.envId === id).length;
  let html = '';
  envs.forEach((e) => {
    const isCur = state.currentEnv === e.id;
    html += '<div class="env-row" data-env="' + e.id + '" style="display:flex;align-items:center;gap:2px">' +
      '<button class="env-pick" data-env="' + e.id + '"' + (isCur ? ' data-cur="1"' : '') +
        ' style="flex:1;width:auto;text-align:left;font-weight:' + (isCur ? '600' : '400') + '">' +
        esc(e.name) + ' <span class="mk">' + countIn(e.id) + ' 条</span>' +
      '</button>' +
      '<span class="mini-btn" data-env-act="rename" data-env-id="' + e.id + '" title="重命名环境">✎</span>' +
      '<span class="mini-btn" data-env-act="del" data-env-id="' + e.id + '" title="删除环境(规则转全局)">' + ICON_TRASH + '</span>' +
    '</div>';
  });
  html += '<button data-action="create-env" style="color:var(--accent-2)"><span class="mk">＋</span>新建环境</button>';
  envMenu.innerHTML = html;
  $$('#envMenu .env-pick, #envMenu .mini-btn, #envMenu [data-action="create-env"]').forEach((b) =>
    b.addEventListener('click', async (ev) => {
      ev.stopPropagation();
      envMenu.classList.remove('open');
      if (b.dataset.action === 'create-env') return createEnv();
      if (b.dataset.envAct === 'rename') return renameEnv(b.dataset.envId);
      if (b.dataset.envAct === 'del') return deleteEnvConfirm(b.dataset.envId);
      const envId = b.dataset.env;
      if (!envId) return;
      const envName = (envs.find((e) => e.id === envId) || {}).name || '环境';
      try {
        await rpc('switchEnv', { envId });
        await refreshRules();
        renderEnvLabel();
        toast('已切换环境 · ' + envName, 'ok');
      } catch (e) { toast('切换失败: ' + e.message, ''); }
    })
  );
  renderEnvLabel();
}
function renderEnvLabel() {
  const cur = (state.envs || []).find((e) => e.id === state.currentEnv);
  $('#envLabel').textContent = cur ? cur.name : '选择';
}
async function createEnv() {
  const name = await customPrompt('新建环境名称', 'env-' + ((state.envs || []).length + 1));
  if (!name || !name.trim()) return;
  try {
    await rpc('createEnv', { name: name.trim() });
    await refreshAll();
    renderEnvLabel();
    toast('已新建环境 · ' + name.trim() + '(点击可切换)', 'ok');
  } catch (e) { toast('新建失败: ' + e.message, ''); }
}
async function renameEnv(envId) {
  const cur = (state.envs || []).find((e) => e.id === envId);
  const name = await customPrompt('重命名环境', cur ? cur.name : '');
  if (!name || !name.trim()) return;
  try {
    await rpc('renameEnv', { id: envId, name: name.trim() });
    await refreshAll();
    renderEnvLabel();
    toast('已重命名', 'ok');
  } catch (e) { toast('重命名失败: ' + e.message, ''); }
}
async function deleteEnvConfirm(envId) {
  const cur = (state.envs || []).find((e) => e.id === envId);
  const ok = await customConfirm('删除环境', '删除环境「' + (cur ? cur.name : '') + '」?该环境下的规则将转为「全局」,不会被删除。');
  if (!ok) return;
  try {
    await rpc('deleteEnv', { id: envId });
    await refreshAll();
    renderEnvLabel();
    toast('已删除环境', 'ok');
  } catch (e) { toast('删除失败: ' + e.message, ''); }
}

function renderEmpty(container, ico, title, desc) {
  container.innerHTML =
    '<div class="empty"><div class="ico">' + ico + '</div><h4>' + title + '</h4><p>' + desc + '</p></div>';
}

function renderRule(r) {
  const method = r.method || 'ANY';
  const badges = [];
  if (r.envId == null) badges.push('<span class="badge b-global" title="所有环境生效">全局</span>');
  if (r.useMockResponse !== false) {
    const sc = r.response?.status ?? 200;
    const cls = sc >= 500 ? 'c5' : sc >= 400 ? 'c4' : '';
    badges.push('<span class="badge b-code ' + cls + '" title="Mock 状态码">' + sc + '</span>');
  } else {
    badges.push('<span class="badge b-passthrough">透传</span>');
  }
  if (r.response?.delay > 0)
    badges.push('<span class="badge b-delay" title="Mock 延迟">⏱' + r.response.delay + 'ms</span>');
  if (r.paramReplacements?.length)
    badges.push('<span class="badge b-param">' + r.paramReplacements.length + '参</span>');
  return (
    '<div class="rule ' + (r.enabled ? '' : 'disabled') + '" data-id="' + r.id + '" draggable="true" title="拖拽可跨组移动">' +
    '<span class="rdot ' + (r.enabled ? 'on' : '') + '" data-act="toggle" title="启停"></span>' +
    '<span class="method m-' + method + '">' + method + '</span>' +
    '<span class="rule-url">' + esc(r.url || '(空)') + '</span>' +
    '<span class="rule-badges">' + badges.join('') + '</span>' +
    '<span class="rule-actions">' +
      '<span class="mini-btn" data-act="del" title="删除">' + ICON_TRASH + '</span>' +
    '</span></div>'
  );
}

function renderGroup(g, rules) {
  const disabled = rules.filter((r) => !r.enabled).length;
  const meta = rules.length + ' 条' + (disabled ? ' · ' + disabled + ' 停用' : '');
  const bodyHtml = rules.length
    ? rules.map(renderRule).join('')
    : '<div class="group-empty" style="padding:10px 12px;font-size:11.5px;color:var(--muted)">拖拽规则到此分组</div>';
  const actions = g.id === '_orphan'
    ? ''
    : '<span class="mini-btn" data-act="rename-group" title="重命名分组">✎</span>' +
      '<span class="mini-btn" data-act="delete-group" title="删除分组(组内规则转为未分组)">' + ICON_TRASH + '</span>' +
      '<span class="group-switch ' + (g.enabled ? 'on' : '') + '" data-group-toggle title="整组启停"></span>';
  return (
    '<div class="group" data-group="' + g.id + '">' +
    '<div class="group-head">' +
      '<span class="chev">▼</span>' +
      '<span class="group-title">' + esc(g.name) + '</span>' +
      '<span class="group-meta">' + meta + '</span>' +
      actions +
    '</div>' +
    '<div class="group-body">' + bodyHtml + '</div>' +
    '</div>'
  );
}

function renderRules() {
  const box = $('#ruleList');
  const cur = state.currentEnv;
  const visible = (state.rules || []).filter((r) => r.envId == null || r.envId === cur);
  $('#cntRules').textContent = getActiveMockResponseRules().length;
  if (!visible.length) {
    renderEmpty(
      box,
      '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" width="20" height="20"><path d="M3 5h10M3 8h10M3 11h6"/></svg>',
      '当前环境还没有 Mock 规则',
      '切换到其他环境,或点「新建」建一条(可选「全局」让它在所有环境生效)。'
    );
    return;
  }
  const byGroup = {};
  const orphan = [];
  visible.forEach((r) => {
    if (r.groupId) (byGroup[r.groupId] = byGroup[r.groupId] || []).push(r);
    else orphan.push(r);
  });
  let html = '';
  state.groups.forEach((g) => {
    const rs = byGroup[g.id] || [];
    html += renderGroup(g, rs);
  });
  if (orphan.length) html += renderGroup({ id: '_orphan', name: '未分组', enabled: true }, orphan);
  box.innerHTML = html;
  bindRuleEvents();
}

function bindRuleEvents() {
  $$('.rule').forEach((row) => {
    const toggle = $('[data-act="toggle"]', row);
    if (toggle) toggle.addEventListener('click', (e) => { e.stopPropagation(); toggleRule(row.dataset.id); });
    const del = $('[data-act="del"]', row);
    if (del) del.addEventListener('click', (e) => { e.stopPropagation(); deleteRuleConfirm(row.dataset.id); });
    row.addEventListener('click', (e) => {
      if (e.target.closest('[data-act]') || e.target.closest('.rule-actions')) return;
      openEditorById(row.dataset.id);
    });
    row.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData('text/plain', row.dataset.id);
      e.dataTransfer.effectAllowed = 'move';
      row.classList.add('dragging');
    });
    row.addEventListener('dragend', () => row.classList.remove('dragging'));
  });
  $$('.group').forEach((grp) => {
    const head = $('.group-head', grp);
    if (head) head.addEventListener('click', (e) => {
      if (e.target.closest('[data-group-toggle]') || e.target.closest('[data-act]')) return;
      grp.classList.toggle('collapsed');
    });
    const ren = $('[data-act="rename-group"]', grp);
    if (ren) ren.addEventListener('click', (e) => { e.stopPropagation(); renameGroup(grp.dataset.group); });
    const delg = $('[data-act="delete-group"]', grp);
    if (delg) delg.addEventListener('click', (e) => { e.stopPropagation(); deleteGroup(grp.dataset.group); });
    const sw = $('[data-group-toggle]', grp);
    if (sw) sw.addEventListener('click', async (e) => {
      e.stopPropagation();
      const groupId = grp.dataset.group;
      if (groupId === '_orphan') return; // 未分组无整组总闸
      const on = sw.classList.toggle('on');
      try {
        await rpc('toggleGroup', { id: groupId, enabled: on }); // 切换 group.enabled,不碰单条规则
        const g = state.groups.find((x) => x.id === groupId);
        if (g) g.enabled = on;
        renderRules();
        updateGlobalSub();
        renderCapture();
        toast((on ? '已启用' : '已停用') + '整组(组内规则各自状态保留)', on ? 'ok' : '');
      } catch (err) { sw.classList.toggle('on', !on); toast('切换失败: ' + err.message, ''); }
    });
    grp.addEventListener('dragover', (e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; grp.classList.add('drag-over'); });
    grp.addEventListener('dragleave', (e) => { if (!grp.contains(e.relatedTarget)) grp.classList.remove('drag-over'); });
    grp.addEventListener('drop', async (e) => {
      e.preventDefault();
      grp.classList.remove('drag-over');
      const ruleId = e.dataTransfer.getData('text/plain');
      if (!ruleId) return;
      const groupId = grp.dataset.group === '_orphan' ? null : grp.dataset.group;
      await moveRuleToGroup(ruleId, groupId);
    });
  });
}

async function toggleRule(id) {
  const r = state.rules.find((x) => x.id === id);
  if (!r) return;
  r.enabled = !r.enabled;
  renderRules();
  updateGlobalSub();
  renderCapture();
  try { await rpc('toggleRule', { id, enabled: r.enabled }); } catch (e) {}
}
async function deleteRuleConfirm(id) {
  const r = state.rules.find((x) => x.id === id);
  if (!r) return;
  if (!(await customConfirm('删除规则', '确定删除规则「' + (r.name || r.url || '(空)') + '」?\n此操作不可撤销。'))) return;
  try {
    await rpc('deleteRule', { id });
    await refreshRules();
    toast('已删除规则', '');
  } catch (e) { toast('删除失败: ' + e.message, ''); }
}
async function renameGroup(groupId) {
  if (groupId === '_orphan') { toast('未分组不可重命名', ''); return; }
  const g = (state.groups || []).find((x) => x.id === groupId);
  const name = await customPrompt('重命名分组', g ? g.name : '');
  if (name == null || !name.trim() || (g && name === g.name)) return;
  try {
    const r = await rpc('saveGroup', { group: { id: groupId, name: name.trim() } });
    state.groups = r.groups;
    renderRules();
    toast('已重命名分组', 'ok');
  } catch (e) { toast('重命名失败: ' + e.message, ''); }
}
async function deleteGroup(groupId) {
  if (groupId === '_orphan') return;
  const g = (state.groups || []).find((x) => x.id === groupId);
  const cnt = state.rules.filter((r) => r.groupId === groupId).length;
  if (!(await customConfirm('删除分组', '删除分组「' + (g ? g.name : '') + '」?\n组内 ' + cnt + ' 条规则将转为「未分组」保留。'))) return;
  try {
    const r = await rpc('deleteGroup', { id: groupId });
    state.groups = r.groups;
    state.rules = r.rules;
    renderRules();
    updateGlobalSub();
    renderCapture();
    toast('已删除分组', 'ok');
  } catch (e) { toast('删除失败: ' + e.message, ''); }
}
async function moveRuleToGroup(ruleId, groupId) {
  const r = state.rules.find((x) => x.id === ruleId);
  if (!r || r.groupId === groupId) return;
  try {
    await rpc('moveRuleToGroup', { ruleId, groupId });
    r.groupId = groupId;
    renderRules();
    updateGlobalSub();
    renderCapture();
    const gname = groupId ? ((state.groups || []).find((g) => g.id === groupId) || {}).name || '分组' : '未分组';
    toast('已移动到 · ' + gname, 'ok');
  } catch (e) { toast('移动失败: ' + e.message, ''); }
}

const editor = { mode: 'new', id: null, method: 'GET', matchType: 'wildcard', status: 200, groupId: null, envId: null, realBody: '' };
const methodBtn = $('#methodBtn'), matchTypeBtn = $('#matchTypeBtn'), statusBtn = $('#statusBtn');

attachDropdown(methodBtn, METHODS.map((m) => ({ label: m, value: m })),
  () => editor.method,
  (v) => { editor.method = v; methodBtn.innerHTML = v + ' <span class="caret">▾</span>'; });
attachDropdown(matchTypeBtn, MATCH_TYPES.map((m) => ({ label: m, value: m })),
  () => editor.matchType,
  (v) => { editor.matchType = v; matchTypeBtn.innerHTML = v + ' <span class="caret">▾</span>'; });
attachDropdown(statusBtn, STATUS_OPTIONS,
  () => editor.status,
  (v) => { editor.status = v; statusBtn.innerHTML = v + ' <span class="caret">▾</span>'; });

function makeParamRow(p = { scope: 'query', key: '', value: '' }) {
  const row = document.createElement('div');
  row.className = 'param-row';
  row.innerHTML =
    '<span class="scope" data-scope="' + p.scope + '">' + p.scope + ' <span class="caret">▾</span></span>' +
    '<input class="input mono" placeholder="key" value="' + esc(p.key) + '" />' +
    '<input class="input mono" placeholder="value" value="' + esc(p.value) + '" />' +
    '<span class="mini-btn" data-act="del-param" title="删除">' + ICON_TRASH + '</span>';
  const scope = $('.scope', row);
  attachDropdown(scope, SCOPES.map((s) => ({ label: s, value: s })),
    () => scope.dataset.scope,
    (v) => { scope.dataset.scope = v; scope.innerHTML = v + ' <span class="caret">▾</span>'; });
  $('.mini-btn', row).addEventListener('click', () => row.remove());
  return row;
}
function renderParams(list) {
  const pl = $('#paramList');
  pl.innerHTML = '';
  (list || []).forEach((p) => pl.appendChild(makeParamRow(p)));
}
$$('[data-action="add-param"]').forEach((b) =>
  b.addEventListener('click', () => $('#paramList').appendChild(makeParamRow()))
);
$$('[data-field-toggle]').forEach((lbl) =>
  lbl.addEventListener('click', (e) => {
    if (e.target.closest('[data-action]')) return; // 点「+ 添加」不触发折叠
    const body = lbl.nextElementSibling;
    if (!body || !body.classList.contains('field-body')) return;
    const hidden = body.classList.toggle('hidden');
    const chev = lbl.querySelector('.fld-chev');
    if (chev) chev.textContent = hidden ? '▸' : '▾';
  })
);

function initMatchResult() {
  const r = $('#matchResult');
  r.classList.remove('hidden');
  r.innerHTML =
    '<input id="testUrlInput" class="input mono" style="margin-bottom:7px;width:100%" placeholder="粘贴测试 URL,如 https://localhost/api/users/1001" />' +
    '<div id="matchVerdict"><span style="color:var(--muted)">输入测试 URL,实时预览是否命中</span></div>';
  $('#testUrlInput').addEventListener('input', updateMatchResult);
  $('#testMatch').textContent = '▾ 测试匹配';
}
function updateMatchResult() {
  const verdict = $('#matchVerdict');
  if (!verdict) return;
  const rule = { url: $('#urlInput').value, matchType: editor.matchType };
  const testUrl = $('#testUrlInput')?.value.trim();
  if (!testUrl || !rule.url) {
    verdict.innerHTML = '<span style="color:var(--muted)">输入测试 URL,实时预览是否命中</span>';
    return;
  }
  const hit = matchUrl(testUrl, rule);
  verdict.innerHTML = hit
    ? '<span class="badge b-mock mk">命中</span><span class="mono">' + esc(testUrl) + '</span> 将被此规则拦截'
    : '<span class="badge b-code c4">未命中</span><span class="mono">' + esc(testUrl) + '</span> 不匹配当前规则';
}
$('#urlInput').addEventListener('input', updateMatchResult);
$('#testMatch').addEventListener('click', (e) => {
  e.preventDefault();
  const r = $('#matchResult');
  const hidden = r.classList.toggle('hidden');
  $('#testMatch').textContent = (hidden ? '▸' : '▾') + ' 测试匹配';
  if (!hidden) updateMatchResult();
});

function openEditor(rule) {
  editor.mode = rule ? 'edit' : 'new';
  editor.id = rule ? rule.id : null;
  editor.method = rule?.method || 'GET';
  editor.matchType = rule?.matchType || 'wildcard';
  editor.status = rule?.response?.status || 200;
  editor.groupId = rule?.groupId || null;
  editor.envId = rule?.envId ?? state.currentEnv ?? null;
  editor.realBody = rule?.response?.realBody ? formatBody(rule.response.realBody) : '';
  $('#edTitle').innerHTML = (rule ? '编辑规则' : '新建规则') +
    '<small>' + (rule ? '修改后保存即生效' : '规则不保存不会生效') + '</small>';
  $('#urlInput').value = rule?.url || '';
  methodBtn.innerHTML = editor.method + ' <span class="caret">▾</span>';
  matchTypeBtn.innerHTML = editor.matchType + ' <span class="caret">▾</span>';
  statusBtn.innerHTML = editor.status + ' <span class="caret">▾</span>';
  $('#mockSwitch').classList.toggle('on', rule ? rule.useMockResponse !== false : true);
  $('#delayInput').value = rule?.response?.delay || 0;
  setBody(formatBody(rule?.response?.body || DEFAULT_BODY));
  updateRealTplButton();
  renderParams(rule?.paramReplacements || []);
  initMatchResult();
  updateMatchResult();
  ensureGroupSelect();
  setGroupBtnText();
  ensureEnvSelect();
  setEnvBtnText();
  $('.editor').classList.add('active');
}
function openEditorById(id) {
  openEditor(state.rules.find((r) => r.id === id));
}
function closeEditor() { $('.editor').classList.remove('active'); }
function updateRealTplButton() {
  const btn = $('[data-tpl="real"]');
  if (!btn) return;
  btn.disabled = !editor.realBody;
  btn.title = editor.realBody ? '回填捕获到的真实响应' : '当前规则没有捕获到真实响应';
}
function collectRule() {
  const params = $$('#paramList .param-row').map((row) => {
    const ins = $$('input', row);
    return { scope: $('.scope', row).dataset.scope || 'query', key: ins[0]?.value || '', value: ins[1]?.value ?? '' };
  }).filter((p) => p.key);
  return {
    id: editor.id || undefined,
    name: $('#urlInput').value || '未命名规则',
    enabled: true,
    groupId: editor.groupId,
    envId: editor.envId,
    url: $('#urlInput').value,
    method: editor.method,
    matchType: editor.matchType,
    useMockResponse: $('#mockSwitch').classList.contains('on'),
    response: {
      status: editor.status,
      body: $('#bodyEditor').value,
      realBody: editor.realBody || '',
      delay: parseInt($('#delayInput').value, 10) || 0,
      headers: {},
    },
    paramReplacements: params,
  };
}

$('#edBack').addEventListener('click', closeEditor);
$('#edCancel').addEventListener('click', closeEditor);
$('#mockSwitch').addEventListener('click', function () { this.classList.toggle('on'); });
$('#edSave').addEventListener('click', async () => {
  const rule = collectRule();
  if (!rule.url) { toast('请填写匹配 URL', ''); return; }
  try {
    await rpc('saveRule', { rule });
    await refreshRules();
    closeEditor();
    toast(rule.useMockResponse !== false ? '规则已保存 · 返回 Mock' : '规则已保存 · 参数透传', 'ok');
  } catch (e) { toast('保存失败: ' + e.message, ''); }
});
$$('[data-action="new-rule"]').forEach((b) => b.addEventListener('click', () => openEditor(null)));
$$('[data-action="new-group"]').forEach((b) => b.addEventListener('click', async () => {
  const name = await customPrompt('新建分组', '新分组');
  if (name == null || !name.trim()) return;
  try {
    const r = await rpc('saveGroup', { group: { name: name.trim() } });
    state.groups = r.groups;
    renderRules();
    updateGlobalSub();
    toast('已新建分组 · ' + name.trim(), 'ok');
  } catch (e) { toast('新建分组失败: ' + e.message, ''); }
}));

function setBody(val) {
  $('#bodyEditor').value = val;
}

const TPL = {
  ok: '{\n  "code": 0,\n  "message": "ok",\n  "data": {}\n}',
  page: '{\n  "code": 0,\n  "data": {\n    "list": [],\n    "total": 0,\n    "page": 1\n  }\n}',
  '401': '{\n  "code": 401,\n  "message": "未授权"\n}',
  '500': '{\n  "code": 500,\n  "message": "服务端错误"\n}',
};
$$('.tpl').forEach((t) => t.addEventListener('click', () => {
  if (t.dataset.tpl === 'real') {
    if (!editor.realBody) { toast('当前规则没有真实数据', ''); return; }
    setBody(editor.realBody);
    toast('已回填真实数据', 'ok');
    return;
  }
  setBody(TPL[t.dataset.tpl]);
  toast('已插入模板 · ' + t.textContent.trim().split(' ')[0], 'ok');
}));

function pathOnly(url) {
  try { const u = new URL(url); return u.pathname + u.search; } catch { return url; }
}
function isApiType(rt) {
  return !rt || ['xmlhttprequest', 'xhr', 'fetch'].includes(rt);
}
function isNoisyCapture(l) {
  const rt = l.resourceType || '';
  if (String(l.method || '').toUpperCase() === 'OPTIONS') return true;
  if (['beacon', 'ping', 'eventsource', 'websocket', 'csp_report'].includes(rt)) return true;
  if (l.sse) return true;
  if (l.note && /sendBeacon/i.test(l.note)) return true;
  return false;
}
function isHtmlDocBody(b) {
  return typeof b === 'string' && /^\s*<(?:!doctype\s+html|html[\s>])/i.test(b);
}
function getFilteredLogs() {
  const q = ($('#capSearch')?.value || '').toLowerCase();
  return captureLogs.filter((l) => {
    if (isNoisyCapture(l)) return false;
    if (!isApiType(l.resourceType)) return false;
    if (capMethodSet.size && !capMethodSet.has(l.method)) return false;
    if (isHtmlDocBody(l.responseBody)) return false;
    if (q && !(l.url || '').toLowerCase().includes(q)) return false;
    return true;
  });
}
function resourceTypeLabel(rt) {
  if (!rt) return ''; // 无类型(API 请求无后缀,不标)
  if (['xmlhttprequest', 'xhr', 'fetch'].includes(rt)) return ''; // API 不标(主流,省空间)
  const map = { image: 'IMG', stylesheet: 'CSS', script: 'JS', font: 'FONT', media: 'MEDIA', document: 'DOC', websocket: 'WS', main_frame: 'DOC', sub_frame: 'DOC', ping: 'PING', object: 'OBJ', manifest: 'MANI', csp_report: 'CSP' };
  return map[rt] || String(rt).slice(0, 4).toUpperCase();
}
function isGroupEnabled(groupId) {
  return !groupId || (state.groups || []).find((g) => g.id === groupId)?.enabled !== false;
}
function isRuleActiveForCurrentEnv(r) {
  return !!r && r.enabled !== false && isGroupEnabled(r.groupId) && (r.envId == null || r.envId === state.currentEnv);
}
function getActiveMockRules() {
  if (state.globalEnabled === false) return [];
  return (state.rules || []).filter((r) =>
    isRuleActiveForCurrentEnv(r) &&
    (r.useMockResponse !== false || (r.paramReplacements || []).some((p) => p.key))
  );
}
function getActiveMockResponseRules() {
  return getActiveMockRules().filter((r) => r.useMockResponse !== false);
}
function getActiveRewriteOnlyRules() {
  return getActiveMockRules().filter((r) => r.useMockResponse === false);
}
function isLogMockedNow(l) {
  return getActiveMockResponseRules().some((r) => {
    if (r.method && r.method !== 'ANY' && r.method !== l.method) return false;
    return matchUrl(l.url, r);
  });
}
function withLiveMockState(l) {
  const mocked = isLogMockedNow(l);
  return { ...l, mocked, mockedAtCapture: !!l.mocked };
}
function renderReq(l) {
  const sc = l.status || 0;
  const dotCls = l.error ? 'sd-5' : sc >= 500 ? 'sd-5' : sc >= 400 ? 'sd-4' : sc >= 300 ? 'sd-3' : sc >= 200 ? 'sd-2' : 'sd-1';
  const method = l.method || '?';
  const mCls = 'm-' + (['GET', 'POST', 'PUT', 'DELETE', 'PATCH'].includes(method) ? method : 'ANY');
  const mockBadge = l.mocked ? '<span class="badge b-mock">✓mock</span>' : l.error ? '<span class="badge b-code c5">错误</span>' : '';
  const genDisabled = l.mocked ? ' disabled title="已 Mock 的请求不能再次生成规则"' : '';
  const genText = l.mocked ? '已 Mock' : (l.responseBody ? '用真实响应 mock' : '生成并启用');
  const time = l.durationMs ? l.durationMs + 'ms' : '…';
  const rtLab = resourceTypeLabel(l.resourceType);
  const rtBadge = rtLab ? '<span class="badge b-rt" title="' + (l.resourceType ? esc(l.resourceType) : '未捕获到资源类型 — 请在 chrome://extensions 重新加载扩展') + '">' + rtLab + '</span>' : '';
  return (
    '<div class="req ' + (l.mocked ? 'mocked' : '') + '" data-id="' + l.id + '">' +
    '<div class="req-head">' +
      '<span class="sd ' + dotCls + '"></span>' +
      '<span class="method ' + mCls + '">' + method + '</span>' + rtBadge +
      '<span class="req-url" title="' + esc(l.url) + '">' + esc(pathOnly(l.url)) + '</span>' +
      '<span class="req-meta"><span class="req-time">' + time + '</span>' + mockBadge + '</span>' +
    '</div>' +
    '<div class="req-detail">' +
      '<div class="kv">' +
        '<div class="kv-row"><span class="k">URL</span><span class="v">' + esc(l.url) + '</span><button class="copy-mini" data-act="copy-url" type="button">复制</button></div>' +
        '<div><span class="k">Method</span> &nbsp; <span class="v">' + method + '</span></div>' +
        '<div><span class="k">类型</span> &nbsp; <span class="v">' + esc(l.resourceType || '(未捕获)') + '</span></div>' +
        '<div><span class="k">Status</span> &nbsp; <span class="v">' + (sc ? sc + (l.mocked ? ' · Mock' : '') : '(未捕获响应)') + '</span></div>' +
        '<div><span class="k">耗时</span> &nbsp; <span class="v">' + (l.durationMs ? l.durationMs + ' ms' : '—') + '</span></div>' +
        (l.error ? '<div><span class="k">错误</span> &nbsp; <span class="v">' + esc(l.error) + '</span></div>' : '') +
      '</div>' +
      (l.responseBody
        ? '<div style="margin-top:10px"><div class="detail-title"><div class="dtl-tab active" style="display:inline-block;border-color:var(--accent);color:var(--fg)">Body</div><button class="copy-mini" data-act="copy-body" type="button">复制响应</button></div><div class="code-block" style="margin-top:6px;max-height:200px">' + esc(formatBody(l.responseBody)) + '</div></div>'
        : (l.bodyOpaqued || l.note || l.sse)
          ? '<div style="margin-top:10px"><div class="dtl-tab active" style="display:inline-block;border-color:var(--muted);color:var(--muted)">响应体</div><div style="margin-top:6px;font-size:11.5px;color:var(--muted);padding:8px 10px;border:1px dashed var(--border);border-radius:6px">' + esc(l.bodyOpaqued ? ('无法读取响应体:' + (l.bodyOpaquedReason || '跨域/CORS 受限')) : (l.note || (l.sse ? 'SSE 流式响应' : '无响应体'))) + '</div></div>'
          : '') +
      '<button class="btn primary sm" style="margin-top:10px" data-act="gen"' + genDisabled + '>' + genText + '</button>' +
    '</div></div>'
  );
}
function renderCapture() {
  const box = $('#captureList');
  const list = getFilteredLogs();
  if (!list.length) {
    renderEmpty(
      box,
      '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" width="20" height="20"><circle cx="7" cy="7" r="4.5"/><path d="m11 11 3 3"/></svg>',
      captureLogs.length ? '无匹配请求' : '等待请求',
      captureLogs.length ? '调整筛选条件。' : '在浏览器中访问页面,将实时显示请求元数据(URL / 方法 / 状态 / 耗时)。'
    );
    return;
  }
  box.innerHTML = list.slice().reverse().map((l) => renderReq(withLiveMockState(l))).join('');
  $$('.req-head').forEach((h) => h.addEventListener('click', () => h.parentElement.classList.toggle('open')));
  $$('[data-act="gen"]').forEach((b) =>
    b.addEventListener('click', () => {
      if (b.disabled) return;
      const l = captureLogs.find((x) => x.id === b.closest('.req').dataset.id);
      if (l) genRuleFromLog(withLiveMockState(l));
    })
  );
  $$('[data-act="copy-url"]').forEach((b) =>
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      const l = captureLogs.find((x) => x.id === b.closest('.req').dataset.id);
      if (l) copyText(l.url, 'URL');
    })
  );
  $$('[data-act="copy-body"]').forEach((b) =>
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      const l = captureLogs.find((x) => x.id === b.closest('.req').dataset.id);
      if (l) copyText(l.responseBody || '', '响应数据');
    })
  );
}
async function genRuleFromLog(l) {
  if (l.mocked) {
    toast('已 Mock 的请求不能重复生成规则', '');
    return;
  }
  let url = l.url;
  let realBody = formatBody(l.responseBody || DEFAULT_BODY);
  const paramReplacements = paramsFromCapture(l);
  let ruleName = l.url;
  try {
    const u = new URL(l.url);
    url = u.pathname + u.search; // 保留完整路径和查询参数,用于 exact 精准匹配
    ruleName = u.pathname;       // 规则名只用路径(不含参数),简洁可读
  } catch {}
  const rule = {
    id: uuid(),
    name: ruleName || '捕获规则',
    enabled: true,
    groupId: null,
    envId: state.currentEnv ?? null,
    method: !l.method || l.method === 'ANY' ? 'GET' : l.method,
    matchType: 'exact',
    url,
    useMockResponse: true,
    response: { status: l.status || 200, body: realBody, realBody, delay: 0, headers: {} },
    paramReplacements,
  };
  try {
    await rpc('saveRule', { rule });
    await refreshRules();
    switchView('rules'); // 先切到规则视图(此时编辑器未开,closeEditor 无害)
    openEditor(state.rules.find((r) => r.id === rule.id) || rule);
    toast(l.responseBody ? '已用真实响应生成并启用规则,已带入请求参数' : '已生成并启用规则,已带入请求参数', 'ok');
  } catch (e) {
    toast('生成规则失败: ' + e.message, '');
  }
}
$('#recBtn').addEventListener('click', async function () {
  const on = !this.classList.contains('on');
  this.classList.toggle('on', on);
  this.innerHTML = '<span class="rec-dot"></span>' + (on ? '录制中' : '已暂停');
  state.settings = { ...state.settings, captureEnabled: on };
  try { await rpc('saveSettings', { patch: { captureEnabled: on } }); } catch (e) {}
});
$('#capSearch').addEventListener('input', renderCapture);

function renderMethodPills() {
  const all = capMethodSet.size === 0;
  $('#capMethodPills').innerHTML = CAP_METHOD_GROUPS
    .map((it) => {
      const active = it.m === 'ALL' ? all : it.methods.some((m) => capMethodSet.has(m));
      return '<button class="filter-chip' + (active ? ' on' : '') + '" data-m="' + it.m + '">' + it.label + '</button>';
    })
    .join('');
}
$('#capMethodPills').addEventListener('click', (e) => {
  const btn = e.target.closest('.filter-chip');
  if (!btn) return;
  const m = btn.dataset.m;
  if (m === 'ALL') capMethodSet.clear();
  else {
    const group = CAP_METHOD_GROUPS.find((x) => x.m === m);
    const methods = group ? group.methods : [m];
    const active = methods.some((x) => capMethodSet.has(x));
    methods.forEach((x) => active ? capMethodSet.delete(x) : capMethodSet.add(x));
  }
  renderMethodPills();
  renderCapture();
});
renderMethodPills();
$('[data-action="clear-log"]').addEventListener('click', async () => {
  try { await rpc('clearLogs'); } catch (e) {}
  captureLogs = [];
  $('#cntCapture').textContent = '';
  renderCapture();
  toast('已清空日志', 'ok');
});

async function updateCurrentTab() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    currentTabId = tab?.id || null;
    if (currentTabId != null) {
      captureLogs = (await rpc('getLogs', { tabId: currentTabId })) || [];
      $('#cntCapture').textContent = captureLogs.length || '';
      renderCapture();
    }
  } catch (e) {}
}
chrome.tabs.onActivated.addListener(updateCurrentTab);

function ensureGroupSelect() {
  if ($('#groupBtn')) return;
  const wrap = document.createElement('div');
  wrap.className = 'form-row';
  wrap.innerHTML =
    '<label class="form-label">分组</label>' +
    '<div class="select"><button id="groupBtn">无分组 <span class="caret">▾</span></button></div>';
  $('#urlInput').closest('.form-row').after(wrap);
  $('#groupBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    const anchor = $('#groupBtn').closest('.select');
    const wasOpen = !!$('.dropdown-pop', anchor);
    closeAllDropdowns();
    if (wasOpen) return; // 再次点击 → 收起
    const menu = document.createElement('div');
    menu.className = 'menu dropdown-pop open';
    menu.style.cssText = 'position:absolute;top:calc(100% + 4px);left:0;min-width:140px;z-index:60';
    const opts = [{ label: '无分组', value: '' }];
    (state.groups || []).forEach((g) => opts.push({ label: g.name, value: g.id }));
    opts.forEach((opt) => {
      const b = document.createElement('button');
      b.textContent = opt.label;
      if (opt.value === (editor.groupId || '')) b.classList.add('cur');
      b.addEventListener('click', (ev) => {
        ev.stopPropagation();
        menu.remove();
        editor.groupId = opt.value || null;
        setGroupBtnText();
      });
      menu.appendChild(b);
    });
    $('#groupBtn').closest('.select').appendChild(menu);
  });
}
function setGroupBtnText() {
  const g = (state.groups || []).find((x) => x.id === editor.groupId);
  $('#groupBtn').innerHTML = (g ? g.name : '无分组') + ' <span class="caret">▾</span>';
}

function ensureEnvSelect() {
  if ($('#envSelectBtn')) return;
  const wrap = document.createElement('div');
  wrap.className = 'form-row';
  wrap.innerHTML =
    '<label class="form-label">环境</label>' +
    '<div class="select"><button id="envSelectBtn">全局(所有环境) <span class="caret">▾</span></button></div>';
  const groupRow = $('#groupBtn') ? $('#groupBtn').closest('.form-row') : null;
  (groupRow || $('#urlInput').closest('.form-row')).after(wrap);
  $('#envSelectBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    const anchor = $('#envSelectBtn').closest('.select');
    const wasOpen = !!$('.dropdown-pop', anchor);
    closeAllDropdowns();
    if (wasOpen) return; // 再次点击 → 收起
    const menu = document.createElement('div');
    menu.className = 'menu dropdown-pop open';
    menu.style.cssText = 'position:absolute;top:calc(100% + 4px);left:0;min-width:150px;z-index:60';
    const opts = [{ label: '全局(所有环境)', value: '' }];
    (state.envs || []).forEach((ev) => opts.push({ label: ev.name, value: ev.id }));
    opts.forEach((opt) => {
      const b = document.createElement('button');
      b.textContent = opt.label;
      if (opt.value === (editor.envId || '')) b.classList.add('cur');
      b.addEventListener('click', (ev2) => {
        ev2.stopPropagation();
        menu.remove();
        editor.envId = opt.value || null;
        setEnvBtnText();
      });
      menu.appendChild(b);
    });
    $('#envSelectBtn').closest('.select').appendChild(menu);
  });
}
function setEnvBtnText() {
  const e = (state.envs || []).find((x) => x.id === editor.envId);
  $('#envSelectBtn').innerHTML = (e ? e.name : '全局(所有环境)') + ' <span class="caret">▾</span>';
}

function tryParseJsonText(text) {
  if (typeof text !== 'string') return null;
  const s = text.trim();
  if (!s) return null;
  const first = s[0];
  if (!['{', '[', '"'].includes(first)) return null;
  try { return JSON.parse(s); } catch { return null; }
}
function normalizeJsonValue(value, depth = 0) {
  if (depth > 4) return value;
  if (typeof value === 'string') {
    const parsed = tryParseJsonText(value);
    return parsed == null ? value : normalizeJsonValue(parsed, depth + 1);
  }
  if (Array.isArray(value)) return value.map((item) => normalizeJsonValue(item, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    Object.entries(value).forEach(([k, v]) => { out[k] = normalizeJsonValue(v, depth + 1); });
    return out;
  }
  return value;
}
function formatBody(text) {
  if (!text) return '';
  const parsed = tryParseJsonText(text);
  if (parsed == null) return text;
  return JSON.stringify(normalizeJsonValue(parsed), null, 2);
}
function stringifyParamValue(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value);
}
function flattenBodyParams(value, prefix = '', out = []) {
  if (out.length >= 80) return out;
  if (Array.isArray(value)) {
    value.forEach((item, i) => flattenBodyParams(item, prefix ? prefix + '.' + i : String(i), out));
    return out;
  }
  if (value && typeof value === 'object') {
    Object.entries(value).forEach(([k, v]) => flattenBodyParams(v, prefix ? prefix + '.' + k : k, out));
    return out;
  }
  if (prefix) out.push({ scope: 'body', key: prefix, value: stringifyParamValue(value) });
  return out;
}
function paramsFromCapture(l) {
  const params = [];
  try {
    const u = new URL(l.url);
    u.searchParams.forEach((value, key) => params.push({ scope: 'query', key, value }));
  } catch {}
  const body = (l.requestBody || '').trim();
  if (body) {
    const parsed = tryParseJsonText(body);
    if (parsed != null) {
      flattenBodyParams(parsed, '', params);
    } else if (body.includes('=')) {
      try {
        const usp = new URLSearchParams(body);
        usp.forEach((value, key) => { if (key) params.push({ scope: 'body', key, value }); });
      } catch {}
    }
  }
  const seen = new Set();
  return params.filter((p) => {
    const id = p.scope + ':' + p.key;
    if (!p.key || seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

$('#ruleSearch').addEventListener('input', (e) => {
  const q = e.target.value.toLowerCase();
  $$('.rule').forEach((row) => {
    const url = $('.rule-url', row)?.textContent.toLowerCase() || '';
    row.style.display = !q || url.includes(q) ? '' : 'none';
  });
});

function applyTheme(theme) {
  const resolved = theme === 'light' ? 'light' : 'dark';
  document.documentElement.dataset.theme = resolved;
  const btn = $('#themeToggle');
  if (btn) {
    btn.innerHTML = resolved === 'light' ? ICON_MOON : ICON_SUN;
    btn.title = resolved === 'light' ? '切换深色主题' : '切换浅色主题';
  }
}
function initPanelPrefs() {
  const s = state.settings || {};
  $$('#capLimitSeg button').forEach((b) => {
    b.classList.toggle('on', Number(b.dataset.v) === (s.captureLimit || 200));
    b.addEventListener('click', async () => {
      $$('#capLimitSeg button').forEach((x) => x.classList.toggle('on', x === b));
      const v = Number(b.dataset.v);
      await rpc('saveSettings', { patch: { captureLimit: v } });
      state.settings = { ...state.settings, captureLimit: v };
      toast('日志上限 · ' + v, 'ok');
    });
  });
  applyTheme(s.theme === 'light' ? 'light' : 'dark');
  const themeToggle = $('#themeToggle');
  if (themeToggle) {
    themeToggle.addEventListener('click', async () => {
      const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
      applyTheme(next);
      state.settings = { ...state.settings, theme: next };
      try {
        await rpc('saveSettings', { patch: { theme: next } });
        toast(next === 'light' ? '已切换浅色主题' : '已切换深色主题', 'ok');
      } catch (e) {
        toast('主题保存失败: ' + e.message, '');
      }
    });
  }
}

async function boot() {
  try {
    state = await rpc('getInitState');
  } catch (e) {}
  renderRules();
  updateGlobalSub();
  const capOn = state.settings?.captureEnabled !== false;
  $('#recBtn').classList.toggle('on', capOn);
  $('#recBtn').innerHTML = '<span class="rec-dot"></span>' + (capOn ? '录制中' : '已暂停');
  renderCapture();
  updateCurrentTab();
  renderEnvLabel();
  initPanelPrefs();
}
boot();
