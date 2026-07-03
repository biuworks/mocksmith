import {
  STORAGE_KEYS,
  DEFAULT_SETTINGS,
  DNR_ID_MIN,
  uuid,
  normalizeRule,
  ruleToDnr,
  normalizeEnv,
} from './shared.js';

chrome.runtime.onInstalled.addListener(async () => {
  try {
    await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  } catch (e) {}
});
chrome.sidePanel
  .setPanelBehavior({ openPanelOnActionClick: true })
  .catch(() => {});

async function storeGet(key, fallback) {
  const data = await chrome.storage.local.get(key);
  const v = data[key];
  return v === undefined ? fallback : v;
}
async function storeSet(key, value) {
  await chrome.storage.local.set({ [key]: value });
  return value;
}

let settings = { ...DEFAULT_SETTINGS };
async function loadSettings() {
  settings = { ...DEFAULT_SETTINGS, ...(await storeGet(STORAGE_KEYS.settings, {})) };
  return settings;
}

async function getInitState() {
  await loadSettings();
  const rules = await storeGet(STORAGE_KEYS.rules, []);
  const groups = await storeGet(STORAGE_KEYS.groups, []);
  const rawEnvs = await storeGet(STORAGE_KEYS.envs, []);
  let envs = Array.isArray(rawEnvs) ? rawEnvs.map(normalizeEnv) : [];
  let currentEnv = await storeGet(STORAGE_KEYS.currentEnv, null);
  const globalEnabled = await storeGet(STORAGE_KEYS.globalEnabled, true);

  let envDirty = false;
  if (!envs.length) { envs = [{ id: uuid(), name: '默认' }]; envDirty = true; }
  if (!envs.find((e) => e.id === currentEnv)) { currentEnv = envs[0].id; envDirty = true; }
  if (envDirty) {
    await storeSet(STORAGE_KEYS.envs, envs);
    await storeSet(STORAGE_KEYS.currentEnv, currentEnv);
  }
  const rulesNorm = rules.map((r) => ({ ...r, envId: r.envId ?? null }));

  return { rules: rulesNorm, groups, envs, currentEnv, globalEnabled, settings };
}

async function saveRule(rule) {
  const rules = await storeGet(STORAGE_KEYS.rules, []);
  const nr = normalizeRule(rule);
  const idx = rules.findIndex((r) => r.id === nr.id);
  if (idx >= 0) rules[idx] = nr;
  else rules.push(nr);
  await storeSet(STORAGE_KEYS.rules, rules);
  return { rules };
}
async function deleteRule(id) {
  let rules = await storeGet(STORAGE_KEYS.rules, []);
  rules = rules.filter((r) => r.id !== id);
  await storeSet(STORAGE_KEYS.rules, rules);
  return { rules };
}
async function toggleRule(id, enabled) {
  const rules = await storeGet(STORAGE_KEYS.rules, []);
  const r = rules.find((x) => x.id === id);
  if (r) { r.enabled = !!enabled; await storeSet(STORAGE_KEYS.rules, rules); }
  return { rules };
}
async function setGlobal(enabled) {
  await storeSet(STORAGE_KEYS.globalEnabled, !!enabled);
  return { globalEnabled: !!enabled };
}
async function saveSettings(patch) {
  const next = { ...DEFAULT_SETTINGS, ...settings, ...patch };
  await storeSet(STORAGE_KEYS.settings, next);
  settings = next;
  return { settings: next };
}

