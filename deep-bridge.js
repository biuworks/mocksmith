(() => {
  if (window.__mockApiBridge) return;
  window.__mockApiBridge = true;

  window.addEventListener('message', (e) => {
    const d = e.data;
    if (!d || d.source !== 'mockapi-inject') return;
    try { chrome.runtime.sendMessage({ type: 'deepMsg', payload: d.payload }); } catch (err) {}
  });

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg && msg.type === 'deepRules') {
      window.postMessage({ source: 'mockapi-bridge', payload: { type: 'rules', rules: msg.rules || [] } }, '*');
    }
  });
})();
