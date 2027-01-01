import test from 'node:test';
import assert from 'node:assert/strict';
import { COOKIE_PERMISSION_ORIGINS, sha256Hex } from '../lib/cookies.js';

function makeEvent() {
  const listeners = [];
  return {
    listeners,
    addListener(listener) {
      listeners.push(listener);
    },
    dispatch(...args) {
      return listeners.map((listener) => listener(...args));
    },
  };
}

async function flush() {
  // The background code deliberately schedules all browser API work through
  // promises. A few turns also drain the serial state-write queue.
  for (let index = 0; index < 8; index += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

async function waitFor(predicate, message, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      assert.fail(message);
    }
    // Web Crypto may finish on a worker thread, so counting a fixed number of
    // microtask/immediate turns is not a portable completion condition.
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  await flush();
}

function fakeCookie(provider) {
  if (provider === 'twitter') {
    return { name: 'auth_token', value: 'twitter-secret', domain: '.x.com', path: '/', secure: true, storeId: '0' };
  }
  if (provider === 'zhihu') {
    return {
      name: 'z_c0',
      value: 'zhihu-secret=a=b',
      domain: '.zhihu.com',
      path: '/',
      secure: true,
      hostOnly: false,
      storeId: '0',
    };
  }
  return {
    name: 'SUB',
    value: 'weibo-secret',
    domain: '.weibo.cn',
    path: '/',
    secure: true,
    hostOnly: false,
    storeId: '0',
  };
}

function makeChrome({ initialStorage = {}, deferStorageGet = false, nativeConfigResponse = null, cookiesByProvider = {}, grantedOrigins = null, syncStatus = 'candidate_saved' } = {}) {
  const events = {
    installed: makeEvent(),
    startup: makeEvent(),
    alarm: makeEvent(),
    cookieChanged: makeEvent(),
    message: makeEvent(),
    tabUpdated: makeEvent(),
    tabRemoved: makeEvent(),
  };
  const alarmCalls = [];
  const nativeMessages = [];
  const cookieReads = [];
  const permissionChecks = [];
  const badgeUpdates = [];
  const tabCalls = [];
  let normalWindows = [{ id: 101, focused: true, type: 'normal' }];
  let nextTabId = 500;
  const storage = structuredClone(initialStorage);
  const pendingStorageGets = [];
  let permissionsGranted = true;
  let origins = grantedOrigins;

  const chrome = {
    runtime: {
      id: 'ohpnejcdmchhchkamammonikfbmfpiam',
      lastError: null,
      onInstalled: events.installed,
      onStartup: events.startup,
      onMessage: events.message,
      sendNativeMessage(hostName, payload, callback) {
        nativeMessages.push({ hostName, payload });
        if (payload.action === 'get-config') {
          callback(nativeConfigResponse ?? { ok: false, error: 'configuration_missing' });
          return;
        }
        if (payload.action === 'set-config') {
          callback(nativeConfigResponse ?? {
            status: 'config_saved',
            server: payload.server,
            identityName: payload.identityName,
            identities: [{ name: payload.identityName, legacy: false }],
          });
          return;
        }
        const providers = {};
        for (const provider of Object.keys(payload.providers ?? {})) {
          providers[provider] = { status: syncStatus, reason: 'ok' };
        }
        callback({ version: 1, providers });
      },
    },
    storage: {
      local: {
        get(key, callback) {
          if (deferStorageGet) {
            pendingStorageGets.push({ key, callback });
          } else {
            callback({ [key]: storage[key] });
          }
        },
        set(values, callback) {
          Object.assign(storage, structuredClone(values));
          callback?.();
        },
      },
    },
    permissions: {
      contains(details, callback) {
        permissionChecks.push(structuredClone(details));
        callback(permissionsGranted && (!origins || details.origins.every((origin) => origins.includes(origin))));
      },
    },
    cookies: {
      onChanged: events.cookieChanged,
      getAll(details, callback) {
        cookieReads.push(structuredClone(details));
        const provider = details.url.includes('zhihu') ? 'zhihu' : details.url.includes('weibo') ? 'weibo' : 'twitter';
        const records = cookiesByProvider[provider] ?? (provider === 'zhihu'
          ? [{ ...fakeCookie(provider), name: 'd_c0', value: 'fake-device=|1234567890', secure: false }, fakeCookie(provider)]
          : [fakeCookie(provider)]);
        // Chromium checks host access for each cookie using its Secure flag,
        // independently of the HTTPS URL queried by getAll.
        callback(records.filter((cookie) => !origins || origins.includes(
          `${cookie.secure ? 'https' : 'http'}://${cookie.domain.replace(/^\./u, '')}/*`,
        )));
      },
    },
    alarms: {
      onAlarm: events.alarm,
      create(name, details) {
        alarmCalls.push({ operation: 'create', name, details });
      },
      clear(name) {
        alarmCalls.push({ operation: 'clear', name });
        return Promise.resolve(true);
      },
    },
    action: {
      setBadgeText(details) {
        badgeUpdates.push({ op: 'text', ...details });
        return Promise.resolve();
      },
      setBadgeBackgroundColor(details) {
        badgeUpdates.push({ op: 'color', ...details });
        return Promise.resolve();
      },
      setTitle(details) {
        badgeUpdates.push({ op: 'title', ...details });
        return Promise.resolve();
      },
    },
    tabs: {
      onUpdated: {
        listeners: events.tabUpdated.listeners,
        addListener(listener) { events.tabUpdated.addListener(listener); },
        removeListener(listener) {
          const idx = events.tabUpdated.listeners.indexOf(listener);
          if (idx >= 0) events.tabUpdated.listeners.splice(idx, 1);
        },
      },
      onRemoved: {
        listeners: events.tabRemoved.listeners,
        addListener(listener) { events.tabRemoved.addListener(listener); },
        removeListener(listener) {
          const idx = events.tabRemoved.listeners.indexOf(listener);
          if (idx >= 0) events.tabRemoved.listeners.splice(idx, 1);
        },
      },
      create(details, callback) {
        const id = nextTabId++;
        tabCalls.push({ op: 'create', id, ...details });
        callback({ id, status: 'loading', ...details });
        setTimeout(() => {
          events.tabUpdated.dispatch(id, { status: 'complete' });
        }, 5);
      },
      get(tabId, callback) {
        callback({ id: tabId, status: 'loading' });
      },
      remove(tabId, callback) {
        tabCalls.push({ op: 'remove', tabId });
        callback?.();
      },
    },
    windows: {
      getAll(_details, callback) {
        callback(normalWindows);
      },
    },
  };

  return {
    chrome,
    events,
    alarmCalls,
    nativeMessages,
    cookieReads,
    permissionChecks,
    badgeUpdates,
    tabCalls,
    storage,
    setNormalWindows(value) {
      normalWindows = value;
    },
    setPermissionsGranted(value) {
      permissionsGranted = value;
    },
    setGrantedOrigins(value) {
      origins = value;
    },
    releaseStorageGets() {
      for (const { key, callback } of pendingStorageGets.splice(0)) {
        callback({ [key]: storage[key] });
      }
    },
  };
}

async function sendMessage(event, message) {
  let response;
  event.dispatch(message, {}, (value) => {
    response = value;
  });
  await waitFor(() => response !== undefined, `message ${message.type} should complete`);
  return response;
}

test('background lifecycle schedules install/startup/periodic/debounced sync safely', async () => {
  const previousChrome = globalThis.chrome;
  const fake = makeChrome();
  globalThis.chrome = fake.chrome;
  try {
    // A cache-busting query makes this test independent of any other dynamic
    // import a test runner may have performed in the same worker.
    await import(`../background.js?fake-chrome=${Date.now()}`);
    await flush();

    assert.ok(
      fake.alarmCalls.some(
        (call) => call.operation === 'create' && call.name === 'rsshub-cookie-sync:periodic' && call.details.periodInMinutes === 15,
      ),
    );
    const initialMessages = fake.nativeMessages.length;
    fake.events.installed.dispatch({ reason: 'install' });
    await waitFor(
      () => fake.nativeMessages.length >= initialMessages + 1,
      'install should upload all providers in one batch',
    );
    assert.equal(fake.nativeMessages.length, initialMessages + 1, 'install should batch all providers into one SSH call');
    assert.deepEqual(Object.keys(fake.nativeMessages.at(-1).payload.providers), ['zhihu', 'weibo', 'twitter']);
    assert.ok(
      fake.permissionChecks.some(
        ({ origins }) => origins.includes('https://zhihu.com/*') && origins.includes('https://www.zhihu.com/*'),
      ),
      'Zhihu permission check must cover both the cookie domain and request host',
    );
    assert.ok(
      fake.permissionChecks.some(
        ({ origins }) => origins.includes('https://weibo.cn/*') && origins.includes('https://m.weibo.cn/*'),
      ),
      'Weibo permission check must cover both the cookie domain and request host',
    );

    const afterInstall = fake.nativeMessages.length;
    fake.events.startup.dispatch();
    await waitFor(
      () => fake.nativeMessages.length >= afterInstall + 1,
      'startup should upload all providers in one batch',
    );
    assert.equal(fake.nativeMessages.length, afterInstall + 1, 'startup should batch all providers');

    const afterStartup = fake.nativeMessages.length;
    fake.events.alarm.dispatch({ name: 'rsshub-cookie-sync:periodic' });
    await waitFor(
      () => fake.nativeMessages.length >= afterStartup + 1,
      'periodic alarm should upload all providers in one batch',
    );
    assert.equal(fake.nativeMessages.length, afterStartup + 1, 'periodic alarm should batch all providers');

    const beforeDebounce = fake.nativeMessages.length;
    const debounceCreatesBeforeFirstEvent = fake.alarmCalls.filter(
      (call) => call.operation === 'create' && call.name === 'rsshub-cookie-sync:debounce:zhihu',
    ).length;
    const zhihuEvent = { cookie: fakeCookie('zhihu'), removed: false };
    fake.events.cookieChanged.dispatch(zhihuEvent);
    await waitFor(
      () => fake.alarmCalls.filter(
        (call) => call.operation === 'create' && call.name === 'rsshub-cookie-sync:debounce:zhihu',
      ).length === debounceCreatesBeforeFirstEvent + 1,
      'cookie change should schedule a Zhihu debounce alarm',
    );
    assert.equal(fake.nativeMessages.length, beforeDebounce, 'cookie change waits for debounce alarm');
    assert.ok(
      fake.alarmCalls.some(
        (call) => call.operation === 'create' && call.name === 'rsshub-cookie-sync:debounce:zhihu' && Number.isFinite(call.details.when),
      ),
    );

    const debounceCreatesBeforeSecondEvent = fake.alarmCalls.filter(
      (call) => call.operation === 'create' && call.name === 'rsshub-cookie-sync:debounce:zhihu',
    ).length;
    fake.events.cookieChanged.dispatch(zhihuEvent);
    await waitFor(
      () => fake.alarmCalls.filter(
        (call) => call.operation === 'create' && call.name === 'rsshub-cookie-sync:debounce:zhihu',
      ).length === debounceCreatesBeforeSecondEvent + 1,
      'a second cookie change should replace the debounce alarm',
    );
    const debounceCreatesAfterSecondEvent = fake.alarmCalls.filter(
      (call) => call.operation === 'create' && call.name === 'rsshub-cookie-sync:debounce:zhihu',
    ).length;
    assert.equal(debounceCreatesAfterSecondEvent, debounceCreatesBeforeSecondEvent + 1);
    assert.ok(
      fake.alarmCalls.some(
        (call) => call.operation === 'clear' && call.name === 'rsshub-cookie-sync:debounce:zhihu',
      ),
    );

    const beforeDebounceAlarm = fake.nativeMessages.length;
    fake.events.alarm.dispatch({ name: 'rsshub-cookie-sync:debounce:zhihu' });
    await waitFor(
      () => fake.nativeMessages.length === beforeDebounceAlarm + 1,
      'debounce alarm should sync only Zhihu',
    );
    assert.equal(fake.nativeMessages.length, beforeDebounceAlarm + 1, 'debounce alarm should sync only Zhihu');

    const statusResponse = await sendMessage(fake.events.message, {
      type: 'get-status',
    });
    assert.equal(statusResponse.ok, true);
    assert.equal(statusResponse.providers.zhihu.lastResult, 'candidate_saved');
    assert.equal(statusResponse.providers.weibo.lastResult, 'candidate_saved');
    assert.equal(statusResponse.providers.twitter.lastResult, 'candidate_saved');
    assert.equal(statusResponse.providers.zhihu.hash.length, 64);

    const beforeRefreshStatus = {
      cookieReads: fake.cookieReads.length,
      nativeMessages: fake.nativeMessages.length,
    };
    const refreshStatusResponse = await sendMessage(fake.events.message, {
      type: 'get-status',
    });
    assert.equal(refreshStatusResponse.ok, true);
    assert.equal(
      fake.cookieReads.length,
      beforeRefreshStatus.cookieReads,
      '刷新扩展状态不得读取浏览器 Cookie',
    );
    assert.equal(
      fake.nativeMessages.length,
      beforeRefreshStatus.nativeMessages,
      '刷新扩展状态不得上传 Cookie 或触发 Native Messaging',
    );

    const pausedResponse = await sendMessage(fake.events.message, {
      type: 'set-enabled',
      enabled: false,
    });
    assert.equal(pausedResponse.ok, true);
    assert.equal(pausedResponse.enabled, false);

    const beforePausedEvents = fake.nativeMessages.length;
    const debounceCreateCount = fake.alarmCalls.filter(
      (call) => call.operation === 'create' && call.name === 'rsshub-cookie-sync:debounce:weibo',
    ).length;
    fake.events.cookieChanged.dispatch({ cookie: fakeCookie('weibo'), removed: false });
    fake.events.alarm.dispatch({ name: 'rsshub-cookie-sync:periodic' });
    await flush();
    assert.equal(fake.nativeMessages.length, beforePausedEvents, 'paused automation must not upload');
    assert.equal(
      fake.alarmCalls.filter(
        (call) => call.operation === 'create' && call.name === 'rsshub-cookie-sync:debounce:weibo',
      ).length,
      debounceCreateCount,
      'paused automation must not schedule cookie debounce',
    );

    const stored = JSON.stringify(fake.storage);
    assert.equal(stored.includes('zhihu-secret'), false);
    assert.equal(stored.includes('weibo-secret'), false);
    assert.equal(stored.includes('twitter-secret'), false);
    assert.equal(stored.includes('cookieHeader'), false);
    assert.equal(stored.includes('cookieCount'), false);
  } finally {
    globalThis.chrome = previousChrome;
  }
});

test('冷启动时 Cookie 变化会先读取已暂停状态再决定是否安排同步', async () => {
  const previousChrome = globalThis.chrome;
  const fake = makeChrome({
    deferStorageGet: true,
    initialStorage: {
      rsshubCookieSyncState: {
        enabled: false,
        providers: {},
        lastUpdatedAt: null,
      },
    },
  });
  globalThis.chrome = fake.chrome;
  try {
    await import(`../background.js?cold-paused=${Date.now()}-${Math.random()}`);
    fake.events.cookieChanged.dispatch({ cookie: fakeCookie('zhihu'), removed: false });
    fake.releaseStorageGets();
    await flush();

    assert.equal(
      fake.alarmCalls.filter(
        (call) => call.operation === 'create' && call.name === 'rsshub-cookie-sync:debounce:zhihu',
      ).length,
      0,
    );
    assert.equal(fake.nativeMessages.length, 0);
  } finally {
    globalThis.chrome = previousChrome;
  }
});

test('复制 Cookie 只读取请求中的 provider，不上传、不持久化 Cookie', async () => {
  const previousChrome = globalThis.chrome;
  const fake = makeChrome();
  globalThis.chrome = fake.chrome;
  try {
    await import(`../background.js?copy-cookie=${Date.now()}-${Math.random()}`);
    await flush();

    const beforeReads = fake.cookieReads.length;
    const beforeNativeMessages = fake.nativeMessages.length;
    const response = await sendMessage(fake.events.message, {
      type: 'copy-cookie',
      provider: 'zhihu',
    });

    assert.deepEqual(response, {
      ok: true,
      provider: 'zhihu',
      cookieHeader: 'd_c0=fake-device=|1234567890; z_c0=zhihu-secret=a=b',
    });
    assert.equal(fake.cookieReads.length, beforeReads + 1);
    assert.equal(fake.cookieReads.at(-1).url, 'https://www.zhihu.com/api/v3/moments');
    assert.equal(fake.nativeMessages.length, beforeNativeMessages);

    const invalid = await sendMessage(fake.events.message, {
      type: 'copy-cookie',
      provider: 'not-a-provider',
    });
    assert.deepEqual(invalid, { ok: false, error: 'invalid_provider' });
    assert.equal(fake.cookieReads.length, beforeReads + 1, '未知服务不得读取 Cookie');

    const stored = JSON.stringify(fake.storage);
    assert.equal(stored.includes('zhihu-secret'), false);
    assert.equal(stored.includes('cookieHeader'), false);
  } finally {
    globalThis.chrome = previousChrome;
  }
});

test('复制 Cookie 的站点权限被拒绝时不读取目标 Cookie', async () => {
  const previousChrome = globalThis.chrome;
  const fake = makeChrome();
  fake.setPermissionsGranted(false);
  globalThis.chrome = fake.chrome;
  try {
    await import(`../background.js?copy-cookie-denied=${Date.now()}-${Math.random()}`);
    await flush();

    const response = await sendMessage(fake.events.message, {
      type: 'copy-cookie',
      provider: 'weibo',
    });
    assert.deepEqual(response, { ok: false, error: 'permission_required' });
    assert.equal(fake.cookieReads.length, 0);
    assert.equal(fake.nativeMessages.length, 0);
  } finally {
    globalThis.chrome = previousChrome;
  }
});

test('旧 HTTPS 授权不能静默同步残缺知乎 Cookie，补齐权限后保留非 Secure 字段', async () => {
  const previousChrome = globalThis.chrome;
  const fake = makeChrome({
    grantedOrigins: COOKIE_PERMISSION_ORIGINS.filter((origin) => origin.startsWith('https:')),
    cookiesByProvider: {
      zhihu: [
        { ...fakeCookie('zhihu'), name: 'd_c0', value: 'fake-device=|1234567890', secure: false },
        { ...fakeCookie('zhihu'), name: '_xsrf', value: 'fake-xsrf', secure: false },
        { ...fakeCookie('zhihu'), name: '__zse_ck', value: 'fake-browser-challenge' },
        fakeCookie('zhihu'),
      ],
    },
  });
  globalThis.chrome = fake.chrome;
  try {
    await import(`../background.js?zhihu-permissions=${Date.now()}-${Math.random()}`);
    const denied = await sendMessage(fake.events.message, { type: 'sync-provider', provider: 'zhihu' });
    assert.equal(denied.providers.zhihu.lastResult, 'permission_required');
    assert.equal(fake.cookieReads.length, 0);
    assert.equal(fake.nativeMessages.length, 0);

    fake.setGrantedOrigins(COOKIE_PERMISSION_ORIGINS);
    const synced = await sendMessage(fake.events.message, { type: 'sync-provider', provider: 'zhihu' });
    const header = fake.nativeMessages.at(-1).payload.providers.zhihu.cookieHeader;
    assert.equal(header, 'd_c0=fake-device=|1234567890; z_c0=zhihu-secret=a=b');
    assert.equal(synced.providers.zhihu.lastResult, 'candidate_saved');
    assert.equal(synced.providers.zhihu.hash, await sha256Hex(header));
    assert.equal(JSON.stringify(fake.storage).includes('fake-device'), false);
    assert.equal(JSON.stringify(fake.storage).includes('fake-xsrf'), false);
    assert.equal(JSON.stringify(fake.storage).includes('zhihu-secret'), false);

    const copy = await sendMessage(fake.events.message, { type: 'copy-cookie', provider: 'zhihu' });
    assert.ok(copy.cookieHeader.includes('__zse_ck=fake-browser-challenge'), 'explicit copy retains the browser header');
    const beforeRotation = fake.nativeMessages.at(-1).payload.providers.zhihu.cookieHeader;
    fake.chrome.cookies.getAll = (_details, callback) => callback([
      { ...fakeCookie('zhihu'), name: 'd_c0', value: 'fake-device=|1234567890', secure: false },
      { ...fakeCookie('zhihu'), name: '_xsrf', value: 'fake-xsrf-rotated', secure: false },
      { ...fakeCookie('zhihu'), name: '__zse_ck', value: 'fake-rotated-challenge' },
      fakeCookie('zhihu'),
    ]);
    const rotated = await sendMessage(fake.events.message, { type: 'sync-provider', provider: 'zhihu' });
    assert.equal(fake.nativeMessages.at(-1).payload.providers.zhihu.cookieHeader, beforeRotation);
    assert.equal(rotated.providers.zhihu.hash, synced.providers.zhihu.hash, 'tracking and challenge rotation do not change uploaded credentials');
  } finally {
    globalThis.chrome = previousChrome;
  }
});

test('知乎缺少设备或登录 Cookie 时明确失败，不启动 Native Host', async () => {
  const previousChrome = globalThis.chrome;
  const cases = [
    { records: [fakeCookie('zhihu')], reason: 'zhihu_missing_dc0' },
    { records: [{ ...fakeCookie('zhihu'), name: 'd_c0' }], reason: 'zhihu_missing_zc0' },
    { records: [fakeCookie('zhihu'), { ...fakeCookie('zhihu'), name: 'd_c0', value: 'fake-one' }, { ...fakeCookie('zhihu'), name: 'd_c0', value: 'fake-two' }], reason: 'zhihu_ambiguous_session' },
  ];
  try {
    for (const { records, reason } of cases) {
      const fake = makeChrome({ cookiesByProvider: { zhihu: records } });
      globalThis.chrome = fake.chrome;
      await import(`../background.js?zhihu-incomplete=${Date.now()}-${Math.random()}`);
      const response = await sendMessage(fake.events.message, { type: 'sync-provider', provider: 'zhihu' });
      assert.equal(response.providers.zhihu.lastResult, 'retryable_error');
      assert.equal(response.providers.zhihu.lastReason, reason);
      assert.equal(response.providers.zhihu.hash, null);
      assert.equal(fake.nativeMessages.length, 0);
      assert.ok(fake.storage.rsshubCookieSyncDiagnostics.some((entry) => entry.reason === reason));
    }
  } finally {
    globalThis.chrome = previousChrome;
  }
});

test('连接设置通过 Native Host 控制消息读写，刷新不读取或上传 Cookie', async () => {
  const previousChrome = globalThis.chrome;
  const config = {
    host: 'rsshub.example.test',
    port: 2222,
    user: 'rsshub-sync',
    identityName: 'rsshub-cookie-sync',
  };
  const fake = makeChrome({
    nativeConfigResponse: {
      status: 'config',
      server: {
        host: config.host,
        port: config.port,
        user: config.user,
      },
      identityName: config.identityName,
      identities: [
        { name: config.identityName, legacy: false },
        { name: 'another-key', legacy: false },
      ],
      cookieHeader: 'secret=must-not-reach-extension-state',
    },
  });
  globalThis.chrome = fake.chrome;
  try {
    await import(`../background.js?native-config=${Date.now()}-${Math.random()}`);
    await flush();
    const before = {
      cookieReads: fake.cookieReads.length,
      storage: JSON.stringify(fake.storage),
    };

    const loaded = await sendMessage(fake.events.message, { type: 'get-native-config' });
    assert.deepEqual(loaded, {
      ok: true,
      config,
      identities: [
        { name: config.identityName, legacy: false },
        { name: 'another-key', legacy: false },
      ],
    });
    assert.deepEqual(fake.nativeMessages.at(-1).payload, {
      version: 1,
      action: 'get-config',
    });
    assert.equal(fake.cookieReads.length, before.cookieReads);
    assert.equal(JSON.stringify(fake.storage), before.storage);

    const saved = await sendMessage(fake.events.message, {
      type: 'set-native-config',
      config,
    });
    assert.deepEqual(saved, loaded);
    assert.deepEqual(fake.nativeMessages.at(-1).payload, {
      version: 1,
      action: 'set-config',
      server: {
        host: config.host,
        port: config.port,
        user: config.user,
      },
      identityName: config.identityName,
    });
    assert.equal(fake.cookieReads.length, before.cookieReads);
    assert.equal(JSON.stringify(fake.storage), before.storage);
  } finally {
    globalThis.chrome = previousChrome;
  }
});

test('连接设置输入非法时不会启动 Native Host', async () => {
  const previousChrome = globalThis.chrome;
  const fake = makeChrome();
  globalThis.chrome = fake.chrome;
  try {
    await import(`../background.js?native-config-invalid=${Date.now()}-${Math.random()}`);
    await flush();
    const before = fake.nativeMessages.length;
    const response = await sendMessage(fake.events.message, {
      type: 'set-native-config',
      config: {
        host: 'rsshub.example.test;bad',
        port: 22,
        user: 'rsshub-sync',
        identityName: 'rsshub-cookie-sync',
      },
    });
    assert.deepEqual(response, { ok: false, error: 'configuration_invalid' });
    assert.equal(fake.nativeMessages.length, before);
  } finally {
    globalThis.chrome = previousChrome;
  }
});

test('Twitter prefers X, falls back without mixing, debounces auth_token and never stores credentials', async () => {
  const previousChrome = globalThis.chrome;
  const fake = makeChrome();
  const row = (domain, value) => ({ name: 'auth_token', domain, value, path: '/', secure: true });
  let xRows = [row('.x.com', 'x-secret')];
  fake.chrome.cookies.getAll = (details, callback) => {
    fake.cookieReads.push(details);
    callback(details.url === 'https://x.com/' ? xRows : [row('.twitter.com', 'legacy-secret')]);
  };
  globalThis.chrome = fake.chrome;
  try {
    await import(`../background.js?twitter=${Date.now()}-${Math.random()}`);
    await flush();
    let response = await sendMessage(fake.events.message, { type: 'copy-cookie', provider: 'twitter' });
    assert.equal(response.cookieHeader, 'auth_token=x-secret');
    assert.deepEqual(fake.cookieReads.map((r) => r.url), ['https://x.com/']);
    xRows = [];
    response = await sendMessage(fake.events.message, { type: 'copy-cookie', provider: 'twitter' });
    assert.equal(response.cookieHeader, 'auth_token=legacy-secret');
    assert.deepEqual(fake.cookieReads.slice(-2).map((r) => r.url), ['https://x.com/', 'https://twitter.com/']);
    xRows = [row('.x.com', 'one'), row('.x.com', 'two')];
    const before = fake.cookieReads.length;
    response = await sendMessage(fake.events.message, { type: 'copy-cookie', provider: 'twitter' });
    assert.equal(response.ok, false);
    assert.equal(fake.cookieReads.length, before + 1, 'ambiguous X must not silently use another account');
    fake.setPermissionsGranted(false);
    response = await sendMessage(fake.events.message, { type: 'copy-cookie', provider: 'twitter' });
    assert.equal(response.error, 'permission_required');
    assert.equal(fake.cookieReads.length, before + 1);
    fake.setPermissionsGranted(true);
    xRows = [row('.x.com', 'x-secret')];
    const alarm = 'rsshub-cookie-sync:debounce:twitter';
    fake.events.cookieChanged.dispatch({ cookie: row('.twitter.com', 'legacy-secret'), removed: true });
    await waitFor(() => fake.alarmCalls.some((c) => c.name === alarm && c.operation === 'create'), 'Twitter change schedules debounce');
    assert.equal(fake.nativeMessages.length, 0);
    fake.events.alarm.dispatch({ name: alarm });
    await waitFor(() => fake.nativeMessages.length === 1, 'Twitter debounce uploads once');
    assert.deepEqual(fake.nativeMessages[0].payload.providers, { twitter: { cookieHeader: 'auth_token=x-secret' } });
    assert.equal(JSON.stringify(fake.storage).includes('x-secret'), false);
    assert.equal(JSON.stringify(fake.storage).includes('legacy-secret'), false);
    assert.equal(JSON.stringify(fake.storage).includes('cookieHeader'), false);
    assert.equal(fake.storage.rsshubCookieSyncState.providers.twitter.hash.length, 64);
    const creates = fake.alarmCalls.length;
    fake.events.cookieChanged.dispatch({ cookie: { ...row('.x.com', 'csrf'), name: 'ct0' } });
    await flush();
    assert.equal(fake.alarmCalls.length, creates);
  } finally {
    globalThis.chrome = previousChrome;
  }
});

test('missing Twitter auth_token reads both domains but never uploads an empty credential', async () => {
  const previousChrome = globalThis.chrome;
  const fake = makeChrome();
  fake.chrome.cookies.getAll = (details, callback) => {
    fake.cookieReads.push(details);
    callback([{ name: 'ct0', value: 'csrf-only', domain: new URL(details.url).hostname, path: '/' }]);
  };
  globalThis.chrome = fake.chrome;
  try {
    await import(`../background.js?twitter-missing=${Date.now()}-${Math.random()}`);
    await flush();
    fake.events.alarm.dispatch({ name: 'rsshub-cookie-sync:debounce:twitter' });
    await flush();
    assert.deepEqual(fake.cookieReads.map((row) => row.url), ['https://x.com/', 'https://twitter.com/']);
    assert.equal(fake.nativeMessages.length, 0);
    const status = await sendMessage(fake.events.message, { type: 'get-status' });
    assert.equal(status.providers.twitter.lastResult, 'missing_cookie');
    assert.equal(JSON.stringify(fake.storage).includes('csrf-only'), false);
  } finally {
    globalThis.chrome = previousChrome;
  }
});

test('single-provider retry preserves other providers and logs safe per-stage results', async () => {
  const previousChrome = globalThis.chrome;
  const fake = makeChrome({ initialStorage: { rsshubCookieSyncState: { enabled: false, providers: { weibo: { lastResult: 'unchanged', lastSyncAt: 100 } } } } });
  fake.chrome.runtime.sendNativeMessage = (hostName, payload, callback) => {
    fake.nativeMessages.push({ hostName, payload });
    callback({ status: 'retryable_error', reason: 'twitter_csrf_missing', cookieHeader: 'LEAK-ME' });
  };
  globalThis.chrome = fake.chrome;
  try {
    await import(`../background.js?retry-single=${Date.now()}-${Math.random()}`);
    await flush();
    const response = await sendMessage(fake.events.message, { type: 'sync-provider', provider: 'twitter' });
    assert.equal(response.ok, true);
    assert.equal(fake.nativeMessages.length, 1);
    assert.deepEqual(Object.keys(fake.nativeMessages[0].payload.providers), ['twitter']);
    assert.equal(fake.nativeMessages[0].payload.diagnostics, true);
    assert.deepEqual(fake.cookieReads.map((r) => r.url), ['https://x.com/']);
    assert.equal(response.providers.weibo.lastSyncAt, 100);
    assert.equal(response.providers.twitter.lastReason, 'twitter_csrf_missing');
    const logs = await sendMessage(fake.events.message, { type: 'get-diagnostics' });
    assert.deepEqual(logs.entries.map((e) => e.stage), ['collect', 'native', 'complete']);
    assert.equal(logs.entries.at(-1).reason, 'twitter_csrf_missing');
    assert.equal(JSON.stringify(fake.storage).includes('LEAK-ME'), false);
    assert.equal(JSON.stringify(fake.storage).includes('twitter-secret'), false);
    const reads = fake.cookieReads.length;
    await sendMessage(fake.events.message, { type: 'get-diagnostics' });
    await sendMessage(fake.events.message, { type: 'clear-diagnostics' });
    assert.equal(fake.cookieReads.length, reads);
    assert.deepEqual((await sendMessage(fake.events.message, { type: 'get-diagnostics' })).entries, []);
    const invalid = await sendMessage(fake.events.message, { type: 'sync-provider', provider: 'evil' });
    assert.equal(invalid.ok, false);
    assert.equal(fake.nativeMessages.length, 1);
  } finally { globalThis.chrome = previousChrome; }
});

test('periodic checks skip the upload for a Cookie the server already confirmed', async () => {
  const previousChrome = globalThis.chrome;
  const fake = makeChrome({ syncStatus: 'unchanged' });
  globalThis.chrome = fake.chrome;
  try {
    await import(`../background.js?fake-chrome=skip-${Date.now()}`);
    await flush();

    fake.events.startup.dispatch();
    await waitFor(() => fake.nativeMessages.length === 1, 'start-up uploads every provider in one batch');

    // Same Cookie, confirmed moments ago: the periodic check does not touch SSH.
    fake.events.alarm.dispatch({ name: 'rsshub-cookie-sync:periodic' });
    await waitFor(() => fake.cookieReads.length >= 6, 'periodic check still reads the Cookie');
    assert.equal(fake.nativeMessages.length, 1, 'periodic check must not upload an unchanged Cookie');
    const status = await sendMessage(fake.events.message, { type: 'get-status' });
    assert.equal(status.providers.zhihu.lastResult, 'unchanged');

    // A manual sync always reaches the server (in one batch).
    await sendMessage(fake.events.message, { type: 'sync-now' });
    assert.equal(fake.nativeMessages.length, 2);

    // Start-up always uploads again, even for the same Cookie.
    fake.events.startup.dispatch();
    await waitFor(() => fake.nativeMessages.length === 3, 'start-up always uploads');
  } finally {
    globalThis.chrome = previousChrome;
  }
});

test('start-sync runs non-blockingly in background, updates badge, and ignores non-core cookie changes', async () => {
  const previousChrome = globalThis.chrome;
  const fake = makeChrome({ syncStatus: 'promoted' });
  let releaseNative;
  fake.chrome.runtime.sendNativeMessage = (hostName, payload, callback) => {
    fake.nativeMessages.push({ hostName, payload });
    releaseNative = () => {
      callback({
        version: 1,
        status: 'promoted',
        providers: {
          zhihu: { status: 'promoted', reason: 'direct_sync' },
          weibo: { status: 'unchanged', reason: 'direct_sync' },
          twitter: { status: 'unchanged', reason: 'direct_sync' },
        },
      });
    };
  };
  globalThis.chrome = fake.chrome;
  try {
    await import(`../background.js?start-sync=${Date.now()}-${Math.random()}`);
    await flush();

    // Non-core tracking cookie change must not schedule a debounce alarm.
    const alarmsBefore = fake.alarmCalls.length;
    fake.events.cookieChanged.dispatch({
      cookie: { ...fakeCookie('zhihu'), name: 'BEC', value: 'tracking' },
      removed: false,
    });
    await flush();
    assert.equal(fake.alarmCalls.length, alarmsBefore);

    // start-sync returns immediately with started=true and inProgress=true before SSH completes.
    const started = await sendMessage(fake.events.message, { type: 'start-sync' });
    assert.equal(started.ok, true);
    assert.equal(started.started, true);
    assert.equal(started.activity.inProgress, true);
    assert.ok(fake.badgeUpdates.some((entry) => entry.op === 'text' && entry.text === '…'));

    await waitFor(() => typeof releaseNative === 'function', 'background sync should reach Native Host');
    assert.equal(fake.nativeMessages.length, 1);
    assert.deepEqual(Object.keys(fake.nativeMessages[0].payload.providers), ['zhihu', 'weibo', 'twitter']);

    releaseNative();
    await waitFor(
      () => fake.storage.rsshubCookieSyncActivity?.inProgress === false,
      'background sync should complete and clear inProgress',
    );
    const doneStatus = await sendMessage(fake.events.message, { type: 'get-status' });
    assert.equal(doneStatus.providers.zhihu.lastResult, 'promoted');
    assert.equal(doneStatus.providers.weibo.lastResult, 'unchanged');
    assert.equal(doneStatus.activity.summary.allOk, true);
    assert.ok(fake.badgeUpdates.some((entry) => entry.op === 'text' && entry.text === '✓'));
    assert.ok(fake.alarmCalls.some((call) => call.operation === 'create' && call.name === 'rsshub-cookie-sync:clear-badge'));

    fake.events.alarm.dispatch({ name: 'rsshub-cookie-sync:clear-badge' });
    await flush();
    assert.equal(fake.badgeUpdates.filter((entry) => entry.op === 'text').at(-1).text, '');
  } finally {
    globalThis.chrome = previousChrome;
  }
});

test('keep-alive checks Weibo silently, renews proactively via SSO multi-hop tab, and respects cooldowns', async () => {
  const previousChrome = globalThis.chrome;
  const previousFetch = globalThis.fetch;
  const nowSec = Math.floor(Date.now() / 1000);
  let weiboCookies = [
    { ...fakeCookie('weibo'), name: 'SUB', value: 'weibo-sub-v1' },
    { ...fakeCookie('weibo'), name: 'SSOLoginState', value: String(nowSec - 60) },
  ];
  let weiboConfigBody = { ok: 1, data: { login: true, uid: '1758596601' } };
  let weiboConfigStatus = 200;
  let tabCreateHook = null;
  const fake = makeChrome({ syncStatus: 'unchanged' });
  fake.chrome.cookies.getAll = (details, callback) => {
    fake.cookieReads.push(structuredClone(details));
    if (details.url.includes('weibo')) {
      callback(weiboCookies);
      return;
    }
    if (details.url.includes('zhihu')) {
      callback([{ ...fakeCookie('zhihu'), name: 'd_c0', value: 'fake-device', secure: false }, fakeCookie('zhihu')]);
      return;
    }
    callback([fakeCookie('twitter')]);
  };
  const originalCreate = fake.chrome.tabs.create;
  fake.chrome.tabs.create = (details, callback) => {
    if (tabCreateHook) {
      tabCreateHook(details, callback);
      return;
    }
    originalCreate(details, callback);
  };
  const fetched = [];
  globalThis.fetch = async (url, options) => {
    fetched.push({ url, options });
    if (url.includes('m.weibo.cn/api/config')) {
      return {
        ok: weiboConfigStatus >= 200 && weiboConfigStatus < 300,
        status: weiboConfigStatus,
        json: async () => weiboConfigBody,
      };
    }
    return { ok: true, status: 200 };
  };
  globalThis.chrome = fake.chrome;
  try {
    await import(`../background.js?keepalive=${Date.now()}-${Math.random()}`);
    await flush();

    assert.ok(
      fake.alarmCalls.some(
        (call) => call.operation === 'create' && call.name === 'rsshub-cookie-sync:keepalive' && call.details.periodInMinutes === 30,
      ),
    );

    // 1. Healthy Weibo session (< 5 days): silent config check only, zero tabs opened.
    fake.events.alarm.dispatch({ name: 'rsshub-cookie-sync:keepalive' });
    await waitFor(
      () =>
        fake.storage.rsshubCookieSyncState?.providers?.zhihu?.lastKeepAliveAt > 0 &&
        fake.storage.rsshubCookieSyncState?.providers?.weibo?.lastKeepAliveAt > 0 &&
        fake.storage.rsshubCookieSyncState?.providers?.twitter?.lastKeepAliveAt > 0,
      'alarm-driven keep-alive should complete all three providers',
    );
    await waitFor(() => fetched.length === 3, 'all three silent fetches should run');
    assert.deepEqual(
      fetched.map((item) => item.url),
      [
        'https://www.zhihu.com/api/v4/me?include=is_realname',
        'https://m.weibo.cn/api/config',
        'https://x.com/home',
      ],
    );
    assert.ok(fetched.every((item) => item.options.credentials === 'include'));
    assert.equal(fake.tabCalls.filter((c) => c.op === 'create').length, 0);

    // 2. Aged Weibo session (>= 5 days): opens SSO renew URL and waits across multi-hop redirect.
    const oldSec = Math.floor(Date.now() / 1000) - 6 * 24 * 60 * 60;
    weiboCookies = [
      { ...fakeCookie('weibo'), name: 'SUB', value: 'weibo-sub-old' },
      { ...fakeCookie('weibo'), name: 'SSOLoginState', value: String(oldSec) },
    ];
    let closedBeforeSecondHop = false;
    tabCreateHook = (details, callback) => {
      const id = 777;
      fake.tabCalls.push({ op: 'create', id, ...details });
      callback({ id, status: 'loading', ...details });
      setTimeout(() => {
        // First hop completes (login.php META redirect page)
        fake.events.tabUpdated.dispatch(id, { status: 'complete' });
      }, 5);
      setTimeout(() => {
        // Second hop starts loading before settle completes; must not be closed yet.
        closedBeforeSecondHop = fake.tabCalls.some((c) => c.op === 'remove' && c.tabId === id);
        fake.events.tabUpdated.dispatch(id, { status: 'loading' });
      }, 15);
      setTimeout(() => {
        weiboCookies = [
          { ...fakeCookie('weibo'), name: 'SUB', value: 'weibo-sub-rotated' },
          { ...fakeCookie('weibo'), name: 'SSOLoginState', value: String(Math.floor(Date.now() / 1000)) },
        ];
        fake.events.tabUpdated.dispatch(id, { status: 'complete' });
      }, 25);
    };
    const proactiveStatus = await sendMessage(fake.events.message, {
      type: 'run-keepalive',
      provider: 'weibo',
      settleMs: 40,
    });
    assert.equal(proactiveStatus.ok, true);
    assert.equal(closedBeforeSecondHop, false, 'multi-hop SSO redirect must not close after first complete event');
    const ssoTab = fake.tabCalls.find((c) => c.op === 'create' && c.id === 777);
    assert.ok(ssoTab, `expected SSO tab to be created, got: ${JSON.stringify(fake.tabCalls)} diag=${JSON.stringify(fake.storage.rsshubCookieSyncDiagnostics)}`);
    assert.ok(ssoTab.url.startsWith('https://login.sina.com.cn/sso/login.php?'));
    assert.equal(ssoTab.active, false);
    assert.equal(ssoTab.windowId, 101);
    assert.ok(fake.tabCalls.some((c) => c.op === 'remove' && c.tabId === 777));
    assert.equal(fake.storage.rsshubCookieSyncKeepAliveTab, null);
    assert.ok(proactiveStatus.providers.weibo.lastKeepAliveAt > 0);
    assert.ok(proactiveStatus.providers.weibo.lastKeepAliveTabAt > 0);
    assert.ok(
      fake.storage.rsshubCookieSyncDiagnostics.some(
        (entry) => entry.stage === 'keepalive' && entry.status === 'ok' && entry.reason === 'weibo_proactive_renew',
      ),
    );
    assert.equal(JSON.stringify(fake.storage).includes('weibo-sub-rotated'), false);

    // 3. Logged-out session where renewal still reports logged_out: updates lastKeepAliveTabAt only.
    tabCreateHook = null;
    weiboConfigBody = { ok: 1, data: { login: false } };
    fake.storage.rsshubCookieSyncState.providers.weibo.lastKeepAliveAt = 1000;
    fake.storage.rsshubCookieSyncState.providers.weibo.lastKeepAliveTabAt = 1000;
    const beforeFailedTab = fake.storage.rsshubCookieSyncState.providers.weibo.lastKeepAliveAt;
    const failedStatus = await sendMessage(fake.events.message, {
      type: 'run-keepalive',
      provider: 'weibo',
      settleMs: 0,
    });
    // In-memory state inside background.js tracks lastKeepAliveAt from step 2; verify it did not advance after failed renewal.
    assert.equal(failedStatus.providers.weibo.lastKeepAliveAt, proactiveStatus.providers.weibo.lastKeepAliveAt);
    assert.ok(failedStatus.providers.weibo.lastKeepAliveTabAt >= proactiveStatus.providers.weibo.lastKeepAliveTabAt);
    assert.ok(failedStatus.providers.weibo.lastKeepAliveTabAt > beforeFailedTab);
    assert.ok(
      fake.storage.rsshubCookieSyncDiagnostics.some(
        (entry) => entry.stage === 'keepalive' && entry.status === 'retryable_error' && entry.reason === 'weibo_renew_unconfirmed',
      ),
    );

    // 4. When no Edge window is open, Weibo keep-alive skips creating a window.
    fake.setNormalWindows([]);
    const beforeTabs = fake.tabCalls.length;
    await sendMessage(fake.events.message, { type: 'run-keepalive', provider: 'weibo', settleMs: 0 });
    assert.equal(fake.tabCalls.length, beforeTabs);

    // 5. Unpermitted provider is skipped without network or tab creation.
    fake.setNormalWindows([{ id: 101, focused: true, type: 'normal' }]);
    fake.setPermissionsGranted(false);
    const beforeDeniedFetch = fetched.length;
    await sendMessage(fake.events.message, { type: 'run-keepalive', settleMs: 0 });
    assert.equal(fetched.length, beforeDeniedFetch);
    assert.equal(fake.tabCalls.length, beforeTabs);

    // 6. Disabling keep-alive stops alarm-driven refreshes.
    fake.setPermissionsGranted(true);
    const disabled = await sendMessage(fake.events.message, { type: 'set-keepalive-enabled', enabled: false });
    assert.equal(disabled.keepAliveEnabled, false);
    fake.events.alarm.dispatch({ name: 'rsshub-cookie-sync:keepalive' });
    await flush();
    assert.equal(fetched.length, beforeDeniedFetch);

    // 7. Orphaned keep-alive tab ID persisted across worker restarts is cleaned on startup.
    fake.storage.rsshubCookieSyncKeepAliveTab = 987;
    fake.events.startup.dispatch();
    await waitFor(
      () => fake.tabCalls.some((call) => call.op === 'remove' && call.tabId === 987),
      'startup should clean up orphaned keep-alive tab',
    );
    assert.equal(fake.storage.rsshubCookieSyncKeepAliveTab, null);
  } finally {
    globalThis.chrome = previousChrome;
    globalThis.fetch = previousFetch;
  }
});

test('cold worker wake does not recreate alarms whose period is unchanged', async () => {
  const previousChrome = globalThis.chrome;
  const fake = makeChrome();
  const existing = {
    'rsshub-cookie-sync:periodic': { name: 'rsshub-cookie-sync:periodic', periodInMinutes: 15 },
    'rsshub-cookie-sync:keepalive': { name: 'rsshub-cookie-sync:keepalive', periodInMinutes: 60 },
  };
  fake.chrome.alarms.get = (name, callback) => {
    callback(existing[name]);
  };
  globalThis.chrome = fake.chrome;
  try {
    await import(`../background.js?alarm-preserve=${Date.now()}-${Math.random()}`);
    await flush();
    assert.equal(
      fake.alarmCalls.filter((c) => c.operation === 'create' && c.name === 'rsshub-cookie-sync:periodic').length,
      0,
      'unchanged periodic alarm must not be reset on wake',
    );
    assert.equal(
      fake.alarmCalls.filter((c) => c.operation === 'create' && c.name === 'rsshub-cookie-sync:keepalive').length,
      1,
      'keepalive alarm with outdated period must be updated',
    );
  } finally {
    globalThis.chrome = previousChrome;
  }
});