async function getExistingDnrIds() {
  const rules = await chrome.declarativeNetRequest.getDynamicRules();
  return rules.map((r) => r.id);
}
async function syncDnrRules() {
  try {
    const [globalEnabled, rules, groups, currentEnv] = await Promise.all([
      storeGet(STORAGE_KEYS.globalEnabled, true),
      storeGet(STORAGE_KEYS.rules, []),
      storeGet(STORAGE_KEYS.groups, []),
      storeGet(STORAGE_KEYS.currentEnv, null),
    ]);
    const groupEnabled = (id) => !id || groups.find((g) => g.id === id)?.enabled !== false;
    const active = globalEnabled
      ? rules.filter((r) => r.enabled && groupEnabled(r.groupId) && (r.envId == null || r.envId === currentEnv))
      : [];
    const addRules = [];
    active.forEach((r, i) => {
      const dnr = ruleToDnr(r, DNR_ID_MIN + i);
      if (dnr) addRules.push(dnr);
    });
    const removeRuleIds = await getExistingDnrIds();
    await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds, addRules });
  } catch (e) {}
}

const logs = [];
const inflight = new Map();
const connectedPorts = new Set();

function broadcast(msg) {
  for (const p of connectedPorts) {
    try { p.postMessage(msg); } catch (e) {}
  }
}
function clearLogsForTab(tabId) {
  if (tabId == null) return;
  for (let i = logs.length - 1; i >= 0; i--) {
    if (logs[i].tabId === tabId) logs.splice(i, 1);
  }
  for (const [id, item] of inflight.entries()) {
    if (item?.entry?.tabId === tabId) inflight.delete(id);
  }
  broadcast({ type: 'broadcast', event: 'logsCleared', tabId });
}
function mergeLogEntry(prev, patch) {
  const next = { ...prev, ...patch };
  const patchHasError = Object.prototype.hasOwnProperty.call(patch, 'error');
  const hasResolvedSignal =
    patch.status ||
    patch.responseBody !== undefined ||
    patch.bodyOpaqued ||
    patch.mocked ||
    patch.realStatus;
  if (!patchHasError && hasResolvedSignal) delete next.error;
  return next;
}
function pushLog(entry) {
  const idx = logs.findIndex((l) => l.id === entry.id);
  if (idx >= 0) {
    logs[idx] = mergeLogEntry(logs[idx], entry);
    broadcast({ type: 'broadcast', event: 'log', entry: logs[idx] });
    return;
  }

  if (!entry.deep) {
    const t0 = entry.timestamp || entry.reqStartedAt || 0;
    const WINDOW = 3000;
    const deepIdx = logs.findIndex((l) =>
      l.deep && l.tabId === entry.tabId && l.url === entry.url && l.method === entry.method &&
      (!t0 || !l.reqStartedAt || Math.abs(l.reqStartedAt - t0) < WINDOW)
    );
    if (deepIdx >= 0) {
      if (entry.status && entry.status !== 0 && (!logs[deepIdx].status || logs[deepIdx].status === 0)) {
        logs[deepIdx].status = entry.status;
        logs[deepIdx].durationMs = entry.durationMs || logs[deepIdx].durationMs || 0;
        broadcast({ type: 'broadcast', event: 'log', entry: logs[deepIdx] });
      }
      return;
    }
  }

  logs.push(entry);
  const limit = settings.captureLimit || 200;
  while (logs.length > limit) logs.shift();
  broadcast({ type: 'broadcast', event: 'log', entry });
}
function isOwnOrSystem(url) {
  return /^chrome(-extension)?:\/\//.test(url) || /^data:/.test(url) || /^blob:/.test(url) || /^about:/.test(url);
}
function isTelemetryUrl(url) {
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase();
    const path = u.pathname;
    if ((host === 'www.google.com' || host === 'google.com') && path.startsWith('/measurement/')) return true;
    if (host === 'analytics.google.com' && path === '/g/collect') return true;
    if (host === 'www.google-analytics.com' || host === 'region1.google-analytics.com') return true;
    if (host.endsWith('.ingest.sentry.io') && /\/api\/\d+\/envelope\/?/.test(path)) return true;
    if (host === 'o4510708342849536.ingest.us.sentry.io') return true;
    return false;
  } catch {
    return false;
  }
}
function requestTypeOf(details) {
  return details.type || details.resourceType || inferResourceType(details.url);
}
function isApiCaptureType(type) {
  return ['xmlhttprequest', 'xhr', 'fetch'].includes(type || '');
}
function shouldSkipCapture(url, method, resourceType, fromDeep = false) {
  if (String(method || '').toUpperCase() === 'OPTIONS') return true;
  if (isOwnOrSystem(url) || isTelemetryUrl(url) || isStaticAssetUrl(url, method)) return true;
  if (['beacon', 'ping', 'eventsource', 'websocket', 'csp_report'].includes(resourceType || '')) return true;
  if (!fromDeep && !isApiCaptureType(resourceType)) return true;
  return false;
}
function isCapturePaused() {
  return settings.captureEnabled === false;
}

