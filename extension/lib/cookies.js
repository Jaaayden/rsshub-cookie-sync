/**
 * Cookie collection and serialization helpers shared by the extension and
 * the Node test suite.  This module intentionally has no browser imports.
 */

export const TWITTER_URLS = Object.freeze(['https://x.com/', 'https://twitter.com/']);

export function validateTwitterHeader(header) {
  if (typeof header !== 'string' || !/^auth_token=[A-Za-z0-9_-]+$/u.test(header) || header.length > 4096) {
    throw new TypeError('invalid Twitter auth token');
  }
  return header;
}

export function twitterCookieHeader(cookies, host) {
  const values = new Set(cookies.filter((cookie) =>
    cookie.name === 'auth_token' && domainMatches(host, cookie.domain, cookie.hostOnly) &&
    pathMatches('/', cookie.path) && !cookie.partitionKey &&
    (cookie.session === true || cookie.expirationDate === undefined || cookie.expirationDate > Date.now() / 1000)
  ).map((cookie) => cookie.value));
  if (!values.size) return null;
  if (values.size !== 1) throw new TypeError('ambiguous Twitter auth token');
  const [token] = values;
  if (typeof token !== 'string') throw new TypeError('invalid Twitter auth token');
  return validateTwitterHeader(`auth_token=${token}`);
}

export const COOKIE_TARGETS = Object.freeze({
  zhihu: Object.freeze({
    url: 'https://www.zhihu.com/api/v3/moments',
    host: 'www.zhihu.com',
    path: '/api/v3/moments',
    // Chromium checks each cookie's origin using its Secure attribute, even
    // when getAll queries an HTTPS URL. Non-Secure cookies (including d_c0)
    // therefore need HTTP host permission; collection still uses HTTPS only.
    permissionOrigins: Object.freeze([
      'http://zhihu.com/*',
      'https://zhihu.com/*',
      'http://www.zhihu.com/*',
      'https://www.zhihu.com/*',
    ]),
  }),
  weibo: Object.freeze({
    url: 'https://m.weibo.cn/feed/group',
    host: 'm.weibo.cn',
    path: '/feed/group',
    permissionOrigins: Object.freeze([
      'http://weibo.cn/*',
      'https://weibo.cn/*',
      'http://m.weibo.cn/*',
      'https://m.weibo.cn/*',
    ]),
  }),
  twitter: Object.freeze({
    url: TWITTER_URLS[0], host: 'x.com', path: '/',
    permissionOrigins: Object.freeze(['https://x.com/*', 'https://twitter.com/*']),
  }),
});

export const PROVIDERS = Object.freeze(Object.keys(COOKIE_TARGETS));
export const COOKIE_PERMISSION_ORIGINS = Object.freeze(
  PROVIDERS.flatMap((provider) => COOKIE_TARGETS[provider].permissionOrigins),
);

export const MAX_COOKIE_HEADER_LENGTH = 64 * 1024;

const COOKIE_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
// Detecting control characters is the point of this expression.
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000\r\n]/u;

export function getCookieTarget(provider) {
  const target = COOKIE_TARGETS[provider];
  if (!target) {
    throw new Error(`unknown provider: ${provider}`);
  }
  return target;
}

/**
 * Return true only for the HTTPS endpoint used to collect this provider's
 * cookies. Query strings are allowed because they do not affect cookie
 * matching, but a different host, port, scheme, or path is not.
 */
export function isCookieTargetUrl(provider, value) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }

  const target = getCookieTarget(provider);
  return (
    parsed.protocol === 'https:' &&
    parsed.hostname.toLowerCase() === target.host &&
    parsed.port === '' &&
    parsed.pathname === target.path
  );
}

function domainMatches(host, domain, hostOnly) {
  if (typeof domain !== 'string' || domain.length === 0) {
    return false;
  }
  const normalizedDomain = domain.replace(/^\.+/u, '').toLowerCase();
  if (!normalizedDomain) {
    return false;
  }
  if (hostOnly === true) {
    return host === normalizedDomain;
  }
  return host === normalizedDomain || host.endsWith(`.${normalizedDomain}`);
}

