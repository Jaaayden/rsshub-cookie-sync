import {
  COOKIE_TARGETS,
  TWITTER_URLS,
  twitterCookieHeader,
  PROVIDERS,
  applicableCookies,
  isSyncRelevantCookieChange,
  serializeCookieHeader,
  prepareWeiboSyncHeader,
  prepareZhihuSyncHeader,
  parseWeiboSessionIssuedAtMs,
  classifyWeiboConfigResponse,
  sha256Hex,
} from './lib/cookies.js';
import {
  NATIVE_HOST_NAME,
  createSyncPayload,
  sanitizeHostResult,
  sanitizeDiagnosticLog,
} from './lib/protocol.js';
import {
  createGetNativeConfigMessage,
  createSetNativeConfigMessage,
  sanitizeNativeConfigResponse,
} from './lib/native-config.js';
import {
  ACTIVITY_STORAGE_KEY,
  DEFAULT_DEBOUNCE_MS,
  KEEPALIVE_INTERVAL_MINUTES,
  PERIODIC_SYNC_MINUTES,
  canSkipUpload,
  createDefaultActivity,
  createDefaultState,
  debounceFireAt,
  isKeepAliveDue,
  parseDebounceAlarm,
  sanitizeActivity,
  sanitizeState,
  shouldRenewWeiboSession,
  updateProviderState,
} from './lib/state.js';

const STORAGE_KEY = 'rsshubCookieSyncState';
const PERIODIC_ALARM = 'rsshub-cookie-sync:periodic';
const KEEPALIVE_ALARM = 'rsshub-cookie-sync:keepalive';
const KEEPALIVE_TAB_CLEANUP_ALARM = 'rsshub-cookie-sync:cleanup-keepalive-tab';
const KEEPALIVE_TAB_STORAGE_KEY = 'rsshubCookieSyncKeepAliveTab';
const BADGE_CLEAR_ALARM = 'rsshub-cookie-sync:clear-badge';
const DEBOUNCE_PREFIX = 'rsshub-cookie-sync:debounce:';
const ACCEPTED_SYNC_RESULTS = new Set(['unchanged', 'candidate_saved', 'promoted']);
const KEEPALIVE_URLS = Object.freeze({
  zhihu: 'https://www.zhihu.com/api/v4/me?include=is_realname',
  weibo: 'https://m.weibo.cn/',
  twitter: 'https://x.com/home',
});
const WEIBO_CONFIG_URL = 'https://m.weibo.cn/api/config';

function weiboSsoRenewUrl(nowMs = Date.now()) {
  const rand = (nowMs / 1000).toFixed(4);
  return `https://login.sina.com.cn/sso/login.php?url=https%3A%2F%2Fm.weibo.cn%2F&_rand=${rand}&gateway=1&service=sinawap&entry=sinawap&useticket=1&returntype=META&sudaref=&_client_version=0.6.36`;
}

let state = createDefaultState();
let activity = createDefaultActivity();
let statePromise = null;
// First cookie change of the current burst, per provider. In-memory only: if
// the worker is restarted the window simply starts over.
const debounceBurstStart = new Map();
let stateWriteQueue = Promise.resolve();
let activityWriteQueue = Promise.resolve();
let syncQueue = Promise.resolve();
let activeSyncPromise = null;
let keepAlivePromise = null;

class ExtensionApiError extends Error {
  constructor(code = 'api_error') {
    super(code);
    this.name = 'ExtensionApiError';
    this.code = code;
  }
}

function chromeContext() {
  return globalThis.chrome;
}

/**
 * Call a Chrome API that returns a value. Edge currently supports the Promise
 * forms of these APIs, while the callback path keeps the extension usable on
 * older Chromium builds as well. Errors are intentionally normalized so an
 * exception cannot leak request data into storage or the console.
 */
function callChrome(fn, context, ...args) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      callback(value);
    };
    const callback = (value) => {
      const runtime = chromeContext()?.runtime;
      if (runtime?.lastError) {
        finish(reject, new ExtensionApiError('api_error'));
        return;
      }
      finish(resolve, value);
    };

    let returned;
    try {
      returned = fn.apply(context, [...args, callback]);
    } catch {
      finish(reject, new ExtensionApiError('api_error'));
      return;
    }
    if (returned && typeof returned.then === 'function') {
      returned.then(
        (value) => finish(resolve, value),
        () => finish(reject, new ExtensionApiError('api_error')),
      );
    }
  });
}

/** Invoke an API where no result is needed (e.g. alarms.create). */
async function invokeChrome(fn, context, ...args) {
  try {
    const returned = fn.apply(context, args);
    if (returned && typeof returned.then === 'function') {
      await returned;
    }
  } catch {
    throw new ExtensionApiError('api_error');
  }
}

function safeLog(event) {
  // Keep diagnostics fixed-vocabulary and argument-free: Cookie API objects,
  // API errors and native-host responses must never reach the console.
  console.info(`[RSSHub Cookie Sync] ${event}`);
}