function inferResourceType(url) {
  let p = url;
  try { p = new URL(url).pathname; } catch {}
  const m = p.match(/\.([a-z0-9]+)(?:$|\?|#)/i);
  if (!m) return '';
  const ext = m[1].toLowerCase();
  if (['js', 'mjs', 'cjs'].includes(ext)) return 'script';
  if (ext === 'css') return 'stylesheet';
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'ico', 'bmp', 'avif'].includes(ext)) return 'image';
  if (['woff', 'woff2', 'ttf', 'otf', 'eot'].includes(ext)) return 'font';
  if (['mp4', 'webm', 'mp3', 'ogg', 'wav', 'm4a', 'mov'].includes(ext)) return 'media';
  if (['html', 'htm'].includes(ext)) return 'document';
  return '';
}
function isStaticAssetUrl(url, method) {
  if (method && method !== 'GET' && method !== 'HEAD') return false;
  let p = url;
  try { p = new URL(url).pathname; } catch {}
  const m = p.match(/\.([a-z0-9]+)(?:$|\?|#)/i);
  if (!m) return false;
  const ext = m[1].toLowerCase();
  return [
    'js','mjs','cjs','css','map',
    'woff','woff2','ttf','otf','eot',
    'png','jpg','jpeg','gif','webp','svg','ico','bmp','avif',
    'mp4','webm','mp3','ogg','wav','m4a','mov','flac','aac',
    'pdf','zip','gz','tar','rar','7z','wasm','bin',
  ].includes(ext);
}
function extractRequestBody(requestBody) {
  if (!requestBody) return '';
  if (requestBody.formData) {
    try {
      const obj = {};
      Object.entries(requestBody.formData).forEach(([k, v]) => { obj[k] = Array.isArray(v) && v.length === 1 ? v[0] : v; });
      return JSON.stringify(obj);
    } catch { return ''; }
  }
  if (Array.isArray(requestBody.raw) && requestBody.raw.length) {
    try {
      return requestBody.raw
        .map((part) => part.bytes ? new TextDecoder('utf-8').decode(part.bytes) : '')
        .join('');
    } catch { return ''; }
  }
  return '';
}
chrome.webRequest.onBeforeRequest.addListener((d) => {
  if (isCapturePaused()) return;
  const resourceType = requestTypeOf(d);
  if (shouldSkipCapture(d.url, d.method, resourceType)) return;
  const entry = { id: d.requestId, tabId: d.tabId, url: d.url, method: d.method, resourceType, status: 0, durationMs: 0, mocked: false, timestamp: d.timeStamp };
  if (d.requestBody) entry.requestBody = extractRequestBody(d.requestBody);
  inflight.set(d.requestId, { entry, startTime: d.timeStamp });
  pushLog(entry);
}, { urls: ['<all_urls>'] }, ['requestBody']);

chrome.webRequest.onCompleted.addListener((d) => {
  if (isCapturePaused()) {
    inflight.delete(d.requestId);
    return;
  }
  const resourceType = requestTypeOf(d);
  if (shouldSkipCapture(d.url, d.method, resourceType)) return;
  const f = inflight.get(d.requestId);
  if (f) {
    inflight.delete(d.requestId);
    pushLog({ ...f.entry, status: d.statusCode, durationMs: Math.max(0, Math.round(d.timeStamp - f.startTime)) });
  } else {
    pushLog({ id: d.requestId, tabId: d.tabId, url: d.url, method: d.method, resourceType, status: d.statusCode, durationMs: 0, mocked: false, timestamp: d.timeStamp });
  }
}, { urls: ['<all_urls>'] });

chrome.webRequest.onErrorOccurred.addListener((d) => {
  if (isCapturePaused()) {
    inflight.delete(d.requestId);
    return;
  }
  const resourceType = requestTypeOf(d);
  if (shouldSkipCapture(d.url, d.method, resourceType)) return;
  if (d.error === 'net::ERR_ABORTED') {
    inflight.delete(d.requestId);
    return;
  }
  const f = inflight.get(d.requestId);
  if (f) {
    inflight.delete(d.requestId);
    pushLog({ ...f.entry, status: 0, error: d.error, durationMs: Math.max(0, Math.round(d.timeStamp - f.startTime)) });
  } else {
    pushLog({ id: d.requestId, tabId: d.tabId, url: d.url, method: d.method, resourceType, status: 0, error: d.error, durationMs: 0, mocked: false, timestamp: d.timeStamp });
  }
}, { urls: ['<all_urls>'] });

chrome.webRequest.onResponseStarted.addListener((d) => {
  if (isCapturePaused()) return;
  const resourceType = requestTypeOf(d);
  if (shouldSkipCapture(d.url, d.method, resourceType)) return;
  if (!d.statusCode) return;
  const f = inflight.get(d.requestId);
  if (f) pushLog({ ...f.entry, status: d.statusCode });
  else pushLog({ id: d.requestId, tabId: d.tabId, url: d.url, method: d.method, resourceType, status: d.statusCode, durationMs: 0, mocked: false, timestamp: d.timeStamp });
}, { urls: ['<all_urls>'] });

const handlers = Object.create(null);
function on(type, fn) { handlers[type] = fn; }

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'mock-panel') return;
  connectedPorts.add(port);
  port.onMessage.addListener(async (msg) => {
    const { type, reqId } = msg || {};
    try {
      const handler = handlers[type];
      const result = handler ? await handler(msg, port) : null;
      port.postMessage({ type: 'response', reqId, ok: true, result });
    } catch (err) {
      port.postMessage({ type: 'response', reqId, ok: false, error: String((err && err.message) || err) });
    }
  });
  port.onDisconnect.addListener(() => connectedPorts.delete(port));
});

