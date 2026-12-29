import { readFile, writeFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { buffer } from 'node:stream/consumers';
import { isDeepStrictEqual } from 'node:util';
import zlib from 'node:zlib';
import { isMain } from './main-file.mjs';

const EN = { 'accept-language': 'en-US,en;q=0.9' };
const ZH = { 'accept-language': 'zh-TW,zh;q=0.9,en;q=0.8' };
const AUTHORIZE = 'https://github.com/login/oauth/authorize';
const CALLBACK = '/.netlify/functions/callback';
const MANUAL =
  'https://drive.google.com/file/d/1PQQfFv0QSdt3qymEEu5B_NrmKSsn34UI/view?usp=sharing';

// Ben approved these Worker differences on 2026-12-30. The matrix specifies
// the required Worker result. Only the named variants use these Netlify results.
const netlify = {
  adminSlash: [200], // Next canonicalizes the admin URL before serving it.
  englishRoot: [301, '/en/'], // The Worker uses a temporary locale redirect.
  chineseRoot: [301, '/en/'], // Intermittent on Netlify. Never send Chinese visitors to English.
  legacyCards: [307, '/en/zh-tw/cards/?ref=webapp'], // The locale alias takes priority on Workers.
  manualLink: [307, '/en/s/manual?ref=webapp'], // The explicit Drive redirect wins on Workers.
};

export const rows = [
  [1, '/cards/', EN, 307, '/en/cards/'],
  [2, '/cards/?ref=webapp', EN, 307, '/en/cards/?ref=webapp'],
  [3, '/cards/', ZH, 200],
  [4, '/cards/', { ...EN, cookie: 'NEXT_LOCALE=zh-Hant' }, 200],
  [5, '/cards/', { 'accept-language': 'fr,en;q=0.5' }, 307, '/en/cards/'],
  [6, '/cards/', { 'accept-language': 'fr' }, 200],
  [6, '/cards/', { 'accept-language': 'en;q=0' }, 200],
  [7, '/resource/', EN, 307, '/en/resource/'],
  [8, '/zh-Hant/cards/', EN, 200],
  [8, '/ZH-HANT/cards/', EN, 200],
  [8, '/EN/cards/', EN, 200],
  [9, '/en/cards/', ZH, 200],
  [10, '/favicon.ico', EN, 404],
  [11, '/robots.txt', EN, 200],
  [11, '/sitemap.xml', EN, 200],
  [12, '/admin/', EN, 200],
  [12, '/admin', EN, 308, '/admin/', 'adminSlash'],
  [13, '/nope/', EN, 307, '/en/nope/'],
  [14, '/zh-tw/cards/', {}, 301, '/zh-Hant/cards/'],
  [
    14,
    '/zh-tw/cards/?ref=webapp',
    EN,
    301,
    '/zh-Hant/cards/?ref=webapp',
    'legacyCards',
  ],
  [15, '/s/manual', {}, 301, MANUAL],
  [15, '/s/manual?ref=webapp', EN, 301, MANUAL, 'manualLink'],
  [16, '/', EN, 307, '/en/', 'englishRoot'],
  [17, '/', ZH, 200, null, 'chineseRoot'],
  [17, '/', { 'accept-language': 'zh-TW,en;q=0.8' }, 200, null, 'chineseRoot'],
  [18, '/', {}, 200],
  [19, '/.netlify/functions/auth', {}, 302, AUTHORIZE],
  [20, CALLBACK, {}, 400],
  [21, '/cards/', { ...EN, cookie: 'NEXT_LOCALE=en' }, 200],
];

const missingId = 'SKIP missing expected client id';
const unconfigured = 'SKIP OAuth app not configured';

// The same allowlist validates live probes and replayed observations.
const expectations = ([, , , status, target, difference], baseline) => {
  const normal = { PASS: [status, target] };
  if (!baseline || !difference) return normal;
  const legacy = { LEGACY: netlify[difference] };
  return difference === 'chineseRoot' ? { ...normal, ...legacy } : legacy;
};

const validCookie = (headers, state) => {
  const prefix = 'osv_oauth_state=';
  const cookies = headers.getSetCookie().filter((c) => c.startsWith(prefix));
  if (cookies.length !== 1) return false;
  const [value, ...attrs] = cookies[0]
    .slice(prefix.length)
    .split(';')
    .map((part) => part.trim());
  if (state) {
    const [cookieState, signature, extra] = value.split('.');
    if (cookieState !== state || !signature || extra !== undefined)
      return false;
  } else if (value !== '') return false;
  const flags = attrs.map((attr) => attr.toLowerCase()).sort();
  const age = state ? 600 : 0;
  return (
    flags.join(';') === `httponly;max-age=${age};path=/;samesite=lax;secure`
  );
};

const checkOAuth = async (response, origin, clientId) => {
  if (response.status === 400) {
    if (!validCookie(response.headers, null)) return 'invalid clearing cookie';
    const body = await response.text();
    if (
      !body.includes('authorizing:github') ||
      !body.includes('authorization:github:error:')
    )
      return 'missing error handshake';
    if (body.includes('OAuth app is not configured on the server.'))
      return unconfigured;
    if (
      !body.includes(
        'Invalid or expired authorization state. Please try signing in again.',
      )
    )
      return 'unexpected callback error';
    return;
  }

  const url = new URL(response.headers.get('location'));
  const single = (key) => {
    const values = url.searchParams.getAll(key);
    return values.length === 1 ? values[0] : null;
  };
  if (single('client_id') !== clientId) return 'invalid client id';
  if (single('scope') !== 'public_repo') return 'invalid scope';
  if (single('redirect_uri') !== origin + CALLBACK) return 'invalid callback';
  const state = single('state');
  if (!state?.trim() || !validCookie(response.headers, state))
    return 'invalid state or cookie';
};

const decoders = new Map([
  ['gzip', zlib.gunzipSync],
  ['deflate', zlib.inflateSync],
  ['br', zlib.brotliDecompressSync],
  ['zstd', zlib.zstdDecompressSync],
]);

const readResponse = async (res) => {
  let body = await buffer(res);
  const fields = new Headers();
  for (let i = 0; i < res.rawHeaders.length; i += 2)
    fields.append(res.rawHeaders[i], res.rawHeaders[i + 1]);
  const encoding = fields.get('content-encoding')?.toLowerCase();
  if (encoding && encoding !== 'identity') {
    const decode = decoders.get(encoding);
    if (!decode) throw new Error('Unsupported content encoding');
    body = decode(body);
  }
  return new Response(body.length ? body : null, {
    status: res.statusCode,
    headers: fields,
  });
};

// fetch adds Accept-Language: * even when the caller omits the header.
// Node's HTTP clients send only the requested language and never follow redirects.
const get = (url, { headers }) =>
  new Promise((resolve, reject) => {
    const client = url.protocol === 'https:' ? https : http;
    const options = {
      headers: { ...headers, 'accept-encoding': 'identity' },
      signal: AbortSignal.timeout(10_000),
    };
    const request = client.get(url, options, (res) => {
      readResponse(res).then(resolve, reject);
    });
    request.on('error', reject);
  });

// Return only fixed diagnostics and HTTP statuses. Even a malformed Location,
// cookie, or fetch error may contain OAuth credentials.
export const probe = async (
  base,
  row,
  { baseline = false, clientId, request = get } = {},
) => {
  const [id, path, headers] = row;
  if (id === 19 && !clientId?.trim()) return missingId;
  const options = { headers, redirect: 'manual' };
  try {
    const url = new URL(path, base);
    const response = await request(url, options);
    const location = response.headers.get('location');
    const redirect = location === null ? null : new URL(location, url);
    if (id === 19 && redirect) redirect.search = '';
    const matches = (code, dest) =>
      response.status === code &&
      (dest ? redirect?.href === new URL(dest, url).href : !redirect);
    const expected = expectations(row, baseline);
    if (expected.LEGACY && matches(...expected.LEGACY)) return 'LEGACY';
    if (!expected.PASS || !matches(...expected.PASS))
      return `unexpected status or Location (HTTP ${response.status})`;

    if (
      id === 17 &&
      !/<html\b[^>]*\slang=["']zh-Hant["']/i.test(await response.text())
    ) {
      return 'expected Chinese homepage';
    }
    if (id === 13) {
      // Only follow the verified same-origin redirect, and only once.
      const last = await request(redirect, options);
      if (last.status !== 404 || last.headers.has('location'))
        return 'expected terminal 404';
    }
    if (id === 19 || id === 20) {
      const problem = await checkOAuth(response, url.origin, clientId);
      if (problem) return problem;
    }
    return 'PASS';
  } catch {
    return 'request failed or malformed response';
  }
};

// Row numbers distinguish the locale-cookie cases without recording cookies.
const key = ([id, path, headers]) =>
  `${id} ${path} ${headers['accept-language'] ?? '-'}`;

// Project only validated observations onto fixed, origin-independent values.
// Never serialize request/response headers, OAuth query parameters or bodies.
const record = (row, result) => {
  const [id] = row;
  const variant = key(row);
  if (result === missingId || result === unconfigured)
    return { variant, skipped: result };
  const [status, location = null] = expectations(row, true)[result];
  const entry = { variant, status, location };
  if (id === 13) entry.terminalStatus = 404;
  if (id === 17 && status === 200) entry.lang = 'zh-Hant';
  if (id === 19) entry.oauth = 'authorization verified';
  if (id === 20) entry.oauth = 'invalid state verified';
  return entry;
};

const loadBaseline = async (file) => {
  const entries = JSON.parse(await readFile(file, 'utf8'));
  if (!Array.isArray(entries) || entries.length !== rows.length)
    throw new Error('Incomplete baseline');
  const saved = new Map(entries.map((entry) => [entry.variant, entry]));
  const results = new Map();
  for (const row of rows) {
    const [id] = row;
    const allowed = Object.keys(expectations(row, true));
    if (id === 19) allowed.push(missingId);
    if (id === 20) allowed.push(unconfigured);
    const result = allowed.find((value) =>
      isDeepStrictEqual(saved.get(key(row)), record(row, value)),
    );
    if (!result) throw new Error('Invalid baseline');
    results.set(key(row), result);
  }
  return results;
};

export const main = async (args, request = get, log = console.log) => {
  const [baseline, candidate, flag, ...extra] = args;
  const replay = baseline?.match(/^--baseline=(.+)$/)?.[1];
  const save = flag?.match(/^--save-baseline=(.+)$/)?.[1];
  if (
    (!replay && !URL.canParse(baseline)) ||
    !URL.canParse(candidate) ||
    extra.length ||
    (flag !== undefined && (!save || replay))
  ) {
    log(
      'usage: parity.mjs <baseline-url|--baseline=FILE> <candidate-url> [--save-baseline=FILE]',
    );
    return 2;
  }
  let saved;
  try {
    if (replay) saved = await loadBaseline(replay);
  } catch {
    log('Invalid or incomplete baseline file');
    return 2;
  }

  const entries = [];
  const counts = { PASS: 0, SKIP: 0, FAIL: 0 };
  for (const row of rows) {
    const [a, b] = await Promise.all([
      saved
        ? saved.get(key(row))
        : probe(baseline, row, {
            baseline: true,
            clientId: process.env.PARITY_BASELINE_CLIENT_ID,
            request,
          }),
      probe(candidate, row, {
        clientId: process.env.PARITY_CANDIDATE_CLIENT_ID,
        request,
      }),
    ]);
    const results = [a, b];
    const failed = results.some(
      (value) => !['PASS', 'LEGACY', missingId, unconfigured].includes(value),
    );
    const outcome = failed
      ? 'FAIL'
      : results.some((value) => value.startsWith('SKIP'))
        ? 'SKIP'
        : 'PASS';
    counts[outcome]++;
    if (save && !failed) entries.push(record(row, a));
    const name = row[5] ? ` [${row[5]}]` : '';
    log(`${outcome} row ${key(row)}${name} (baseline ${a}, candidate ${b})`);
  }
  log(`${counts.PASS} passed, ${counts.SKIP} skipped, ${counts.FAIL} failed`);
  if (counts.FAIL) return 1;
  if (save) {
    try {
      await writeFile(save, JSON.stringify(entries, null, 2) + '\n');
    } catch {
      log('Cannot write baseline file');
      return 2;
    }
  }
  return 0;
};

if (isMain(import.meta)) process.exitCode = await main(process.argv.slice(2));