/**
 * Load persisted state once. The promise is shared so concurrent callers (the
 * start-up load and an event handler waking the worker) cannot overwrite each
 * other's in-memory updates with a stale read.
 */
function loadState() {
  statePromise ??= (async () => {
    try {
      const result = await callChrome(
        chromeContext().storage.local.get,
        chromeContext().storage.local,
        STORAGE_KEY,
      );
      state = sanitizeState(result?.[STORAGE_KEY]);
    } catch {
      state = createDefaultState();
      safeLog('state_unavailable');
    }
    try {
      const activityResult = await callChrome(
        chromeContext().storage.local.get,
        chromeContext().storage.local,
        ACTIVITY_STORAGE_KEY,
      );
      activity = sanitizeActivity(activityResult?.[ACTIVITY_STORAGE_KEY]);
      if (activity.inProgress && !activeSyncPromise) {
        activity = { ...activity, inProgress: false };
      }
    } catch {
      activity = createDefaultActivity();
    }
    return state;
  })();
  return statePromise;
}

function persistActivity(nextActivity) {
  activity = sanitizeActivity(nextActivity);
  const snapshot = activity;
  activityWriteQueue = activityWriteQueue
    .catch(() => undefined)
    .then(async () => {
      try {
        await callChrome(
          chromeContext().storage.local.set,
          chromeContext().storage.local,
          { [ACTIVITY_STORAGE_KEY]: snapshot },
        );
      } catch {
        safeLog('activity_write_failed');
      }
    });
  return activityWriteQueue;
}

async function clearBadgeAlarm() {
  const alarms = chromeContext()?.alarms;
  if (!alarms?.clear) return;
  try {
    await invokeChrome(alarms.clear, alarms, BADGE_CLEAR_ALARM);
  } catch {
    // Ignore badge cleanup alarm failures.
  }
}

async function updateActionBadge(kind, title = '') {
  const action = chromeContext()?.action;
  if (!action) return;
  const invokeSafe = async (fn, ...args) => {
    if (typeof fn !== 'function') return;
    try {
      await invokeChrome(fn, action, ...args);
    } catch {
      // Ignore badge update failures in headless or unsupported environments.
    }
  };
  await clearBadgeAlarm();
  if (kind === 'syncing') {
    await invokeSafe(action.setBadgeBackgroundColor, { color: '#2563eb' });
    await invokeSafe(action.setBadgeText, { text: '…' });
    await invokeSafe(action.setTitle, { title: title || 'RSSHub Cookie Sync：后台同步中…' });
    return;
  }
  if (kind === 'ok') {
    await invokeSafe(action.setBadgeBackgroundColor, { color: '#15803d' });
    await invokeSafe(action.setBadgeText, { text: '✓' });
    await invokeSafe(action.setTitle, { title: title || 'RSSHub Cookie Sync：同步完成' });
    const alarms = chromeContext()?.alarms;
    if (alarms?.create) {
      try {
        await invokeChrome(alarms.create, alarms, BADGE_CLEAR_ALARM, { when: Date.now() + 6000 });
      } catch {
        // Ignore badge alarm scheduling failures.
      }
    }
    return;
  }
  if (kind === 'error') {
    await invokeSafe(action.setBadgeBackgroundColor, { color: '#b91c1c' });
    await invokeSafe(action.setBadgeText, { text: '!' });
    await invokeSafe(action.setTitle, { title: title || 'RSSHub Cookie Sync：部分站点需要处理' });
    return;
  }
  await invokeSafe(action.setBadgeText, { text: '' });
  await invokeSafe(action.setTitle, { title: title || 'RSSHub Cookie Sync' });
}

function persistState(nextState) {
  state = sanitizeState(nextState);
  const snapshot = state;
  stateWriteQueue = stateWriteQueue
    .catch(() => undefined)
    .then(async () => {
      try {
        await callChrome(
          chromeContext().storage.local.set,
          chromeContext().storage.local,
          { [STORAGE_KEY]: snapshot },
        );
      } catch {
        safeLog('state_write_failed');
      }
    });
  return stateWriteQueue;
}

async function recordProvider(provider, metadata) {
  const nextState = updateProviderState(state, provider, metadata);
  await persistState(nextState);
}

function permissionOriginsFor(provider) {
  return COOKIE_TARGETS[provider].permissionOrigins;
}

async function hasProviderPermission(provider) {
  try {
    const result = await callChrome(
      chromeContext().permissions.contains,
      chromeContext().permissions,
      { origins: permissionOriginsFor(provider) },
    );
    return result === true;
  } catch {
    throw new ExtensionApiError('permission_check_failed');
  }
}