on('ping', async () => 'pong');
on('getInitState', getInitState);
on('saveRule', async (msg) => saveRule(msg.rule));
on('deleteRule', async (msg) => deleteRule(msg.id));
on('toggleRule', async (msg) => toggleRule(msg.id, msg.enabled));
on('setGlobal', async (msg) => setGlobal(msg.enabled));
on('saveSettings', async (msg) => saveSettings(msg.patch));
on('getLogs', async (msg) => logs.filter((l) => l.tabId === msg.tabId && !shouldSkipCapture(l.url, l.method, l.resourceType, !!l.deep)));
on('clearLogs', async () => { logs.length = 0; broadcast({ type: 'broadcast', event: 'logsCleared' }); return { ok: true }; });

on('switchEnv', async (msg) => {
  const envs = await storeGet(STORAGE_KEYS.envs, []);
  const envId = (msg.envId && envs.find((e) => e.id === msg.envId)) ? msg.envId : (envs[0] && envs[0].id);
  await storeSet(STORAGE_KEYS.currentEnv, envId || null);
  return { currentEnv: envId || null };
});
on('createEnv', async (msg) => {
  const envs = await storeGet(STORAGE_KEYS.envs, []);
  const env = normalizeEnv({ name: msg.name });
  envs.push(env);
  await storeSet(STORAGE_KEYS.envs, envs);
  return { envs, env };
});
on('deleteEnv', async (msg) => {
  let envs = (await storeGet(STORAGE_KEYS.envs, [])).filter((e) => e.id !== msg.id);
  if (!envs.length) envs = [{ id: uuid(), name: '默认' }];
  await storeSet(STORAGE_KEYS.envs, envs);
  const rules = await storeGet(STORAGE_KEYS.rules, []);
  let dirty = false;
  rules.forEach((r) => { if (r.envId === msg.id) { r.envId = null; dirty = true; } });
  if (dirty) await storeSet(STORAGE_KEYS.rules, rules);
  let currentEnv = await storeGet(STORAGE_KEYS.currentEnv, null);
  if (currentEnv === msg.id) { currentEnv = envs[0].id; await storeSet(STORAGE_KEYS.currentEnv, currentEnv); }
  return { rules, envs, currentEnv };
});
on('renameEnv', async (msg) => {
  const envs = await storeGet(STORAGE_KEYS.envs, []);
  const e = envs.find((x) => x.id === msg.id);
  if (e) { e.name = (msg.name || '环境').slice(0, 40); await storeSet(STORAGE_KEYS.envs, envs); }
  return { envs };
});
on('saveGroup', async (msg) => {
  const groups = await storeGet(STORAGE_KEYS.groups, []);
  const g = msg.group || {};
  const idx = groups.findIndex((x) => x.id === g.id);
  const ng = { id: g.id || uuid(), name: g.name || '分组', enabled: g.enabled !== false };
  if (idx >= 0) groups[idx] = ng; else groups.push(ng);
  await storeSet(STORAGE_KEYS.groups, groups);
  return { groups, group: ng };
});
on('deleteGroup', async (msg) => {
  let groups = await storeGet(STORAGE_KEYS.groups, []);
  groups = groups.filter((g) => g.id !== msg.id);
  await storeSet(STORAGE_KEYS.groups, groups);
  const rules = await storeGet(STORAGE_KEYS.rules, []);
  rules.forEach((r) => { if (r.groupId === msg.id) r.groupId = null; });
  await storeSet(STORAGE_KEYS.rules, rules);
  return { groups, rules };
});
on('moveRuleToGroup', async (msg) => {
  const rules = await storeGet(STORAGE_KEYS.rules, []);
  const r = rules.find((x) => x.id === msg.ruleId);
  if (r) { r.groupId = msg.groupId || null; await storeSet(STORAGE_KEYS.rules, rules); }
  return { rules };
});
on('toggleGroup', async (msg) => {
  const groups = await storeGet(STORAGE_KEYS.groups, []);
  const g = groups.find((x) => x.id === msg.id);
  if (g) { g.enabled = !!msg.enabled; await storeSet(STORAGE_KEYS.groups, groups); }
  return { groups };
});
async function getDeepRules() {
  const [globalEnabled, rules, groups, currentEnv] = await Promise.all([
    storeGet(STORAGE_KEYS.globalEnabled, true),
    storeGet(STORAGE_KEYS.rules, []),
    storeGet(STORAGE_KEYS.groups, []),
    storeGet(STORAGE_KEYS.currentEnv, null),
  ]);
  const groupEnabled = (id) => !id || groups.find((g) => g.id === id)?.enabled !== false;
  return globalEnabled ? rules.filter((r) => r.enabled && groupEnabled(r.groupId) && (r.envId == null || r.envId === currentEnv)) : [];
}

