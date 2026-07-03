(() => {
  if (window.__mockApiInjected) return;
  window.__mockApiInjected = true;

  const SEND = 'mockapi-inject';
  const RECV = 'mockapi-bridge';
  let rules = [];
  let seq = 0;
  const responseMetaMap = new WeakMap();
  function trackResponse(resp, meta) { responseMetaMap.set(resp, meta); }
  let hasRuleSnapshot = false;
  const ruleWaiters = [];
  const nativeFetch = window.fetch;
  const xhrMockValues = new WeakMap();

  function toBridge(payload) { window.postMessage({ source: SEND, payload }, '*'); }
  window.addEventListener('message', (e) => {
    const d = e.data;
    if (d && d.source === RECV && d.payload && d.payload.type === 'rules') {
      rules = d.payload.rules || [];
      hasRuleSnapshot = true;
      while (ruleWaiters.length) {
        try { ruleWaiters.shift()(); } catch {}
      }
    }
  });

  hookFetch();
  hookXHR();
  hookResponseMethods();

  announceReady();

  function announceReady() {
    let tries = 0;
    const send = () => {
      if (hasRuleSnapshot || tries >= 20) return;
      tries += 1;
      toBridge({ type: 'ready' });
      setTimeout(send, 250);
    };
    send();
  }

  function waitForRuleSnapshot(timeoutMs) {
    if (hasRuleSnapshot) return Promise.resolve();
    announceReady();
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      ruleWaiters.push(finish);
      setTimeout(finish, timeoutMs || 500);
    });
  }

  function wildcardToRegex(pat) {
    return new RegExp('^' + String(pat).replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
  }
  function matchUrl(url, rule) {
    const pat = rule.url;
    if (!pat) return false;
    let full = url;
    let path = url;
    try {
      const u = new URL(url, location.href);
      full = u.href;
      path = u.pathname + u.search;
    } catch {}
    const targets = /:\/\//.test(pat) ? [full, path] : [path, full];
    try {
      if (rule.matchType === 'regex') return targets.some((target) => new RegExp(pat).test(target));
      if (rule.matchType === 'exact') return targets.some((target) => target === pat || target.split('?')[0] === pat);
      return targets.some((target) => wildcardToRegex(pat).test(target));
    } catch { return false; }
  }
  function findRule(url, method) {
    for (const r of rules) {
      if (!r.enabled) continue;
      if (r.method && r.method !== 'ANY' && r.method !== method) continue;
      if (matchUrl(url, r)) return r;
    }
    return null;
  }
  function setPath(obj, path, val) {
    const keys = String(path).split('.'); let o = obj;
    for (let i = 0; i < keys.length - 1; i++) { o = o[keys[i]] = o[keys[i]] || {}; }
    o[keys[keys.length - 1]] = val;
  }
  function isRequest(input) {
    return typeof Request !== 'undefined' && input instanceof Request;
  }
  function rewriteUrl(url, params) {
    try {
      const u = new URL(url, location.href);
      params.forEach((p) => u.searchParams.set(p.key, String(p.value ?? '')));
      return u.toString();
    } catch {
      return url;
    }
  }
  function rewriteBody(body, params) {
    if (body == null || !params.length) return body;
    if (typeof body !== 'string') return body;
    try {
      const obj = JSON.parse(body);
      params.forEach((p) => setPath(obj, p.key, p.value));
      return JSON.stringify(obj);
    } catch {
      return body;
    }
  }
  async function readFetchBody(input, init) {
    if (init && init.body != null) return bodyToText(init.body);
    if (isRequest(input)) {
      try { return await input.clone().text(); } catch { return ''; }
    }
    return '';
  }
  function bodyToText(body) {
    if (body == null) return '';
    if (typeof body === 'string') return body;
    if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) return body.toString();
    if (typeof FormData !== 'undefined' && body instanceof FormData) {
      const obj = {};
      try {
        body.forEach((v, k) => { obj[k] = typeof v === 'string' ? v : (v && v.name) || ''; });
        return JSON.stringify(obj);
      } catch { return ''; }
    }
    return '';
  }
  function getMockPayload(rule) {
    const response = (rule && rule.response) || {};
    return {
      body: response.body || '',
      status: response.status || 200,
      headers: Object.assign({ 'Content-Type': 'application/json' }, response.headers || {}),
      delay: response.delay || 0,
    };
  }
  function presetXhrMock(xhr, meta, rule) {
    const mock = getMockPayload(rule);
    const body = String(mock.body ?? '');
    const headers = mock.headers || {};
    const rt = (typeof xhr.responseType === 'string') ? xhr.responseType : '';
    const response = responseValueForType(rt, body, headers);
    let respUrl = meta.url || '';
    try { respUrl = new URL(respUrl, location.href).href; } catch {}
    xhrMockValues.set(xhr, {
      status: mock.status,
      statusText: '',
      response,
      responseText: body,
      responseURL: respUrl,
    });
    defineValue(xhr, 'status', mock.status);
    defineValue(xhr, 'statusText', '');
    defineValue(xhr, 'response', response);
    defineValue(xhr, 'responseText', body);
    defineValue(xhr, 'responseURL', respUrl);
    defineMethod(xhr, 'getAllResponseHeaders', () => headerText(headers));
    defineMethod(xhr, 'getResponseHeader', (name) => headerValue(headers, name));
  }
  function wait(ms) {
    return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
  }
  function headerText(headers) {
    return Object.entries(headers || {}).map(([k, v]) => String(k).toLowerCase() + ': ' + String(v)).join('\r\n');
  }
  function headerValue(headers, name) {
    const key = String(name || '').toLowerCase();
    const hit = Object.entries(headers || {}).find(([k]) => String(k).toLowerCase() === key);
    return hit ? String(hit[1]) : null;
  }
  function responseValueForType(responseType, body, headers) {
    const type = responseType || '';
    if (type === 'json') {
      try { return JSON.parse(body); } catch { return null; }
    }
    if (type === 'arraybuffer') return new TextEncoder().encode(body).buffer;
    if (type === 'blob') return new Blob([body], { type: headerValue(headers, 'content-type') || 'application/json' });
    if (type === 'document') {
      try { return new DOMParser().parseFromString(body, 'text/html'); } catch { return null; }
    }
    return body;
  }
  function defineValue(obj, key, value) {
    try {
      Object.defineProperty(obj, key, { configurable: true, get: () => value });
      return true;
    } catch {
      return false;
    }
  }
  function defineMethod(obj, key, fn) {
    try {
      Object.defineProperty(obj, key, { configurable: true, value: fn });
      return true;
    } catch {
      return false;
    }
  }
  async function readXhrBody(xhr) {
    const rt = xhr.responseType;
    try {
      if (rt === '' || rt === 'text') return xhr.responseText;
      if (rt === 'json') {
        const r = xhr.response;
        return r == null ? '' : typeof r === 'string' ? r : JSON.stringify(r);
      }
      if (rt === 'document') {
        const doc = xhr.response;
        return doc && doc.documentElement ? doc.documentElement.outerHTML : '';
      }
      const r = xhr.response;
      if (r == null) return '';
      if (typeof r === 'string') return r;
      if (r instanceof ArrayBuffer) return new TextDecoder('utf-8').decode(new Uint8Array(r));
      if (ArrayBuffer.isView(r)) return new TextDecoder('utf-8').decode(r);
      if (typeof Blob !== 'undefined' && r instanceof Blob) return await r.text();
      try { return String(r); } catch { return ''; }
    } catch {
      return '';
    }
  }
  function readXhrBodySync(xhr) {
    const rt = xhr.responseType;
    try {
      if (rt === '' || rt === 'text') return xhr.responseText;
      if (rt === 'json') {
        const r = xhr.response;
        return r == null ? '' : typeof r === 'string' ? r : JSON.stringify(r);
      }
      if (rt === 'document') {
        const doc = xhr.response;
        return doc && doc.documentElement ? doc.documentElement.outerHTML : '';
      }
      const r = xhr.response;
      if (r == null) return '';
      if (typeof r === 'string') return r;
      if (r instanceof ArrayBuffer) return new TextDecoder('utf-8').decode(new Uint8Array(r));
      if (ArrayBuffer.isView(r)) return new TextDecoder('utf-8').decode(r);
      return '';
    } catch {
      return '';
    }
  }
  async function applyRewrite(input, init, rule) {
    const params = (rule.paramReplacements || []).filter((p) => p.key);
    if (!params.length) return { input, init };
    init = init ? Object.assign({}, init) : {};
    const qParams = params.filter((p) => p.scope !== 'body');
    if (qParams.length) {
      const rawUrl = typeof input === 'string' ? input : (input && input.url) || '';
      const nextUrl = rewriteUrl(rawUrl, qParams);
      if (typeof input === 'string') {
        input = nextUrl;
      } else if (isRequest(input)) {
        try {
          input = new Request(nextUrl, input);
        } catch {}
      }
    }
    const bParams = params.filter((p) => p.scope === 'body');
    if (bParams.length) {
      let body = init.body;
      const bodyFromRequest = body == null && isRequest(input);
      if (bodyFromRequest) {
        try { body = await input.clone().text(); } catch { body = null; }
      }
      const nextBody = rewriteBody(body, bParams);
      if (nextBody !== body) {
        if (bodyFromRequest) {
          try {
            input = new Request(input, { body: nextBody });
          } catch {
            init.body = nextBody;
          }
        } else {
          init.body = nextBody;
        }
      }
    }
    return { input, init };
  }

  function hookFetch() {
    const orig = window.fetch;
    if (!orig || orig.__mockApi) return;
    const wrapped = async function (input, init) {
      const reqStartedAt = Date.now();
      const url = typeof input === 'string' ? input : (input && input.url) || '';
      const method = ((init && init.method) || (input && input.method) || 'GET').toUpperCase();
      await waitForRuleSnapshot(800);
      const rule = findRule(url, method);
      const start = performance.now();
      const requestBody = await readFetchBody(input, init);
      let reportUrl = url;
      if (rule) {
        const r = await applyRewrite(input, init, rule);
        input = r.input;
        init = r.init;
        reportUrl = typeof input === 'string' ? input : (input && input.url) || url;
      }
      let resp;
      try { resp = await orig.call(this, input, init); }
      catch (err) { report({ url: reportUrl, method, status: 0, reqStartedAt, durationMs: Math.round(performance.now() - start), requestBody, error: String(err) }); throw err; }
      const deepId = 'deep-' + Date.now() + '-' + (++seq);
      let text = '';
      let bodyOpaqued = false;
      let bodyOpaquedReason = '';
      try {
        text = await resp.clone().text();
      } catch {
        try {
          const buf = await resp.clone().arrayBuffer();
          text = new TextDecoder('utf-8').decode(new Uint8Array(buf));
        } catch {
          bodyOpaqued = true;
          bodyOpaquedReason = resp && resp.type === 'opaque' ? 'opaque (CORS 受限)' : 'response body read failed';
        }
      }
      if (bodyOpaqued && resp) {
        trackResponse(resp, {
          url: reportUrl, method, status: resp.status, reqStartedAt,
          durationMs: Math.round(performance.now() - start), requestBody, entryId: deepId, bodyReported: false,
        });
      }
      if (rule && rule.useMockResponse !== false) {
        const mock = getMockPayload(rule);
        await wait(mock.delay);
        report({ id: deepId, url: reportUrl, method, status: mock.status, realStatus: resp.status, reqStartedAt, durationMs: Math.round(performance.now() - start), mocked: true, requestBody, realBody: text, responseBody: mock.body });
        return new Response(mock.body, { status: mock.status, headers: mock.headers });
      }
      report({ id: deepId, url: reportUrl, method, status: resp.status, reqStartedAt, durationMs: Math.round(performance.now() - start), requestBody, responseBody: text, bodyOpaqued: bodyOpaqued || undefined, bodyOpaquedReason: bodyOpaqued ? bodyOpaquedReason : undefined });
      return resp;
    };
    wrapped.__mockApi = true;
    window.fetch = wrapped;
  }

  function hookXHR() {
    const XHR = window.XMLHttpRequest;
    if (!XHR || !XHR.prototype || XHR.prototype.__mockApi) return;
    const proto = XHR.prototype;
    const nativeOpen = proto.open;
    const nativeSend = proto.send;
    const nativeSetRequestHeader = proto.setRequestHeader;
    if (!nativeOpen || !nativeSend) return;

    const metaMap = new WeakMap();
    ['status', 'statusText', 'response', 'responseText', 'responseURL'].forEach((key) => patchXhrGetter(proto, key));
    const setMeta = (xhr, patch) => {
      const meta = metaMap.get(xhr) || { headers: {}, done: false };
      Object.assign(meta, patch);
      metaMap.set(xhr, meta);
      return meta;
    };
    const getMeta = (xhr) => metaMap.get(xhr) || setMeta(xhr, {});

    proto.open = function (method, url, async = true, user, password) {
      setMeta(this, {
        method: String(method || 'GET').toUpperCase(),
        url: String(url || ''),
        async: async !== false,
        user,
        password,
        headers: {},
        done: false,
        mockApplied: false,
      });
      ensureXhrDoneListener(this);
      return nativeOpen.apply(this, arguments);
    };

    proto.setRequestHeader = function (name, value) {
      const meta = getMeta(this);
      meta.headers[String(name)] = String(value);
      return nativeSetRequestHeader.apply(this, arguments);
    };

    proto.send = function (body = null) {
      const xhr = this;
      const meta = getMeta(xhr);
      const start = performance.now();
      const reqStartedAt = Date.now(); // 发起时间 —— 与 webRequest 条目精确配对
      const originalBody = body;
      let sent = false;
      setMeta(xhr, { start, reqStartedAt, originalBody });

      const sendNative = (nextBody, nextUrl) => {
        if (sent) return;
        sent = true;
        try {
          const rule = meta.rule;
          if (nextUrl && nextUrl !== meta.url) {
            meta.url = nextUrl;
            nativeOpen.call(xhr, meta.method || 'GET', nextUrl, meta.async !== false, meta.user, meta.password);
            Object.entries(meta.headers || {}).forEach(([k, v]) => {
              try { nativeSetRequestHeader.call(xhr, k, v); } catch {}
            });
          }
          return nativeSend.call(xhr, nextBody);
        } catch (err) {
          report({ url: meta.url, method: meta.method || 'GET', status: 0, durationMs: Math.round(performance.now() - start), requestBody: bodyToText(originalBody), error: String(err) });
          throw err;
        }
      };

      const prepareAndSend = async () => {
        await waitForRuleSnapshot(800);
        const method = meta.method || 'GET';
        const rule = findRule(meta.url, method);
        meta.rule = rule;
        if (rule && rule.useMockResponse !== false) {
          presetXhrMock(xhr, meta, rule);
        }
        let nextUrl = meta.url;
        let nextBody = body;
        if (rule) {
          const params = (rule.paramReplacements || []).filter((p) => p.key);
          const qParams = params.filter((p) => p.scope !== 'body');
          const bParams = params.filter((p) => p.scope === 'body');
          if (qParams.length) nextUrl = rewriteUrl(nextUrl, qParams);
          nextBody = rewriteBody(nextBody, bParams);
        }
        return sendNative(nextBody, nextUrl);
      };

      if (meta.async === false) return sendNative(body, meta.url);
      prepareAndSend();
      return undefined;
    };

    proto.__mockApi = true;

    function patchXhrGetter(protoRef, key) {
      try {
        let owner = protoRef;
        let desc = null;
        while (owner && !desc) {
          desc = Object.getOwnPropertyDescriptor(owner, key);
          if (!desc) owner = Object.getPrototypeOf(owner);
        }
        if (!desc || typeof desc.get !== 'function' || desc.get.__mockApi) return;
        const nativeGet = desc.get;
        const getter = function () {
          const values = xhrMockValues.get(this);
          if (values && Object.prototype.hasOwnProperty.call(values, key)) return values[key];
          return nativeGet.call(this);
        };
        getter.__mockApi = true;
        Object.defineProperty(owner || protoRef, key, {
          configurable: true,
          enumerable: desc.enumerable,
          get: getter,
        });
      } catch {}
    }

    function ensureXhrDoneListener(xhr) {
      const meta = getMeta(xhr);
      if (meta.listenerInstalled) return;
      meta.listenerInstalled = true;
      const onDone = () => {
        const m = getMeta(xhr);
        if (xhr.readyState !== 4 || m.done) return;
        m.done = true;
        const realStatus = xhr.status || 0;
        const realStatusText = xhr.statusText || '';
        const startAt = m.start || performance.now();
        const reqStartedAt = m.reqStartedAt || 0;
        if (m.rule && m.rule.useMockResponse !== false) {
          applyXhrMock(xhr, m, m.rule, realStatus, realStatusText, readXhrBodySync(xhr), startAt, m.originalBody);
          return;
        }
        const syncBody = readXhrBodySync(xhr);
        const reportBase = { url: m.url, method: m.method || 'GET', status: realStatus, reqStartedAt, durationMs: Math.round(performance.now() - startAt), requestBody: bodyToText(m.originalBody) };
        if (xhr.responseType === 'blob') {
          readXhrBody(xhr).then((realBody) => {
            report(Object.assign({}, reportBase, { responseBody: realBody }));
          }).catch(() => {
            report(Object.assign({}, reportBase, { responseBody: '', bodyOpaqued: true, bodyOpaquedReason: 'blob read failed' }));
          });
        } else {
          report(Object.assign({}, reportBase, { responseBody: syncBody }));
        }
      };
      xhr.addEventListener('readystatechange', onDone, true);
      xhr.addEventListener('load', onDone, true);
    }
  }

  function applyXhrMock(xhr, meta, rule, realStatus, realStatusText, realBody, start, requestBody) {
    const mock = getMockPayload(rule);
    const body = String(mock.body ?? '');
    const headers = mock.headers || {};
    const response = responseValueForType(xhr.responseType, body, headers);
    const values = {
      status: mock.status,
      statusText: '',
      response,
      responseText: body,
      responseURL: new URL(meta.url, location.href).href,
    };
    xhrMockValues.set(xhr, values);
    defineValue(xhr, 'status', values.status);
    defineValue(xhr, 'statusText', values.statusText);
    defineValue(xhr, 'response', values.response);
    defineValue(xhr, 'responseText', values.responseText);
    defineValue(xhr, 'responseURL', values.responseURL);
    defineMethod(xhr, 'getAllResponseHeaders', () => headerText(headers));
    defineMethod(xhr, 'getResponseHeader', (name) => headerValue(headers, name));
    meta.mockApplied = true;
    report({
      url: meta.url,
      method: meta.method || 'GET',
      status: mock.status,
      realStatus,
      realStatusText,
      reqStartedAt: meta.reqStartedAt || 0,
      durationMs: Math.round(performance.now() - start),
      mocked: true,
      requestBody: bodyToText(requestBody),
      realBody,
      responseBody: body,
    });
  }

  function hookResponseMethods() {
    const proto = Response.prototype;
    if (!proto || proto.__mockApiResHook) return;
    ['text', 'json', 'arrayBuffer', 'blob', 'formData'].forEach((method) => {
      const orig = proto[method];
      if (!orig || orig.__mockApi) return;
      const wrapped = async function () {
        const result = await orig.call(this);
        const meta = responseMetaMap.get(this);
        if (meta && !meta.bodyReported) {
          meta.bodyReported = true;
          let body = '';
          try {
            if (result === undefined || result === null) body = '';
            else if (typeof result === 'string') body = result;
            else if (result instanceof ArrayBuffer) body = new TextDecoder('utf-8').decode(new Uint8Array(result));
            else if (ArrayBuffer.isView(result)) body = new TextDecoder('utf-8').decode(result);
            else if (typeof Blob !== 'undefined' && result instanceof Blob) body = '(Blob)';
            else if (typeof FormData !== 'undefined' && result instanceof FormData) body = new URLSearchParams(result).toString();
            else body = JSON.stringify(result);
          } catch { body = ''; }
          report({
            id: meta.entryId,
            url: meta.url,
            method: meta.method,
            status: meta.status,
            reqStartedAt: meta.reqStartedAt,
            durationMs: meta.durationMs,
            requestBody: meta.requestBody || '',
            responseBody: body,
          });
        }
        return result;
      };
      wrapped.__mockApi = true;
      proto[method] = wrapped;
    });
    proto.__mockApiResHook = true;
  }

  function report(entry) {
    try { entry.url = new URL(entry.url, location.href).href; } catch {}
    if (!entry.id) entry.id = 'deep-' + Date.now() + '-' + (++seq);
    toBridge({ type: 'log', entry });
  }
})();