async function collectProvider(provider) {
  let granted;
  try {
    granted = await hasProviderPermission(provider);
  } catch {
    return { error: 'permission_check_failed' };
  }
  if (!granted) return { error: 'permission_required' };

  if (provider === 'twitter') {
    for (const url of TWITTER_URLS) {
      try {
        const records = await callChrome(chromeContext().cookies.getAll, chromeContext().cookies, { url });
        const header = twitterCookieHeader(records, new URL(url).hostname);
        if (header) return { header };
      } catch {
        return { error: 'cookie_read_failed' };
      }
    }
    return { error: 'missing_cookie' };
  }
  let records;
  try {
    records = await callChrome(
      chromeContext().cookies.getAll,
      chromeContext().cookies,
      { url: COOKIE_TARGETS[provider].url },
    );
  } catch {
    return { error: 'cookie_read_failed' };
  }

  const selected = applicableCookies(provider, records);
  if (selected.length === 0) return { error: 'missing_cookie' };
  let header;
  try {
    header = serializeCookieHeader(selected);
  } catch {
    return { error: 'malformed_cookie' };
  }
  if (!header) return { error: 'missing_cookie' };
  return { header };
}

async function sendNativePayload(payload) {
  return callChrome(
    chromeContext().runtime.sendNativeMessage,
    chromeContext().runtime,
    NATIVE_HOST_NAME,
    payload,
  );
}

/**
 * Send a non-Cookie control request to the Native Host.  Connection settings
 * are deliberately kept in the host's local config file, not in extension
 * storage; the control response is reduced before it reaches the options UI.
 */
async function sendNativeControl(payload) {
  const response = await callChrome(
    chromeContext().runtime.sendNativeMessage,
    chromeContext().runtime,
    NATIVE_HOST_NAME,
    payload,
  );
  return sanitizeNativeConfigResponse(response);
}

async function getNativeConfig() {
  try {
    return await sendNativeControl(createGetNativeConfigMessage());
  } catch {
    return { ok: false, error: 'native_host_unavailable' };
  }
}

async function setNativeConfig(config) {
  let payload;
  try {
    payload = createSetNativeConfigMessage(config);
  } catch {
    return { ok: false, error: 'configuration_invalid' };
  }
  try {
    return await sendNativeControl(payload);
  } catch {
    return { ok: false, error: 'native_host_unavailable' };
  }
}

function localFailureResult(reason) {
  if (reason === 'permission_required') {
    return { status: 'permission_required', reason: 'permission_denied' };
  }
  if (reason === 'missing_cookie') {
    return { status: 'missing_cookie', reason: 'missing_cookie' };
  }
  return { status: 'retryable_error', reason };
}

const DIAGNOSTIC_KEY = 'rsshubCookieSyncDiagnostics';
let diagnosticQueue = Promise.resolve();

async function readDiagnostics() {
  const stored = await callChrome(chromeContext().storage.local.get, chromeContext().storage.local, DIAGNOSTIC_KEY);
  return sanitizeDiagnosticLog(stored?.[DIAGNOSTIC_KEY]);
}

function updateDiagnostics(update) {
  const run = diagnosticQueue.then(async () => {
    const entries = update(await readDiagnostics());
    await callChrome(chromeContext().storage.local.set, chromeContext().storage.local, { [DIAGNOSTIC_KEY]: sanitizeDiagnosticLog(entries) });
  });
  diagnosticQueue = run.catch(() => undefined);
  return run;
}

async function logDiagnostic(entry) {
  try {
    await updateDiagnostics((entries) => [...entries, { ...entry, time: Date.now() }]);
  } catch {
    // Diagnostic storage failure must not prevent credential sync.
  }
}

async function logCompleteDiagnostic(provider, trigger, startedAt) {
  const result = state.providers[provider];
  await logDiagnostic({
    provider,
    trigger,
    stage: 'complete',
    status: result.lastResult ?? 'retryable_error',
    reason: result.lastReason,
    durationMs: Date.now() - startedAt,
  });
}