function pathMatches(requestPath, cookiePath) {
  const normalizedCookiePath =
    typeof cookiePath === 'string' && cookiePath.startsWith('/')
      ? cookiePath
      : '/';

  if (requestPath === normalizedCookiePath) {
    return true;
  }
  if (!requestPath.startsWith(normalizedCookiePath)) {
    return false;
  }
  if (normalizedCookiePath.endsWith('/')) {
    return true;
  }
  return requestPath[normalizedCookiePath.length] === '/';
}

/**
 * Match a Cookie API record against the exact endpoint that will receive the
 * serialized header. This mirrors the domain/path/secure parts of RFC 6265.
 */
export function cookieAppliesToTarget(provider, cookie) {
  if (!cookie || typeof cookie !== 'object') {
    return false;
  }
  const target = getCookieTarget(provider);
  if (provider === 'twitter') {
    return cookie.name === 'auth_token' && !cookie.partitionKey &&
      ['x.com', 'twitter.com'].some((host) => domainMatches(host, cookie.domain, cookie.hostOnly)) &&
      pathMatches('/', cookie.path);
  }
  const domain = typeof cookie.domain === 'string' ? cookie.domain : '';
  const host = target.host;

  return (
    cookie.secure !== true || target.url.startsWith('https://')
  ) && domainMatches(host, domain, cookie.hostOnly) && pathMatches(target.path, cookie.path);
}

export function applicableCookies(provider, cookies) {
  if (!Array.isArray(cookies)) {
    return [];
  }
  return cookies.filter((cookie) => cookieAppliesToTarget(provider, cookie));
}

