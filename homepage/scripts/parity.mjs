// Usage: node scripts/parity.mjs <baseline-url> <candidate-url>
// Runs the locale parity matrix against both hosts without following
// redirects and compares status and Location (host replaced). OAuth cookie
// values, state and client ids are never printed.
const EN = { 'accept-language': 'en-US,en;q=0.9' };
const ZH = { 'accept-language': 'zh-TW,zh;q=0.9,en;q=0.8' };

export const rows = [
  [1, '/cards/', EN],
  [2, '/cards/?ref=webapp', EN],
  [3, '/cards/', ZH],
  [4, '/cards/', { ...EN, cookie: 'NEXT_LOCALE=zh-Hant' }],
  [5, '/cards/', { 'accept-language': 'fr,en;q=0.5' }],
  [6, '/cards/', { 'accept-language': 'fr' }],
  [6, '/cards/', { 'accept-language': 'en;q=0' }],
  [7, '/resource/', EN],
  [8, '/zh-Hant/cards/', EN],
  [8, '/ZH-HANT/cards/', EN],
  [8, '/EN/cards/', EN],
  [9, '/en/cards/', ZH],
  [10, '/favicon.ico', EN],
  [11, '/robots.txt', EN],
  [11, '/sitemap.xml', EN],
  [12, '/admin/', EN],
  [12, '/admin', EN],
  [13, '/nope/', EN],
  [13, '/en/nope/', EN],
  [14, '/zh-tw/cards/', {}],
  [15, '/s/manual', {}],
  [16, '/', EN],
  [17, '/', ZH],
  [18, '/', {}],
  [19, '/.netlify/functions/auth', {}],
  [20, '/.netlify/functions/callback', {}],
  [21, '/cards/', { ...EN, cookie: 'NEXT_LOCALE=en' }],
];

const swapHost = (value, base) =>
  value ? value.replaceAll(new URL(base).origin, '<host>') : value;

const cookieAttributes = (setCookie) =>
  (setCookie ?? '')
    .split(';')
    .slice(1)
    .map((part) => part.trim().split('=')[0].toLowerCase())
    .sort()
    .join(',');

const oauthFields = (location, base) => {
  if (!location?.startsWith('https://github.com/login/oauth/authorize')) {
    return location;
  }
  const params = new URL(location).searchParams;
  return `authorize scope=${params.get('scope')} redirect_uri_path=${new URL(
    params.get('redirect_uri') ?? base,
  ).pathname} has_state=${params.has('state')}`;
};

export const probe = async (base, path, headers) => {
  const response = await fetch(new URL(path, base), {
    headers,
    redirect: 'manual',
  });
  const location = response.headers.get('location');
  return {
    status: response.status,
    location: path.startsWith('/.netlify/')
      ? oauthFields(location, base)
      : swapHost(location, base),
    cookie: cookieAttributes(response.headers.get('set-cookie')),
  };
};

const main = async () => {
  const [baseline, candidate] = process.argv.slice(2);
  if (!baseline || !candidate) {
    console.error('usage: parity.mjs <baseline-url> <candidate-url>');
    process.exit(2);
  }
  let failed = 0;
  for (const [id, path, headers] of rows) {
    const [a, b] = await Promise.all([
      probe(baseline, path, headers),
      probe(candidate, path, headers),
    ]);
    const same = JSON.stringify(a) === JSON.stringify(b);
    if (!same) failed += 1;
    console.log(
      `${same ? 'PASS' : 'DIFF'} row ${id} ${path}`,
      same ? a.status : `${JSON.stringify(a)} vs ${JSON.stringify(b)}`,
    );
  }
  process.exit(failed ? 1 : 0);
};

if (import.meta.url === `file://${process.argv[1]}`) await main();