async function performBatchSync(providers, reason) {
  const trigger = reason === 'manual' ? 'manual' : 'automatic';
  const batchStartedAt = Date.now();
  await persistActivity({
    inProgress: true,
    trigger,
    providers: [...providers],
    startedAt: batchStartedAt,
    completedAt: null,
    summary: null,
  });
  if (trigger === 'manual') {
    await updateActionBadge('syncing');
  }

  const startedAtByProvider = new Map();
  const toUpload = {};
  const results = {};

  for (const provider of providers) {
    const started = Date.now();
    startedAtByProvider.set(provider, started);
    await logDiagnostic({ provider, trigger, stage: 'collect', status: 'started' });

    const collection = await collectProvider(provider);
    if (collection.error) {
      await recordProvider(provider, {
        result: localFailureResult(collection.error),
        now: started,
      });
      await logCompleteDiagnostic(provider, trigger, started);
      results[provider] = { status: collection.error };
      continue;
    }

    let header = collection.header;
    if (provider === 'zhihu') {
      const prepared = prepareZhihuSyncHeader(header);
      if (prepared.error) {
        await recordProvider(provider, {
          result: localFailureResult(prepared.error),
          now: started,
        });
        await logCompleteDiagnostic(provider, trigger, started);
        results[provider] = { status: 'retryable_error', reason: prepared.error };
        continue;
      }
      header = prepared.header;
    } else if (provider === 'weibo') {
      const prepared = prepareWeiboSyncHeader(header);
      if (prepared.error) {
        await recordProvider(provider, {
          result: localFailureResult(prepared.error),
          now: started,
        });
        await logCompleteDiagnostic(provider, trigger, started);
        results[provider] = {
          status: prepared.error === 'missing_cookie' ? 'missing_cookie' : 'retryable_error',
          reason: prepared.error,
        };
        continue;
      }
      header = prepared.header;
    }

    let hash;
    try {
      hash = await sha256Hex(header);
    } catch {
      await recordProvider(provider, {
        result: { status: 'retryable_error', reason: 'hashing_failed' },
        now: started,
      });
      await logCompleteDiagnostic(provider, trigger, started);
      results[provider] = { status: 'hashing_failed' };
      continue;
    }

    if (canSkipUpload(state.providers[provider], hash, reason, started)) {
      // Same Cookie the server already confirmed: record the check, skip SSH.
      await recordProvider(provider, { hash, now: started });
      await logCompleteDiagnostic(provider, trigger, started);
      results[provider] = {
        status: state.providers[provider].lastResult,
        reason: 'unchanged_skipped',
        reasonSource: reason,
      };
      continue;
    }

    toUpload[provider] = { header, hash };
  }

  const uploadProviders = Object.keys(toUpload);
  if (uploadProviders.length > 0) {
    if (trigger === 'automatic') {
      await updateActionBadge('syncing');
    }
    for (const provider of uploadProviders) {
      await logDiagnostic({ provider, trigger, stage: 'native', status: 'started' });
    }
    const headerMap = Object.fromEntries(
      uploadProviders.map((provider) => [provider, toUpload[provider].header]),
    );
    let response;
    let nativeFailed = false;
    try {
      const payload = { ...createSyncPayload(headerMap), diagnostics: true };
      response = await sendNativePayload(payload);
    } catch {
      nativeFailed = true;
    }

    const finishedAt = Date.now();
    for (const provider of uploadProviders) {
      const { hash } = toUpload[provider];
      if (nativeFailed) {
        await recordProvider(provider, {
          hash,
          result: { status: 'retryable_error', reason: 'native_host_unavailable' },
          now: finishedAt,
        });
        await logCompleteDiagnostic(provider, trigger, startedAtByProvider.get(provider));
        results[provider] = { status: 'native_host_unavailable' };
      } else {
        const result = sanitizeHostResult(response, provider);
        await recordProvider(provider, {
          hash,
          result,
          now: finishedAt,
        });
        await logCompleteDiagnostic(provider, trigger, startedAtByProvider.get(provider));
        results[provider] = { status: result.status, reason: result.reason, reasonSource: reason };
      }
    }
  }

  const succeeded = providers.filter(
    (provider) => ACCEPTED_SYNC_RESULTS.has(state.providers[provider]?.lastResult),
  ).length;
  const allOk = providers.length > 0 && succeeded === providers.length;
  await persistActivity({
    inProgress: false,
    trigger,
    providers: [...providers],
    startedAt: batchStartedAt,
    completedAt: Date.now(),
    summary: { succeeded, total: providers.length, allOk },
  });
  if (trigger === 'manual' || uploadProviders.length > 0 || !allOk) {
    await updateActionBadge(
      allOk ? 'ok' : 'error',
      allOk ? 'RSSHub Cookie Sync：同步完成' : 'RSSHub Cookie Sync：部分站点需要处理',
    );
  }
  return results;
}

function enqueueSync(task) {
  const run = syncQueue.then(task, task);
  syncQueue = run.catch(() => undefined);
  return run;
}

function trackSync(promise) {
  activeSyncPromise = promise;
  return promise.finally(() => {
    if (activeSyncPromise === promise) {
      activeSyncPromise = null;
    }
  });
}

function automaticSync(reason, providers = PROVIDERS) {
  return trackSync(enqueueSync(async () => {
    await loadState();
    if (!state.enabled) return { status: 'paused' };
    return performBatchSync(providers, reason);
  }));
}

function manualSync(providers = PROVIDERS) {
  return trackSync(enqueueSync(async () => {
    await loadState();
    return performBatchSync(providers, 'manual');
  }));
}

/**
 * Read one provider's current Cookie only for an explicit popup copy action.
 * This path intentionally does not hash, upload, or persist the header.
 */
async function cookieForCopy(provider) {
  if (!PROVIDERS.includes(provider)) return { ok: false, error: 'invalid_provider' };
  const collection = await collectProvider(provider);
  if (collection.error) return { ok: false, error: collection.error };
  return { ok: true, provider, cookieHeader: collection.header };
}

async function ensureAlarm(alarms, name, periodInMinutes, createInfo, forceRecreate) {
  if (!forceRecreate && typeof alarms.get === 'function') {
    try {
      const existing = await callChrome(alarms.get, alarms, name);
      if (existing && existing.periodInMinutes === periodInMinutes) {
        return;
      }
    } catch {
      // Fall through and recreate the alarm if reading fails.
    }
  }
  await invokeChrome(alarms.create, alarms, name, createInfo);
}

