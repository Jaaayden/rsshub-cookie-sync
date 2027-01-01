import test from 'node:test';
import assert from 'node:assert/strict';

import {
  COOKIE_TARGETS,
  WEIBO_ALF_TTL_SECONDS,
  WEIBO_SYNC_COOKIE_NAMES,
  ZHIHU_SYNC_COOKIE_NAMES,
  applicableCookies,
  classifyWeiboConfigResponse,
  cookieAppliesToTarget,
  fingerprint,
  isCookieTargetUrl,
  isSyncRelevantCookieChange,
  isValidWeiboUid,
  parseWeiboSessionIssuedAtMs,
  prepareWeiboSyncHeader,
  prepareZhihuSyncHeader,
  serializeCookieHeader,
  sha256Hex,
  validateCookieHeader,
} from '../lib/cookies.js';

function cookie(overrides = {}) {
  return {
    name: 'sid',
    value: 'abc',
    domain: 'www.zhihu.com',
    path: '/',
    secure: true,
    hostOnly: true,
    storeId: '0',
    ...overrides,
  };
}

test('target URL matching is exact by scheme, host, port and path', () => {
  assert.equal(isCookieTargetUrl('zhihu', COOKIE_TARGETS.zhihu.url), true);
  assert.equal(isCookieTargetUrl('zhihu', `${COOKIE_TARGETS.zhihu.url}?limit=1`), true);
  assert.equal(isCookieTargetUrl('zhihu', 'https://www.zhihu.com/api/v4/me'), false);
  assert.equal(isCookieTargetUrl('zhihu', 'http://www.zhihu.com/api/v3/moments'), false);
  assert.equal(isCookieTargetUrl('zhihu', 'https://zhihu.com/api/v3/moments'), false);
  assert.equal(isCookieTargetUrl('weibo', 'https://m.weibo.cn/feed/group'), true);
  assert.equal(isCookieTargetUrl('weibo', 'https://m.weibo.cn:4443/feed/group'), false);
});

test('cookie matching handles host-only, domain, path and secure attributes', () => {
  assert.equal(cookieAppliesToTarget('zhihu', cookie()), true);
  assert.equal(cookieAppliesToTarget('zhihu', cookie({ domain: '.zhihu.com', hostOnly: false })), true);
  assert.equal(cookieAppliesToTarget('zhihu', cookie({ domain: 'evilzhihu.com', hostOnly: false })), false);
  assert.equal(cookieAppliesToTarget('zhihu', cookie({ domain: 'zhihu.com', hostOnly: true })), false);
  assert.equal(cookieAppliesToTarget('zhihu', cookie({ path: '/api/v3' })), true);
  assert.equal(cookieAppliesToTarget('zhihu', cookie({ path: '/api/v4' })), false);
  assert.equal(cookieAppliesToTarget('zhihu', cookie({ path: '/api/v3/moments-more' })), false);
  assert.equal(cookieAppliesToTarget('zhihu', cookie({ secure: false })), true);
  assert.equal(cookieAppliesToTarget('weibo', cookie({ domain: 'm.weibo.cn', hostOnly: true })), true);
});

test('applicableCookies filters records for the endpoint', () => {
  const records = [
    cookie({ name: 'keep', value: '1' }),
    cookie({ name: 'wrong-path', path: '/api/v4' }),
    cookie({ name: 'wrong-host', domain: 'example.com', hostOnly: true }),
    { name: 'not-a-cookie' },
  ];
  assert.deepEqual(
    applicableCookies('zhihu', records).map((item) => item.name),
    ['keep'],
  );
});

