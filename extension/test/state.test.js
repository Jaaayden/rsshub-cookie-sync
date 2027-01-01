import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_DEBOUNCE_MS,
  KEEPALIVE_PERIOD_MS,
  MAX_DEBOUNCE_WAIT_MS,
  WEIBO_EXPIRED_TAB_COOLDOWN_MS,
  WEIBO_PROACTIVE_RENEW_AGE_MS,
  WEIBO_PROACTIVE_TAB_COOLDOWN_MS,
  createDefaultActivity,
  createDefaultState,
  UPLOAD_REFRESH_MS,
  canSkipUpload,
  debounceFireAt,
  isKeepAliveDue,
  nextDebounceAt,
  parseDebounceAlarm,
  sanitizeActivity,
  sanitizeState,
  shouldRenewWeiboSession,
  updateProviderState,
} from '../lib/state.js';

test('default and persisted state contain metadata only', () => {
  const state = createDefaultState();
  assert.equal(state.enabled, true);
  assert.equal(state.providers.zhihu.hash, null);
  assert.equal(Object.hasOwn(state.providers.zhihu, 'cookieHeader'), false);

  const sanitized = sanitizeState({
    enabled: false,
    providers: {
      zhihu: {
        hash: 'a'.repeat(64),
        lastSyncAt: 123,
        lastResult: 'promoted',
        lastReason: 'ok',
        cookieHeader: 'secret=never-persist',
      },
      weibo: { hash: 'not-a-hash', lastReason: 'secret=leak' },
    },
  });
  assert.equal(sanitized.enabled, false);
  assert.deepEqual(sanitized.providers.zhihu, {
    hash: 'a'.repeat(64),
    lastSyncAt: 123,
    lastUploadAt: null,
    lastKeepAliveAt: null,
    lastKeepAliveTabAt: null,
    lastResult: 'promoted',
    lastReason: 'ok',
  });
  assert.equal(sanitized.keepAliveEnabled, true);
  assert.equal(sanitized.providers.weibo.hash, null);
  assert.equal(sanitized.providers.weibo.lastReason, null);
  assert.equal(JSON.stringify(sanitized).includes('secret'), false);
});

test('provider updates persist hash and safe status but never a Cookie header', () => {
  const state = updateProviderState(createDefaultState(), 'zhihu', {
    hash: 'b'.repeat(64),
    result: { status: 'candidate_saved', reason: 'ok' },
    now: 1700000000000,
    cookieHeader: 'z_c0=must-not-persist',
  });
  assert.deepEqual(state.providers.zhihu, {
    hash: 'b'.repeat(64),
    lastSyncAt: 1700000000000,
    lastUploadAt: null,
    lastKeepAliveAt: null,
    lastKeepAliveTabAt: null,
    lastResult: 'candidate_saved',
    lastReason: 'ok',
  });
  assert.equal(JSON.stringify(state).includes('must-not-persist'), false);
});

test('debounce deadline and alarm parsing are deterministic', () => {
  assert.equal(nextDebounceAt(1000), 1000 + DEFAULT_DEBOUNCE_MS);
  assert.equal(nextDebounceAt(1000, 0), 1000);
  assert.equal(parseDebounceAlarm('rsshub-cookie-sync:debounce:zhihu'), 'zhihu');
  assert.equal(parseDebounceAlarm('rsshub-cookie-sync:debounce:weibo'), 'weibo');
  assert.equal(parseDebounceAlarm('rsshub-cookie-sync:debounce:tiktok'), null);
  assert.equal(parseDebounceAlarm('periodic'), null);
  assert.throws(() => nextDebounceAt(Number.NaN), /finite/);
});

test('a burst of cookie changes cannot postpone the debounced sync forever', () => {
  const start = 1_000_000;
  // The first change schedules the normal delay.
  assert.equal(debounceFireAt(start, start), start + DEFAULT_DEBOUNCE_MS);
  // Later changes keep pushing it back...
  const later = start + MAX_DEBOUNCE_WAIT_MS - 30_000;
  assert.equal(debounceFireAt(later, start), start + MAX_DEBOUNCE_WAIT_MS);
  // ...but never beyond the cap, and never into the past.
  const tooLate = start + MAX_DEBOUNCE_WAIT_MS + 5_000;
  assert.equal(debounceFireAt(tooLate, start), tooLate);
  // Without a recorded burst start the window starts now.
  assert.equal(debounceFireAt(start, undefined), start + DEFAULT_DEBOUNCE_MS);
});

test('an unchanged Cookie is only re-uploaded on start-up, manual sync or after the refresh interval', () => {
  const hash = 'c'.repeat(64);
  const now = 10 * UPLOAD_REFRESH_MS;
  let state = updateProviderState(createDefaultState(), 'zhihu', {
    hash,
    result: { status: 'unchanged', reason: 'direct_sync' },
    now: now - 1000,
  });
  const provider = state.providers.zhihu;
  assert.equal(provider.lastUploadAt, now - 1000);

  assert.equal(canSkipUpload(provider, hash, 'periodic', now), true);
  assert.equal(canSkipUpload(provider, hash, 'cookie_changed:zhihu', now), true);
  assert.equal(canSkipUpload(provider, hash, 'keepalive:weibo', now), true);
  // Different Cookie, or a trigger that must always reach the server.
  assert.equal(canSkipUpload(provider, 'd'.repeat(64), 'periodic', now), false);
  for (const reason of ['startup', 'installed', 'enabled', 'manual']) {
    assert.equal(canSkipUpload(provider, hash, reason, now), false, reason);
  }
  // The confirmation is too old.
  assert.equal(canSkipUpload(provider, hash, 'periodic', now - 1000 + UPLOAD_REFRESH_MS), false);
  // A failed or unconfirmed last result is never skipped.
  for (const status of ['retryable_error', 'candidate_saved', 'rejected_invalid']) {
    state = updateProviderState(state, 'zhihu', { hash, result: { status }, now: now - 500 });
    assert.equal(canSkipUpload(state.providers.zhihu, hash, 'periodic', now), false, status);
  }
  // A check that fails does not advance the confirmation time.
  assert.equal(state.providers.zhihu.lastUploadAt, now - 1000);
});