async function ensurePeriodicAlarm({ forceRecreate = false } = {}) {
  const alarms = chromeContext()?.alarms;
  if (!alarms?.create) return;
  try {
    await ensureAlarm(
      alarms,
      PERIODIC_ALARM,
      PERIODIC_SYNC_MINUTES,
      { periodInMinutes: PERIODIC_SYNC_MINUTES },
      forceRecreate,
    );
    await ensureAlarm(
      alarms,
      KEEPALIVE_ALARM,
      KEEPALIVE_INTERVAL_MINUTES,
      { delayInMinutes: 2, periodInMinutes: KEEPALIVE_INTERVAL_MINUTES },
      forceRecreate,
    );
  } catch {
    safeLog('alarm_setup_failed');
  }
}

async function setKeepAliveTabId(tabId) {
  try {
    await callChrome(
      chromeContext().storage.local.set,
      chromeContext().storage.local,
      { [KEEPALIVE_TAB_STORAGE_KEY]: Number.isInteger(tabId) ? tabId : null },
    );
  } catch {
    // Best-effort cleanup tracking only.
  }
}

async function cleanupOrphanKeepAliveTab() {
  const browser = chromeContext();
  try {
    const stored = await callChrome(
      browser.storage.local.get,
      browser.storage.local,
      KEEPALIVE_TAB_STORAGE_KEY,
    );
    const tabId = stored?.[KEEPALIVE_TAB_STORAGE_KEY];
    if (Number.isInteger(tabId) && typeof browser?.tabs?.remove === 'function') {
      try {
        await callChrome(browser.tabs.remove, browser.tabs, tabId);
      } catch {
        // Tab may already have been closed by the user or a previous cleanup.
      }
    }
    if (tabId !== null && tabId !== undefined) {
      await setKeepAliveTabId(null);
    }
  } catch {
    // Ignore cleanup errors.
  }
}