test('serialization is stable, preserves equals and retains distinct duplicate names', () => {
  const records = [
    cookie({ name: 'z_c0', value: 'token=a=b', domain: '.zhihu.com', hostOnly: false }),
    cookie({ name: 'd_c0', value: 'x%3Dy' }),
    cookie({ name: 'z_c0', value: 'token=a=b', domain: '.zhihu.com', hostOnly: false }),
    cookie({ name: 'z_c0', value: 'path-token', path: '/api/v3' }),
  ];
  const shuffled = [records[2], records[0], records[3], records[1]];
  const expected = 'z_c0=path-token; d_c0=x%3Dy; z_c0=token=a=b';
  assert.equal(serializeCookieHeader(records), expected);
  assert.equal(serializeCookieHeader(shuffled), expected);
  assert.equal(serializeCookieHeader([]), '');
});

test('Zhihu sync retains only core device and login cookies while copy retains full header', () => {
  const records = [
    cookie({ name: '_xsrf', value: 'fake-xsrf', domain: '.zhihu.com', hostOnly: false, secure: false }),
    cookie({ name: 'd_c0', value: 'fake-device=|1234567890', domain: '.zhihu.com', hostOnly: false, secure: false }),
    cookie({ name: 'z_c0', value: 'fake-login=a=b', domain: '.zhihu.com', hostOnly: false, httpOnly: true }),
    cookie({ name: '__zse_ck', value: 'fake-browser-challenge', domain: '.zhihu.com', hostOnly: false }),
    cookie({ name: 'SESSIONID', value: 'fake-session', secure: false, session: true }),
    cookie({ name: 'wrong-path', path: '/api/v4' }),
    cookie({ name: 'wrong-host', domain: 'example.test' }),
  ];
  const raw = serializeCookieHeader(applicableCookies('zhihu', records));
  assert.ok(raw.includes('__zse_ck=fake-browser-challenge'), 'copy/collection retains the original header');
  assert.ok(raw.includes('_xsrf=fake-xsrf'), 'copy/collection retains tracking cookies');
  assert.deepEqual(prepareZhihuSyncHeader(raw), {
    header: 'd_c0=fake-device=|1234567890; z_c0=fake-login=a=b',
  });
});

test('Zhihu sync rejects incomplete or conflicting device/login cookies before uploading', () => {
  for (const header of ['z_c0=fake-login', 'd_c0=; z_c0=fake-login', 'd_c0=  ; z_c0=fake-login']) {
    assert.deepEqual(prepareZhihuSyncHeader(header), { error: 'zhihu_missing_dc0' });
  }
  for (const header of ['d_c0=fake-device', 'd_c0=fake-device; z_c0=']) {
    assert.deepEqual(prepareZhihuSyncHeader(header), { error: 'zhihu_missing_zc0' });
  }
  for (const header of [
    'd_c0=fake-one; d_c0=fake-two; z_c0=fake-login',
    'd_c0=fake-device; z_c0=fake-one; z_c0=fake-two',
  ]) {
    assert.deepEqual(prepareZhihuSyncHeader(header), { error: 'zhihu_ambiguous_session' });
  }
  assert.deepEqual(prepareZhihuSyncHeader('d_c0=fake-device; z_c0=fake-login; z_c0=fake-login'), {
    header: 'd_c0=fake-device; z_c0=fake-login',
  });
});

test('Weibo sync keeps only core session cookies and change filter ignores tracking noise', () => {
  assert.deepEqual(ZHIHU_SYNC_COOKIE_NAMES, ['d_c0', 'z_c0']);
  assert.deepEqual(WEIBO_SYNC_COOKIE_NAMES, ['ALF', 'SCF', 'SUB', 'SUBP', 'SSOLoginState']);
  assert.deepEqual(
    prepareWeiboSyncHeader('M_WEIBOCN_PARAMS=noise; SUB=sub-val; SUBP=subp-val; XSRF-TOKEN=x'),
    { header: 'SUB=sub-val; SUBP=subp-val' },
  );
  assert.deepEqual(prepareWeiboSyncHeader('M_WEIBOCN_PARAMS=noise; XSRF-TOKEN=x'), {
    error: 'missing_cookie',
  });
  assert.equal(isSyncRelevantCookieChange('zhihu', cookie({ name: 'BEC', domain: '.zhihu.com', hostOnly: false })), false);
  assert.equal(isSyncRelevantCookieChange('zhihu', cookie({ name: 'd_c0', domain: '.zhihu.com', hostOnly: false, secure: false })), true);
  assert.equal(isSyncRelevantCookieChange('weibo', cookie({ name: 'M_WEIBOCN_PARAMS', domain: '.weibo.cn', hostOnly: false })), false);
  assert.equal(isSyncRelevantCookieChange('weibo', cookie({ name: 'SUB', domain: '.weibo.cn', hostOnly: false })), true);
});