function canInjectDeep(url) {
  return /^https?:\/\//i.test(url || '');
}

async function injectDeepIntoTab(tabId, url) {
  if (!canInjectDeep(url)) return;
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ['deep-bridge.js'] });
    await chrome.scripting.executeScript({ target: { tabId }, files: ['deep-inject.js'], world: 'MAIN' });
  } catch (e) {}
}
async function injectDeepIntoAllTabs() {
  const tabs = await chrome.tabs.query({});
  for (const t of tabs) {
    if (t.id != null && canInjectDeep(t.url)) await injectDeepIntoTab(t.id, t.url);
  }
}
chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (info.status === 'loading') clearLogsForTab(tabId);
  if (info.status === 'complete' && tab.url) injectDeepIntoTab(tabId, tab.url);
});

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (!msg || msg.type !== 'deepMsg') return;
  const tabId = sender.tab && sender.tab.id;
  const p = msg.payload || {};
  if (p.type === 'ready') {
    getDeepRules().then((rules) => {
      if (tabId != null) chrome.tabs.sendMessage(tabId, { type: 'deepRules', rules });
    });
  } else if (p.type === 'log') {
    handleDeepLog(p.entry, tabId);
  }
});

function handleDeepLog(entry, tabId) {
  if (!entry) return;
  if (isCapturePaused()) return;
  if (entry.note && /sendBeacon/i.test(entry.note)) return;
  if (entry.sse) return;
  if (shouldSkipCapture(entry.url, entry.method, entry.resourceType, true)) return;
  const full = { ...entry, tabId: entry.tabId != null ? entry.tabId : tabId, deep: true, timestamp: entry.reqStartedAt || Date.now() };
  const limit = settings.captureLimit || 200;

  if (full.id) {
    const idIdx = logs.findIndex((l) => l.id === full.id);
    if (idIdx >= 0) {
      logs[idIdx] = mergeLogEntry(logs[idIdx], { ...full, id: logs[idIdx].id, deep: true });
      broadcast({ type: 'broadcast', event: 'log', entry: logs[idIdx] });
      return;
    }
  }

  const t0 = full.reqStartedAt || 0;
  const WINDOW = 3000;
  const wrIdx = logs.findIndex((l) =>
    !l.deep && l.tabId === full.tabId && l.url === full.url && l.method === full.method &&
    (!t0 || !l.timestamp || Math.abs(l.timestamp - t0) < WINDOW)
  );
  if (wrIdx >= 0) {
    const finalId = full.bodyOpaqued ? (full.id || logs[wrIdx].id) : logs[wrIdx].id;
    logs[wrIdx] = mergeLogEntry(logs[wrIdx], { ...full, id: finalId, deep: true });
    broadcast({ type: 'broadcast', event: 'log', entry: logs[wrIdx] });
    return;
  }

  logs.push(full);
  while (logs.length > limit) logs.shift();
  broadcast({ type: 'broadcast', event: 'log', entry: full });
}