test('activity state sanitizes metadata only and strips arbitrary fields', () => {
  assert.deepEqual(createDefaultActivity(), {
    inProgress: false,
    trigger: null,
    providers: [],
    startedAt: null,
    completedAt: null,
    summary: null,
  });
  const cleaned = sanitizeActivity({
    inProgress: true,
    trigger: 'manual',
    providers: ['zhihu', 'evil', 'zhihu', 'weibo'],
    startedAt: 1700000000000,
    completedAt: -1,
    summary: { succeeded: 1, total: 2, allOk: false },
    cookieHeader: 'secret=drop',
  });
  assert.deepEqual(cleaned, {
    inProgress: true,
    trigger: 'manual',
    providers: ['zhihu', 'weibo'],
    startedAt: 1700000000000,
    completedAt: null,
    summary: { succeeded: 1, total: 2, allOk: false },
  });
  assert.equal(JSON.stringify(cleaned).includes('secret'), false);
});

test('isKeepAliveDue respects per-provider intervals', () => {
  const now = 10_000_000_000;
  assert.equal(KEEPALIVE_PERIOD_MS.weibo, 25 * 60 * 1000);
  assert.equal(isKeepAliveDue({ lastKeepAliveAt: null }, 'weibo', now), true);
  assert.equal(isKeepAliveDue({ lastKeepAliveAt: now - KEEPALIVE_PERIOD_MS.zhihu + 1000 }, 'zhihu', now), false);
  assert.equal(isKeepAliveDue({ lastKeepAliveAt: now - KEEPALIVE_PERIOD_MS.zhihu }, 'zhihu', now), true);
  assert.equal(isKeepAliveDue({ lastKeepAliveAt: now - KEEPALIVE_PERIOD_MS.weibo + 1000 }, 'weibo', now), false);
  assert.equal(isKeepAliveDue({ lastKeepAliveAt: now - KEEPALIVE_PERIOD_MS.weibo }, 'weibo', now), true);
});

test('shouldRenewWeiboSession enforces proactive 5-day renewal and cooldowns', () => {
  const now = 1_800_000_000_000;
  assert.deepEqual(shouldRenewWeiboSession({ sessionStatus: 'transient', force: true, now }), {
    renew: true,
    reason: 'forced',
  });
  assert.deepEqual(
    shouldRenewWeiboSession({
      sessionStatus: 'logged_in',
      issuedAtMs: now - WEIBO_PROACTIVE_RENEW_AGE_MS + 1000,
      now,
    }),
    { renew: false, reason: 'healthy' },
  );
  assert.deepEqual(
    shouldRenewWeiboSession({
      sessionStatus: 'logged_in',
      issuedAtMs: now - WEIBO_PROACTIVE_RENEW_AGE_MS,
      lastTabAt: now - WEIBO_PROACTIVE_TAB_COOLDOWN_MS,
      now,
    }),
    { renew: true, reason: 'proactive_age' },
  );
  assert.deepEqual(
    shouldRenewWeiboSession({
      sessionStatus: 'logged_in',
      issuedAtMs: now - WEIBO_PROACTIVE_RENEW_AGE_MS,
      lastTabAt: now - WEIBO_PROACTIVE_TAB_COOLDOWN_MS + 1000,
      now,
    }),
    { renew: false, reason: 'cooldown' },
  );
  assert.deepEqual(
    shouldRenewWeiboSession({
      sessionStatus: 'logged_out',
      lastTabAt: now - WEIBO_EXPIRED_TAB_COOLDOWN_MS,
      now,
    }),
    { renew: true, reason: 'expired' },
  );
  assert.deepEqual(
    shouldRenewWeiboSession({
      sessionStatus: 'logged_out',
      lastTabAt: now - WEIBO_EXPIRED_TAB_COOLDOWN_MS + 1000,
      now,
    }),
    { renew: false, reason: 'cooldown' },
  );
  assert.deepEqual(
    shouldRenewWeiboSession({
      sessionStatus: 'logged_in',
      issuedAtMs: null,
      lastTabAt: now - WEIBO_PROACTIVE_RENEW_AGE_MS + 1000,
      now,
    }),
    { renew: false, reason: 'healthy' },
  );
  assert.deepEqual(
    shouldRenewWeiboSession({
      sessionStatus: 'logged_in',
      issuedAtMs: null,
      lastTabAt: now - WEIBO_PROACTIVE_RENEW_AGE_MS,
      now,
    }),
    { renew: true, reason: 'proactive_unknown_age' },
  );
  assert.deepEqual(shouldRenewWeiboSession({ sessionStatus: 'transient', now }), {
    renew: false,
    reason: 'transient',
  });
});
