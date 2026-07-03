export const STORAGE_KEYS = {
  rules: 'mockapi.rules',
  groups: 'mockapi.groups',
  envs: 'mockapi.envs',
  currentEnv: 'mockapi.currentEnv',
  globalEnabled: 'mockapi.globalEnabled',
  settings: 'mockapi.settings',
};

export const METHODS = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'ANY'];
export const MATCH_TYPES = ['wildcard', 'regex', 'exact'];
export const SCOPES = ['query', 'body'];

export const DEFAULT_SETTINGS = {
  captureLimit: 200,
  theme: 'dark', // dark | light
  captureEnabled: true,
};

export const DNR_ID_MIN = 1000000;

export function uuid() {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

export function normalizeParam(p) {
  return {
    id: p.id || uuid(),
    scope: p.scope === 'body' ? 'body' : 'query',
    key: p.key || '',
    value: p.value ?? '',
  };
}

export function normalizeRule(partial = {}) {
  const r = partial || {};
  const resp = r.response || {};
  return {
    id: r.id || uuid(),
    name: r.name || r.url || '未命名规则',
    enabled: r.enabled !== false,
    groupId: r.groupId ?? null,
    envId: r.envId ?? null,
    url: r.url || '',
    method: METHODS.includes(r.method) ? r.method : 'GET',
    matchType: MATCH_TYPES.includes(r.matchType) ? r.matchType : 'wildcard',
    useMockResponse: r.useMockResponse !== false,
    response: {
      status: typeof resp.status === 'number' ? resp.status : 200,
      body: resp.body ?? '',
      realBody: resp.realBody ?? '',
      delay: resp.delay ?? 0,
      headers: resp.headers || {},
    },
    paramReplacements: Array.isArray(r.paramReplacements)
      ? r.paramReplacements.map(normalizeParam)
      : [],
    priority: r.priority ?? 100,
    createdAt: r.createdAt || Date.now(),
  };
}

export function normalizeEnv(e = {}) {
  const env = e || {};
  return { id: env.id || uuid(), name: env.name || '环境' };
}

export function wildcardToRegex(pat) {
  const escaped = pat.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp('^' + escaped + '$');
}

function pathOf(url) {
  try {
    const u = new URL(url, 'http://mock.local');
    return u.pathname + u.search;
  } catch {
    return url;
  }
}

export function matchUrl(url, rule) {
  const pat = rule.url;
  if (!pat) return false;
  const path = pathOf(url);
  const targets = /:\/\//.test(pat) ? [url, path] : [path, url];
  try {
    if (rule.matchType === 'regex') return targets.some((target) => new RegExp(pat).test(target));
    if (rule.matchType === 'exact') {
      return targets.some((target) => target === pat || target.split('?')[0] === pat);
    }
    return targets.some((target) => wildcardToRegex(pat).test(target));
  } catch {
    return false;
  }
}

export function matchRule(url, method, rule) {
  if (!rule.enabled) return false;
  if (rule.method && rule.method !== 'ANY' && rule.method !== method) return false;
  return matchUrl(url, rule);
}

function buildDnrAction(rule) {
  const queryParams = (rule.paramReplacements || []).filter((p) => p.scope === 'query' && p.key);
  if (rule.useMockResponse !== false) {
    return null;
  }
  if (queryParams.length) {
    return {
      type: 'redirect',
      redirect: {
        transform: {
          queryTransform: {
            addOrReplaceParams: queryParams.map((p) => ({ key: p.key, value: String(p.value ?? ''), replaceOnly: false })),
          },
        },
      },
    };
  }
  return null;
}

export function ruleToDnr(rule, dnrId) {
  try {
    const url = rule.url || '';
    if (!url) return null;
    const action = buildDnrAction(rule);
    if (!action) return null;
    const condition = {};
    if (rule.matchType === 'regex') {
      condition.regexFilter = url;
      condition.regexFlags = 'i';
    } else {
      condition.urlFilter = url;
    }
    if (rule.method && rule.method !== 'ANY') {
      condition.requestMethods = [rule.method.toLowerCase()];
    }
    return { id: dnrId, priority: rule.priority ?? 100, action, condition };
  } catch {
    return null;
  }
}