async function broadcastDeepRules() {
  const rules = await getDeepRules();
  const tabs = await chrome.tabs.query({});
  for (const t of tabs) {
    if (t.id != null && canInjectDeep(t.url)) {
      try { await chrome.tabs.sendMessage(t.id, { type: 'deepRules', rules }); } catch (e) {}
    }
  }
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  const keys = Object.keys(changes);
  const dnrKeys = [STORAGE_KEYS.rules, STORAGE_KEYS.globalEnabled, STORAGE_KEYS.groups, STORAGE_KEYS.envs, STORAGE_KEYS.currentEnv];
  if (keys.some((k) => dnrKeys.includes(k))) {
    syncDnrRules();
    if (keys.includes(STORAGE_KEYS.rules) || keys.includes(STORAGE_KEYS.globalEnabled) || keys.includes(STORAGE_KEYS.groups) || keys.includes(STORAGE_KEYS.currentEnv)) {
      injectDeepIntoAllTabs().then(broadcastDeepRules);
    }
  }
  if (keys.includes(STORAGE_KEYS.settings)) loadSettings();
});

chrome.runtime.onInstalled.addListener(() => { loadSettings().then(injectDeepIntoAllTabs); syncDnrRules(); });
loadSettings().then(injectDeepIntoAllTabs);
syncDnrRules();
