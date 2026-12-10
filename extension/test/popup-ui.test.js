import test from 'node:test';
import assert from 'node:assert/strict';

class Element {
  constructor() { this.children = []; this.events = {}; this.textContent = ''; this.disabled = false; this.open = false; }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  setAttribute() {}
  addEventListener(name, fn) { this.events[name] = fn; }
}
const flush = async () => { for (let i = 0; i < 8; i++) await new Promise((resolve) => setImmediate(resolve)); };

test('popup renders independent retry controls and safely shows diagnostic entries', async () => {
  const previous = { document: globalThis.document, chrome: globalThis.chrome };
  const ids = Object.fromEntries(['enabled', 'keepalive-enabled', 'grant', 'refresh', 'sync', 'settings', 'notice', 'providers', 'diagnostics', 'diagnostic-output', 'diagnostic-notice', 'diagnostic-refresh', 'diagnostic-clear', 'diagnostic-export'].map((id) => [`#${id}`, new Element()]));
  const messages = [];
  const storageListeners = [];
  let response = { ok: true, enabled: true, keepAliveEnabled: true, permissions: { zhihu: true, weibo: true, twitter: true }, providers: { zhihu: { lastResult: 'retryable_error' }, weibo: { lastResult: 'unchanged' }, twitter: { lastResult: 'retryable_error', lastReason: 'twitter_csrf_missing' } }, activity: { inProgress: false, providers: [], startedAt: null, completedAt: null, summary: null } };
  globalThis.document = { querySelector: (id) => ids[id], createElement: () => new Element(), querySelectorAll: () => [] };
  globalThis.chrome = {
    runtime: {
      lastError: null,
      sendMessage: (message, callback) => {
        messages.push(message);
        if (message.type === 'get-diagnostics') {
          callback({ ok: true, entries: [{ time: 1000, provider: 'twitter', stage: 'complete', status: 'retryable_error', reason: 'twitter_csrf_missing', cookie: 'SECRET' }] });
          return;
        }
        if (message.type === 'start-sync') {
          response = {
            ...response,
            activity: { inProgress: true, providers: message.provider ? [message.provider] : ['zhihu', 'weibo', 'twitter'], startedAt: 1000, completedAt: null, summary: null },
          };
          callback({ ok: true, started: true, ...response });
          return;
        }
        if (message.type === 'set-keepalive-enabled') {
          response = { ...response, keepAliveEnabled: message.enabled };
          callback(response);
          return;
        }
        callback(response);
      },
    },
    storage: {
      onChanged: {
        addListener(fn) { storageListeners.push(fn); },
      },
    },
  };
  try {
    await import(`../popup.js?ui=${Date.now()}`);
    await flush();
    assert.equal(ids['#providers'].children.length, 3);
    const twitter = ids['#providers'].children[2];
    assert.match(twitter.children[3].textContent, /CSRF/);
    const retry = twitter.children.at(-1).children[0];
    assert.equal(retry.textContent, '重试此站点');
    retry.events.click();
    await flush();
    assert.deepEqual(messages.filter((m) => m.type === 'start-sync'), [{ type: 'start-sync', provider: 'twitter' }]);
    assert.match(ids['#notice'].textContent, /后台.*关闭弹窗/);
    assert.doesNotMatch(ids['#notice'].textContent, /SSH|公钥/);

    // Simulate background completion event arriving while popup is open.
    response = {
      ...response,
      providers: { ...response.providers, twitter: { lastResult: 'unchanged', lastReason: 'direct_sync' } },
      activity: { inProgress: false, providers: ['twitter'], startedAt: 1000, completedAt: 3500, summary: { succeeded: 1, total: 1, allOk: true } },
    };
    storageListeners.forEach((fn) => fn({ rsshubCookieSyncActivity: { newValue: response.activity } }, 'local'));
    await flush();
    assert.match(ids['#notice'].textContent, /2\.5s/);

    ids['#diagnostics'].open = true;
    ids['#diagnostics'].events.toggle({ target: ids['#diagnostics'] });
    await flush();
    assert.match(ids['#diagnostic-output'].textContent, /CSRF/);
    assert.doesNotMatch(ids['#diagnostic-output'].textContent, /SECRET/);

    ids['#keepalive-enabled'].checked = false;
    ids['#keepalive-enabled'].events.change();
    await flush();
    assert.deepEqual(
      messages.filter((m) => m.type === 'set-keepalive-enabled'),
      [{ type: 'set-keepalive-enabled', enabled: false }],
    );
  } finally { globalThis.document = previous.document; globalThis.chrome = previous.chrome; }
});