async function keepAliveFetch(url, timeoutMs = 15000) {
  if (typeof globalThis.fetch !== 'function') return false;
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => { controller.abort(); }, timeoutMs) : null;
  try {
    const response = await globalThis.fetch(url, {
      method: 'GET',
      credentials: 'include',
      cache: 'no-store',
      ...(controller ? { signal: controller.signal } : {}),
    });
    return Boolean(response && response.ok);
  } catch {
    return false;
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

async function checkWeiboSession(timeoutMs = 15000) {
  if (typeof globalThis.fetch !== 'function') return 'transient';
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => { controller.abort(); }, timeoutMs) : null;
  try {
    const response = await globalThis.fetch(WEIBO_CONFIG_URL, {
      method: 'GET',
      credentials: 'include',
      cache: 'no-store',
      headers: {
        Accept: 'application/json, text/plain, */*',
        'MWeibo-Pwa': '1',
        'X-Requested-With': 'XMLHttpRequest',
      },
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (!response) return 'transient';
    let payload = null;
    if (typeof response.json === 'function') {
      try {
        payload = await response.json();
      } catch {
        payload = null;
      }
    }
    return classifyWeiboConfigResponse(response.status, payload);
  } catch {
    return 'transient';
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

function waitForTabSettle(tabId, { settleMs = 5000, maxWaitMs = 25000, cookieSettleMs = 1500 } = {}) {
  const browser = chromeContext();
  const tabs = browser?.tabs;
  const cookies = browser?.cookies;
  if (!tabs?.onUpdated?.addListener) {
    return new Promise((resolve) => setTimeout(() => resolve({ cookieUpdated: false }), Math.min(maxWaitMs, 1000)));
  }
  return new Promise((resolve) => {
    let settled = false;
    let cookieUpdated = false;
    let maxTimer = null;
    let settleTimer = null;

    const clearSettleTimer = () => {
      if (settleTimer !== null) {
        clearTimeout(settleTimer);
        settleTimer = null;
      }
    };

    const scheduleSettle = (delayMs) => {
      clearSettleTimer();
      if (delayMs <= 0) {
        finish();
        return;
      }
      settleTimer = setTimeout(finish, delayMs);
    };

    const onUpdated = (updatedTabId, changeInfo) => {
      if (updatedTabId !== tabId) return;
      if (changeInfo?.status === 'loading') {
        // Multi-hop SSO redirects (<meta refresh> / location.replace) start a
        // new navigation after an earlier complete event; cancel early close.
        clearSettleTimer();
        return;
      }
      if (changeInfo?.status === 'complete') {
        scheduleSettle(cookieUpdated ? Math.min(settleMs, cookieSettleMs) : settleMs);
      }
    };
    const onRemoved = (removedTabId) => {
      if (removedTabId === tabId) {
        finish();
      }
    };
    const onCookieChanged = (changeInfo) => {
      if (!changeInfo || changeInfo.removed === true) return;
      const cookie = changeInfo.cookie;
      if (!cookie || typeof cookie !== 'object') return;
      if (cookie.name !== 'SUB' && cookie.name !== 'SSOLoginState') return;
      try {
        if (isSyncRelevantCookieChange('weibo', cookie)) {
          cookieUpdated = true;
          scheduleSettle(Math.min(settleMs, cookieSettleMs));
        }
      } catch {
        // Ignore malformed cookie change events.
      }
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      if (maxTimer !== null) clearTimeout(maxTimer);
      clearSettleTimer();
      try {
        tabs.onUpdated?.removeListener?.(onUpdated);
        tabs.onRemoved?.removeListener?.(onRemoved);
        cookies?.onChanged?.removeListener?.(onCookieChanged);
      } catch {
        // Ignore listener teardown issues.
      }
      resolve({ cookieUpdated });
    };

    tabs.onUpdated.addListener(onUpdated);
    tabs.onRemoved?.addListener?.(onRemoved);
    cookies?.onChanged?.addListener?.(onCookieChanged);
    maxTimer = setTimeout(finish, maxWaitMs);
    if (typeof tabs.get === 'function') {
      void callChrome(tabs.get, tabs, tabId).then(
        (tab) => {
          if (tab?.status === 'complete' && settleTimer === null) {
            scheduleSettle(cookieUpdated ? Math.min(settleMs, cookieSettleMs) : settleMs);
          }
        },
        () => {
          finish();
        },
      );
    }
  });
}

async function keepAliveWeiboTab({ url = weiboSsoRenewUrl(), settleMs = 5000, maxWaitMs = 25000 } = {}) {
  const browser = chromeContext();
  if (typeof browser?.tabs?.create !== 'function' || typeof browser?.tabs?.remove !== 'function') {
    return { ok: false, skipped: true };
  }
  let windowId;
  if (typeof browser?.windows?.getAll === 'function') {
    try {
      const windows = await callChrome(browser.windows.getAll, browser.windows, { windowTypes: ['normal'] });
      if (!Array.isArray(windows) || windows.length === 0) {
        return { ok: false, skipped: true };
      }
      const chosen = windows.find((win) => win.focused && Number.isInteger(win.id))
        ?? windows.find((win) => Number.isInteger(win.id));
      windowId = chosen?.id;
    } catch {
      return { ok: false, skipped: true };
    }
  }

  let tab;
  try {
    tab = await callChrome(browser.tabs.create, browser.tabs, {
      url,
      active: false,
      ...(windowId !== undefined ? { windowId } : {}),
    });
  } catch {
    return { ok: false };
  }
  if (!Number.isInteger(tab?.id)) {
    return { ok: false };
  }

  await setKeepAliveTabId(tab.id);
  try {
    await invokeChrome(browser.alarms.create, browser.alarms, KEEPALIVE_TAB_CLEANUP_ALARM, {
      when: Date.now() + 60 * 1000,
    });
  } catch {
    // Ignore cleanup alarm scheduling errors.
  }

  try {
    const settleResult = await waitForTabSettle(tab.id, { settleMs, maxWaitMs });
    return { ok: true, cookieUpdated: settleResult?.cookieUpdated === true };
  } finally {
    try {
      await callChrome(browser.tabs.remove, browser.tabs, tab.id);
    } catch {
      // Tab may have already closed.
    }
    await setKeepAliveTabId(null);
    try {
      await invokeChrome(browser.alarms.clear, browser.alarms, KEEPALIVE_TAB_CLEANUP_ALARM);
    } catch {
      // Ignore cleanup alarm clear errors.
    }
  }
}

async function readWeiboSessionSnapshot() {
  const collection = await collectProvider('weibo');
  if (collection.error) return { issuedAtMs: null, hash: null };
  const prepared = prepareWeiboSyncHeader(collection.header);
  if (prepared.error) return { issuedAtMs: null, hash: null };
  const issuedAtMs = parseWeiboSessionIssuedAtMs(prepared.header);
  let hash = null;
  try {
    hash = await sha256Hex(prepared.header);
  } catch {
    hash = null;
  }
  return { issuedAtMs, hash };
}

async function keepAliveProvider(provider, options = {}) {
  const { force = false, settleMs, maxWaitMs } = options;
  let granted = false;
  try {
    granted = await hasProviderPermission(provider);
  } catch {
    return { status: 'permission_check_failed' };
  }
  if (!granted) return { status: 'permission_required' };

  if (provider === 'weibo') {
    const preSnapshot = await readWeiboSessionSnapshot();
    const now = Date.now();
    let sessionStatus = 'logged_out';
    let decision = { renew: true, reason: 'forced' };
    if (!force) {
      sessionStatus = await checkWeiboSession();
      decision = shouldRenewWeiboSession({
        sessionStatus,
        issuedAtMs: preSnapshot.issuedAtMs,
        lastTabAt: state.providers.weibo?.lastKeepAliveTabAt,
        now,
        force: false,
      });
    }
    if (!decision.renew) {
      if (sessionStatus === 'logged_in') {
        await recordProvider('weibo', { lastKeepAliveAt: now });
        return { status: 'ok', reason: decision.reason };
      }
      return { status: decision.reason === 'cooldown' ? 'cooldown' : 'error', reason: decision.reason };
    }

    const startedAt = Date.now();
    await logDiagnostic({ provider: 'weibo', trigger: 'automatic', stage: 'keepalive', status: 'started' });
    const tabResult = await keepAliveWeiboTab({
      url: weiboSsoRenewUrl(startedAt),
      ...(settleMs !== undefined ? { settleMs } : {}),
      ...(maxWaitMs !== undefined ? { maxWaitMs } : {}),
    });
    if (tabResult.skipped) {
      await logDiagnostic({
        provider: 'weibo',
        trigger: 'automatic',
        stage: 'keepalive',
        status: 'skipped',
        reason: 'weibo_no_window',
        durationMs: Date.now() - startedAt,
      });
      return { status: 'skipped_no_window' };
    }
    if (!tabResult.ok) {
      await logDiagnostic({
        provider: 'weibo',
        trigger: 'automatic',
        stage: 'keepalive',
        status: 'retryable_error',
        reason: 'weibo_renew_unconfirmed',
        durationMs: Date.now() - startedAt,
      });
      return { status: 'error' };
    }

    const completedAt = Date.now();
    const postStatus = await checkWeiboSession();
    const postSnapshot = await readWeiboSessionSnapshot();
    const rotated = Boolean(postSnapshot.hash && postSnapshot.hash !== preSnapshot.hash);
    if (postStatus === 'logged_in' || rotated) {
      const successReason = decision.reason === 'expired'
        ? 'weibo_expired_renew'
        : 'weibo_proactive_renew';
      await recordProvider('weibo', {
        lastKeepAliveAt: completedAt,
        lastKeepAliveTabAt: completedAt,
      });
      await logDiagnostic({
        provider: 'weibo',
        trigger: 'automatic',
        stage: 'keepalive',
        status: 'ok',
        reason: successReason,
        durationMs: completedAt - startedAt,
      });
      void automaticSync('keepalive:weibo', ['weibo']);
      return { status: 'ok', reason: successReason };
    }

    await recordProvider('weibo', { lastKeepAliveTabAt: completedAt });
    await logDiagnostic({
      provider: 'weibo',
      trigger: 'automatic',
      stage: 'keepalive',
      status: 'retryable_error',
      reason: 'weibo_renew_unconfirmed',
      durationMs: completedAt - startedAt,
    });
    return { status: 'error', reason: 'weibo_renew_unconfirmed' };
  }

  const ok = await keepAliveFetch(KEEPALIVE_URLS[provider]);
  if (!ok) return { status: 'error' };
  await recordProvider(provider, { lastKeepAliveAt: Date.now() });
  void automaticSync(`keepalive:${provider}`, [provider]);
  return { status: 'ok' };
}

function runKeepAlive({ providers = PROVIDERS, force = false, settleMs, maxWaitMs } = {}) {
  if (keepAlivePromise && !force) return keepAlivePromise;
  const run = (keepAlivePromise ? keepAlivePromise.catch(() => undefined) : Promise.resolve()).then(async () => {
    await loadState();
    if (!state.enabled || !state.keepAliveEnabled) {
      return { status: 'paused' };
    }
    const results = {};
    for (const provider of providers) {
      const now = Date.now();
      if (!force && !isKeepAliveDue(state.providers[provider], provider, now)) {
        results[provider] = { status: 'not_due' };
        continue;
      }
      results[provider] = await keepAliveProvider(provider, {
        force,
        ...(settleMs !== undefined ? { settleMs } : {}),
        ...(maxWaitMs !== undefined ? { maxWaitMs } : {}),
      });
    }
    return results;
  });
  keepAlivePromise = run.finally(() => {
    if (keepAlivePromise === run) {
      keepAlivePromise = null;
    }
  });
  return keepAlivePromise;
}

async function scheduleDebounce(provider) {
  const alarmName = `${DEBOUNCE_PREFIX}${provider}`;
  const now = Date.now();
  if (!debounceBurstStart.has(provider)) debounceBurstStart.set(provider, now);
  try {
    await invokeChrome(
      chromeContext().alarms.clear,
      chromeContext().alarms,
      alarmName,
    );
    await invokeChrome(
      chromeContext().alarms.create,
      chromeContext().alarms,
      alarmName,
      { when: debounceFireAt(now, debounceBurstStart.get(provider), DEFAULT_DEBOUNCE_MS) },
    );
  } catch {
    safeLog('debounce_setup_failed');
  }
}

async function getPermissionsStatus() {
  const entries = await Promise.all(
    PROVIDERS.map(async (provider) => {
      try {
        return [provider, await hasProviderPermission(provider)];
      } catch {
        return [provider, false];
      }
    }),
  );
  return Object.fromEntries(entries);
}

async function getStatus() {
  await loadState();
  return {
    enabled: state.enabled,
    keepAliveEnabled: state.keepAliveEnabled,
    permissions: await getPermissionsStatus(),
    providers: state.providers,
    activity,
  };
}

async function setKeepAliveEnabled(enabled) {
  await loadState();
  const nextState = { ...state, keepAliveEnabled: enabled === true };
  await persistState(nextState);
  return getStatus();
}

async function startBackgroundManualSync(providers = PROVIDERS) {
  await loadState();
  if (!activeSyncPromise) {
    await persistActivity({
      inProgress: true,
      trigger: 'manual',
      providers: [...providers],
      startedAt: Date.now(),
      completedAt: null,
      summary: null,
    });
    await updateActionBadge('syncing');
    void manualSync(providers);
  }
  return { ok: true, started: true, ...(await getStatus()) };
}

async function setEnabled(enabled) {
  await loadState();
  const nextState = { ...state, enabled: enabled === true };
  await persistState(nextState);
  if (nextState.enabled) {
    void automaticSync('enabled');
  }
  return getStatus();
}

async function handleMessage(message) {
  if (!message || typeof message.type !== 'string') {
    return { ok: false, error: 'invalid_request' };
  }
  switch (message.type) {
    case 'get-status':
      return { ok: true, ...(await getStatus()) };
    case 'get-native-config':
      return getNativeConfig();
    case 'set-native-config':
      return setNativeConfig(message.config);
    case 'copy-cookie':
      return cookieForCopy(message.provider);
    case 'get-diagnostics':
      await diagnosticQueue;
      return { ok: true, entries: await readDiagnostics() };
    case 'clear-diagnostics':
      await updateDiagnostics(() => []);
      return { ok: true };
    case 'start-sync':
      if (message.provider !== undefined && !PROVIDERS.includes(message.provider)) {
        return { ok: false, error: 'invalid_provider' };
      }
      return startBackgroundManualSync(message.provider ? [message.provider] : PROVIDERS);
    case 'sync-provider':
      if (!PROVIDERS.includes(message.provider)) return { ok: false, error: 'invalid_provider' };
      await manualSync([message.provider]);
      return { ok: true, ...(await getStatus()) };
    case 'sync-now':
      await manualSync();
      return { ok: true, ...(await getStatus()) };
    case 'set-enabled':
      return { ok: true, ...(await setEnabled(message.enabled)) };
    case 'set-keepalive-enabled':
      return { ok: true, ...(await setKeepAliveEnabled(message.enabled)) };
    case 'run-keepalive': {
      if (message.provider !== undefined && !PROVIDERS.includes(message.provider)) {
        return { ok: false, error: 'invalid_provider' };
      }
      const settleMs = Number.isFinite(message.settleMs) ? Math.max(0, Math.min(message.settleMs, 10000)) : undefined;
      await runKeepAlive({
        providers: message.provider ? [message.provider] : PROVIDERS,
        force: true,
        ...(settleMs !== undefined ? { settleMs } : {}),
      });
      return { ok: true, ...(await getStatus()) };
    }
    default:
      return { ok: false, error: 'unsupported_request' };
  }
}

function registerListeners() {
  const browser = chromeContext();
  if (!browser?.runtime || !browser.alarms || !browser.cookies) return;

  browser.runtime.onInstalled?.addListener(() => {
    void ensurePeriodicAlarm({ forceRecreate: true }).then(() => automaticSync('installed'));
  });
  browser.runtime.onStartup?.addListener(() => {
    void cleanupOrphanKeepAliveTab();
    void ensurePeriodicAlarm({ forceRecreate: true });
    void automaticSync('startup');
  });
  browser.alarms.onAlarm?.addListener((alarm) => {
    if (!alarm || typeof alarm.name !== 'string') return;
    if (alarm.name === PERIODIC_ALARM) {
      void automaticSync('periodic');
      return;
    }
    if (alarm.name === KEEPALIVE_ALARM) {
      void runKeepAlive();
      return;
    }
    if (alarm.name === KEEPALIVE_TAB_CLEANUP_ALARM) {
      void cleanupOrphanKeepAliveTab();
      return;
    }
    if (alarm.name === BADGE_CLEAR_ALARM) {
      void updateActionBadge('clear');
      return;
    }
    const provider = parseDebounceAlarm(alarm.name);
    if (provider) {
      debounceBurstStart.delete(provider);
      void automaticSync(`cookie_changed:${provider}`, [provider]);
    }
  });
  browser.cookies.onChanged?.addListener((changeInfo) => {
    void (async () => {
      await loadState();
      if (!state.enabled || !changeInfo?.cookie || typeof changeInfo.cookie !== 'object') return;
      for (const provider of PROVIDERS) {
        try {
          if (isSyncRelevantCookieChange(provider, changeInfo.cookie)) {
            await scheduleDebounce(provider);
          }
        } catch {
          // A malformed event is ignored. It is never logged with its contents.
        }
      }
    })();
  });
  browser.runtime.onMessage?.addListener((message, _sender, sendResponse) => {
    void handleMessage(message).then(
      (response) => sendResponse(response),
      () => sendResponse({ ok: false, error: 'internal_error' }),
    );
    return true;
  });
}

registerListeners();
void loadState().then(ensurePeriodicAlarm);