function compareText(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function cookieSortKey(cookie) {
  return {
    name: cookie.name,
    value: cookie.value,
    domain: typeof cookie.domain === 'string' ? cookie.domain.toLowerCase() : '',
    path: typeof cookie.path === 'string' && cookie.path.startsWith('/') ? cookie.path : '/',
    secure: cookie.secure === true ? '1' : '0',
    hostOnly: cookie.hostOnly === true ? '1' : '0',
    storeId: typeof cookie.storeId === 'string' ? cookie.storeId : '',
  };
}

function compareCookieRecords(left, right) {
  const a = cookieSortKey(left);
  const b = cookieSortKey(right);

  // Browsers send the longest matching path first. The remaining fields make
  // the result deterministic even when cookies.onChanged/getAll reorder rows.
  const pathLength = b.path.length - a.path.length;
  if (pathLength !== 0) return pathLength;
  return (
    compareText(a.name, b.name) ||
    compareText(a.domain, b.domain) ||
    compareText(a.path, b.path) ||
    compareText(a.value, b.value) ||
    compareText(a.secure, b.secure) ||
    compareText(a.hostOnly, b.hostOnly) ||
    compareText(a.storeId, b.storeId)
  );
}

function assertSafeCookiePart(part, label) {
  if (typeof part !== 'string' || part.length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  if (CONTROL_RE.test(part)) {
    throw new TypeError(`${label} contains a control character`);
  }
}

/**
 * Serialize every applicable record into a Cookie request header. Exact
 * duplicate records are removed, while different cookies with the same name
 * are retained: both may be valid when they come from different paths or
 * domains, and silently dropping one would make collection incomplete.
 */
export function serializeCookieHeader(cookies) {
  if (!Array.isArray(cookies)) {
    throw new TypeError('cookies must be an array');
  }

  const unique = new Map();
  for (const cookie of cookies) {
    if (!cookie || typeof cookie !== 'object') continue;
    assertSafeCookiePart(cookie.name, 'cookie name');
    if (cookie.name.includes(';') || !COOKIE_NAME_RE.test(cookie.name)) {
      throw new TypeError('cookie name contains an invalid character');
    }
    if (typeof cookie.value !== 'string') {
      throw new TypeError('cookie value must be a string');
    }
    if (CONTROL_RE.test(cookie.value) || cookie.value.includes(';')) {
      throw new TypeError('cookie value contains an invalid character');
    }
    const key = [
      cookie.name,
      cookie.value,
      typeof cookie.domain === 'string' ? cookie.domain.toLowerCase() : '',
      typeof cookie.path === 'string' ? cookie.path : '/',
      cookie.secure === true ? '1' : '0',
      cookie.hostOnly === true ? '1' : '0',
      typeof cookie.storeId === 'string' ? cookie.storeId : '',
    ].join('\u001f');
    unique.set(key, cookie);
  }

  const normalized = [...unique.values()].sort(compareCookieRecords);
  const header = normalized.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ');
  validateCookieHeader(header, { allowEmpty: true });
  return header;
}

export function validateCookieHeader(value, { allowEmpty = false } = {}) {
  if (typeof value !== 'string') {
    throw new TypeError('cookieHeader must be a string');
  }
  if (!allowEmpty && value.length === 0) {
    throw new TypeError('cookieHeader must not be empty');
  }
  const byteLength = new TextEncoder().encode(value).length;
  if (byteLength > MAX_COOKIE_HEADER_LENGTH) {
    throw new RangeError(`cookieHeader exceeds ${MAX_COOKIE_HEADER_LENGTH} bytes`);
  }
  if (CONTROL_RE.test(value)) {
    throw new TypeError('cookieHeader contains a control character');
  }

  if (value.length > 0) {
    for (const pair of value.split(';')) {
      const equals = pair.indexOf('=');
      if (equals < 0) {
        throw new TypeError('cookieHeader contains a pair without equals');
      }
      const name = pair.slice(0, equals).trim();
      if (!COOKIE_NAME_RE.test(name)) {
        throw new TypeError('cookieHeader contains an invalid cookie name');
      }
    }
  }
  return value;
}

export const ZHIHU_SYNC_COOKIE_NAMES = Object.freeze(['d_c0', 'z_c0']);
export const WEIBO_SYNC_COOKIE_NAMES = Object.freeze(['ALF', 'SCF', 'SUB', 'SUBP', 'SSOLoginState']);
export const WEIBO_ALF_TTL_SECONDS = 30 * 24 * 60 * 60;
const MIN_REASONABLE_EPOCH_SECONDS = 1577836800; // 2020-01-01T00:00:00Z
const MAX_REASONABLE_EPOCH_SECONDS = 4102444800; // 2100-01-01T00:00:00Z

export function isValidWeiboUid(value) {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0;
  }
  return typeof value === 'string' && /^[1-9][0-9]{0,31}$/u.test(value);
}

function parseWeiboCookiePairs(header) {
  const byName = new Map();
  if (typeof header !== 'string' || header.length === 0) return byName;
  for (const rawPair of header.split(';')) {
    const pair = rawPair.trim();
    if (!pair) continue;
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    if (value) byName.set(name, value);
  }
  return byName;
}

function parseReasonableEpochSeconds(raw) {
  if (typeof raw !== 'string' || !/^[0-9]{10}$/u.test(raw)) return null;
  const seconds = Number(raw);
  if (!Number.isSafeInteger(seconds)) return null;
  if (seconds < MIN_REASONABLE_EPOCH_SECONDS || seconds > MAX_REASONABLE_EPOCH_SECONDS) {
    return null;
  }
  return seconds;
}

/**
 * Estimate when the current Weibo session was issued from SSOLoginState or
 * (ALF - 30 days). Returns Unix epoch milliseconds, or null when unavailable.
 */
export function parseWeiboSessionIssuedAtMs(header) {
  const pairs = parseWeiboCookiePairs(header);
  const ssoIssued = parseReasonableEpochSeconds(pairs.get('SSOLoginState'));
  if (ssoIssued !== null) return ssoIssued * 1000;
  const alfExpires = parseReasonableEpochSeconds(pairs.get('ALF'));
  if (alfExpires !== null) {
    const inferred = alfExpires - WEIBO_ALF_TTL_SECONDS;
    if (inferred >= MIN_REASONABLE_EPOCH_SECONDS && inferred <= MAX_REASONABLE_EPOCH_SECONDS) {
      return inferred * 1000;
    }
  }
  return null;
}

/**
 * Classify a response from https://m.weibo.cn/api/config into
 * 'logged_in' | 'logged_out' | 'transient'.
 */
export function classifyWeiboConfigResponse(status, payload) {
  if (status === 401) return 'logged_out';
  if (!Number.isFinite(status) || status < 200 || status >= 300) return 'transient';
  if (!payload || typeof payload !== 'object') return 'transient';
  if (payload.ok === -100) return 'logged_out';
  if (payload.ok !== 1) return 'transient';
  const data = payload.data && typeof payload.data === 'object' ? payload.data : payload;
  const uid = data.uid ?? data.user?.uid ?? data.user?.id;
  if (data.login === true && isValidWeiboUid(uid)) return 'logged_in';
  if (data.login === false) return 'logged_out';
  return 'transient';
}

/**
 * Keep only Zhihu's device and login cookies (d_c0 + z_c0) so transient
 * tracking/challenge cookies do not trigger unnecessary uploads and restarts.
 */
export function prepareZhihuSyncHeader(header) {
  validateCookieHeader(header);
  const pairs = header.split(';').map((pair) => pair.trim()).filter(Boolean);
  const byName = new Map();
  for (const [name, reason] of [
    ['d_c0', 'zhihu_missing_dc0'],
    ['z_c0', 'zhihu_missing_zc0'],
  ]) {
    const values = new Set(pairs
      .filter((pair) => pair.slice(0, pair.indexOf('=')).trim() === name)
      .map((pair) => pair.slice(pair.indexOf('=') + 1)));
    if (values.size === 0 || [...values].some((value) => !value.trim())) {
      return { error: reason };
    }
    if (values.size > 1) return { error: 'zhihu_ambiguous_session' };
    byName.set(name, [...values][0]);
  }
  return {
    header: ZHIHU_SYNC_COOKIE_NAMES.map((name) => `${name}=${byName.get(name)}`).join('; '),
  };
}

/**
 * Keep only Weibo's core session cookies so volatile tracking cookies
 * (e.g. XSRF-TOKEN, M_WEIBOCN_PARAMS) do not trigger false changes.
 */
export function prepareWeiboSyncHeader(header) {
  validateCookieHeader(header);
  const pairs = header.split(';').map((pair) => pair.trim()).filter(Boolean);
  const allowSet = new Set(WEIBO_SYNC_COOKIE_NAMES);
  const seen = new Set();
  const kept = [];
  for (const pair of pairs) {
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    if (!allowSet.has(name) || seen.has(pair)) continue;
    seen.add(pair);
    kept.push(pair);
  }
  if (kept.length === 0) {
    return { error: 'missing_cookie' };
  }
  return { header: kept.join('; ') };
}

export function isSyncRelevantCookieChange(provider, cookie) {
  if (!cookieAppliesToTarget(provider, cookie)) {
    return false;
  }
  if (provider === 'zhihu') {
    return ZHIHU_SYNC_COOKIE_NAMES.includes(cookie.name);
  }
  if (provider === 'weibo') {
    return WEIBO_SYNC_COOKIE_NAMES.includes(cookie.name);
  }
  if (provider === 'twitter') {
    return cookie.name === 'auth_token';
  }
  return true;
}

export async function sha256Hex(value, subtle = globalThis.crypto?.subtle) {
  if (typeof value !== 'string') {
    throw new TypeError('value must be a string');
  }
  if (!subtle || typeof subtle.digest !== 'function') {
    throw new Error('Web Crypto subtle.digest is unavailable');
  }
  const bytes = new TextEncoder().encode(value);
  const digest = await subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

export function fingerprint(value, length = 12) {
  if (typeof value !== 'string' || value.length === 0) return null;
  return value.slice(0, length);
}
