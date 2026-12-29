// Usage: node scripts/parity.mjs <baseline-url> <candidate-url> [--waive=12,16,17]
// Enable only approved differences. Optional PARITY_BASELINE_CLIENT_ID and
// PARITY_CANDIDATE_CLIENT_ID pin each OAuth app in addition to checking presence.
const EN = { 'accept-language': 'en-US,en;q=0.9' };
const ZH = { 'accept-language': 'zh-TW,zh;q=0.9,en;q=0.8' };
const AUTHORIZE = 'https://github.com/login/oauth/authorize';
const CALLBACK = '/.netlify/functions/callback';
const MANUAL =
  'https://drive.google.com/file/d/1PQQfFv0QSdt3qymEEu5B_NrmKSsn34UI/view?usp=sharing';

// Both hosts must satisfy the expected response. The final column is the
// only alternative allowed on the candidate, and only with an explicit waiver.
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
  [12, '/admin', EN, 200, null, [308, '/admin/']],
  [13, '/nope/', EN, 307, '/en/nope/'],
  [14, '/zh-tw/cards/', {}, 301, '/zh-Hant/cards/'],
  [15, '/s/manual', {}, 301, MANUAL],
  [16, '/', EN, 301, '/en/', [307, '/en/']],
  [17, '/', ZH, 301, '/en/', [200]],
  [18, '/', {}, 200],
  [19, '/.netlify/functions/auth', {}, 302, AUTHORIZE],
  [20, CALLBACK, {}, 400],
  [21, '/cards/', { ...EN, cookie: 'NEXT_LOCALE=en' }, 200],
];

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
    return;
  }

  const url = new URL(response.headers.get('location'));
  const single = (key) => {
    const values = url.searchParams.getAll(key);
    return values.length === 1 ? values[0] : null;
  };
  const client = single('client_id');
  if (!client?.trim() || (clientId && client !== clientId))
    return 'invalid client id';
  if (single('scope') !== 'public_repo') return 'invalid scope';
  if (single('redirect_uri') !== origin + CALLBACK) return 'invalid callback';
  const state = single('state');
  if (!state?.trim() || !validCookie(response.headers, state))
    return 'invalid state or cookie';
};

// Return only fixed diagnostics and HTTP statuses. Even a malformed Location,
// cookie, or fetch error may contain OAuth credentials.
export const probe = async (
  base,
  row,
  { waive = false, clientId, request = fetch } = {},
) => {
  const [id, path, headers, status, target, alternative] = row;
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
    if (!matches(status, target)) {
      if (waive && alternative && matches(...alternative)) return 'WAIVED';
      return `unexpected status or Location (HTTP ${response.status})`;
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

const main = async () => {
  const [baseline, candidate, flag, ...extra] = process.argv.slice(2);
  if (
    !baseline ||
    !candidate ||
    extra.length ||
    (flag !== undefined && !/^--waive=(12|16|17)(,(12|16|17))*$/.test(flag))
  ) {
    console.error(
      'usage: parity.mjs <baseline-url> <candidate-url> [--waive=12,16,17]',
    );
    process.exitCode = 2;
    return;
  }
  const waivers = flag?.slice('--waive='.length).split(',').map(Number) ?? [];
  for (const row of rows) {
    const [id, path] = row;
    const [a, b] = await Promise.all([
      probe(baseline, row, { clientId: process.env.PARITY_BASELINE_CLIENT_ID }),
      probe(candidate, row, {
        clientId: process.env.PARITY_CANDIDATE_CLIENT_ID,
        waive: waivers.includes(id),
      }),
    ]);
    const failed = a !== 'PASS' || (b !== 'PASS' && b !== 'WAIVED');
    if (failed) process.exitCode = 1;
    console.log(
      `${failed ? 'FAIL' : b} row ${id} ${path} (baseline ${a}, candidate ${b})`,
    );
  }
};

if (import.meta.main) await main();