test('Weibo session age parsing and config response classification are strict', () => {
  const ssoSec = 1798779835;
  assert.equal(
    parseWeiboSessionIssuedAtMs(`SUB=x; SSOLoginState=${ssoSec}; ALF=${ssoSec + WEIBO_ALF_TTL_SECONDS}`),
    ssoSec * 1000,
  );
  assert.equal(
    parseWeiboSessionIssuedAtMs(`SUB=x; ALF=${ssoSec + WEIBO_ALF_TTL_SECONDS}`),
    ssoSec * 1000,
  );
  assert.equal(parseWeiboSessionIssuedAtMs('SUB=x; SSOLoginState=bad; ALF=123'), null);
  assert.equal(parseWeiboSessionIssuedAtMs('SUB=x; ALF=1577836800'), null);
  assert.equal(parseWeiboSessionIssuedAtMs(''), null);

  assert.equal(isValidWeiboUid(1758596601), true);
  assert.equal(isValidWeiboUid('1758596601'), true);
  assert.equal(isValidWeiboUid(0), false);
  assert.equal(isValidWeiboUid('0123'), false);
  assert.equal(isValidWeiboUid('abc'), false);

  assert.equal(classifyWeiboConfigResponse(200, { ok: 1, data: { login: true, uid: '1758596601' } }), 'logged_in');
  assert.equal(classifyWeiboConfigResponse(200, { ok: 1, data: { login: true, user: { id: 1758596601 } } }), 'logged_in');
  assert.equal(classifyWeiboConfigResponse(200, { ok: 1, data: { login: false } }), 'logged_out');
  assert.equal(classifyWeiboConfigResponse(200, { ok: -100, msg: 'expired' }), 'logged_out');
  assert.equal(classifyWeiboConfigResponse(401, null), 'logged_out');
  assert.equal(classifyWeiboConfigResponse(403, { ok: 1, data: { login: true, uid: '1' } }), 'transient');
  assert.equal(classifyWeiboConfigResponse(503, null), 'transient');
  assert.equal(classifyWeiboConfigResponse(200, null), 'transient');
  assert.equal(classifyWeiboConfigResponse(200, { ok: 1, data: { login: true } }), 'transient');
});

test('malformed cookie parts and injected controls are rejected', () => {
  assert.throws(() => serializeCookieHeader([cookie({ name: 'bad name' })]), /invalid character/);
  assert.throws(() => serializeCookieHeader([cookie({ value: 'one; two' })]), /invalid character/);
  assert.throws(() => serializeCookieHeader([cookie({ value: 'one\r\ntwo' })]), /invalid character/);
  assert.throws(() => validateCookieHeader('a=1; injected'), /without equals/);
  assert.throws(() => validateCookieHeader('a=1\nX: secret'), /control character/);
  assert.throws(() => validateCookieHeader('', undefined), /must not be empty/);
});

test('SHA-256 fingerprints are deterministic and only expose a short prefix', async () => {
  assert.equal(
    await sha256Hex('zhihu=a; weibo=b'),
    '5811c5778b46d2a52916193aa492adf480cd25593770a3467b5d3df909d87796',
  );
  assert.equal(fingerprint('5811c5778b46d2a52916193aa492adf480cd25593770a3467b5d3df909d87796'), '5811c5778b46');
  assert.equal(fingerprint(''), null);
});
