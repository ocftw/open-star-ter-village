import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import test from 'node:test';
import { unstable_readConfig } from 'wrangler';

import auth from '../netlify/functions/auth.mjs';
import callback from '../netlify/functions/callback.mjs';
import { locales } from './src/lib/i18n.ts';
import {
  excludedPathGlobs,
  isExcludedFromLocaleRedirect,
  route,
} from './worker-routes.mjs';
import { routesFromManifest } from './scripts/cf-routes.mjs';
import { buildEnvironment, validateTarget } from './scripts/cf-build.mjs';
import { deploy } from './scripts/cf-deploy.mjs';
import { probe, rows } from './scripts/parity.mjs';

const knownRoutes = [
  '/',
  '/404',
  '/cards',
  '/en',
  '/en/404',
  '/en/cards',
  '/zh-Hant',
  '/zh-Hant/404',
  '/zh-Hant/cards',
];
const ok = async () => new Response('ok');
const handlers = { auth: ok, callback: ok, knownRoutes };
const req = (path, headers = {}) =>
  new Request(`https://site.test${path}`, { headers });
const EN = { 'accept-language': 'en-US,en;q=0.9' };

// Netlify glob: `/x/*` matches `/x/` and anything below, other globs are exact.
const globMatches = (glob, pathname) =>
  glob.endsWith('/*')
    ? pathname.startsWith(glob.slice(0, -1))
    : glob === pathname;

test('exclusion rules match the edge function config.excludedPath', () => {
  const samples = [
    '/',
    '/admin',
    '/admin/',
    '/admin/x',
    '/_next/static/a.js',
    '/.netlify/functions/auth',
    '/cards/',
    '/nope/',
    '/administrator/',
    '/enx/',
    ...locales.flatMap((l) => [`/${l}`, `/${l}/`, `/${l}/cards/`, `/${l}x/`]),
  ];
  for (const pathname of samples) {
    assert.equal(
      isExcludedFromLocaleRedirect(pathname),
      excludedPathGlobs.some((glob) => globMatches(glob, pathname)),
      pathname,
    );
  }
});

test('OAuth paths go to the existing handlers', async () => {
  const seen = [];
  const mark = (name) => async () => (seen.push(name), new Response(name));
  const deps = { ...handlers, auth: mark('auth'), callback: mark('callback') };
  await route(req('/.netlify/functions/auth', EN), deps);
  await route(req('/.netlify/functions/callback'), deps);
  assert.deepEqual(seen, ['auth', 'callback']);
});

test('Worker token exchange sends the full registered callback URL', async (t) => {
  t.mock.property(process, 'env', {
    GITHUB_CLIENT_ID: 'test-client',
    GITHUB_CLIENT_SECRET: 'test-secret',
    OAUTH_STATE_SECRET: 'test-state-secret',
  });
  const exchange = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ access_token: 'mock-token' }),
  );
  const deps = { ...handlers, auth, callback };
  const { response } = await route(req('/.netlify/functions/auth'), deps);
  const url = new URL(response.headers.get('location'));
  const cookie = response.headers.get('set-cookie').split(';')[0];
  const result = await route(
    req(
      `/.netlify/functions/callback?code=abc&state=${url.searchParams.get('state')}`,
      { cookie },
    ),
    deps,
  );
  assert.equal(result.response.status, 200);
  assert.equal(exchange.mock.callCount(), 1);
  const [endpoint, options] = exchange.mock.calls[0].arguments;
  assert.equal(endpoint, 'https://github.com/login/oauth/access_token');
  assert.equal(
    JSON.parse(options.body).redirect_uri,
    'https://site.test/.netlify/functions/callback',
  );
});

test('root passes the highest-ranked supported locale and cookie to OpenNext', async () => {
  for (const [language, expected] of [
    ['zh-TW,en;q=0.8', 'zh-Hant'],
    ['zh-TW,zh;q=0.9,en;q=0.8', 'zh-Hant'],
    ['fr,zh-HK;q=0.8,en;q=0.2', 'zh-Hant'],
    ['zh-TW;q=0.2,en;q=0.8', 'en'],
  ]) {
    const cookie = expected === 'en' ? 'NEXT_LOCALE=zh-Hant' : 'NEXT_LOCALE=en';
    const result = await route(
      req('/?ref=webapp', { 'accept-language': language, cookie }),
      handlers,
    );
    assert.equal(result.type, 'next');
    assert.equal(result.request.headers.get('accept-language'), expected);
    assert.equal(result.request.headers.get('cookie'), cookie);
    assert.equal(result.request.url, 'https://site.test/?ref=webapp');
  }
});

test('direct error pages use the uncached 404 response even with English headers', async () => {
  for (const path of ['/404/', '/en/404/', '/zh-Hant/404/', '/EN/404']) {
    const result = await route(req(path, EN), handlers);
    assert.equal(result.type, 'not-found', path);
    assert.equal(
      new URL(result.request.url).pathname,
      path === '/EN/404' ? '/en/404/' : path,
    );
  }
});

test('locale redirect applies to unprefixed pages only', async () => {
  const redirect = await route(req('/cards/?ref=webapp', EN), handlers);
  assert.equal(redirect.response.status, 307);
  assert.equal(
    redirect.response.headers.get('location'),
    '/en/cards/?ref=webapp',
  );

  for (const path of ['/en/cards/', '/admin/', '/']) {
    const result = await route(req(path, EN), handlers);
    assert.notEqual(result.type, 'response', path);
  }
  const cookie = await route(
    req('/cards/', { ...EN, cookie: 'NEXT_LOCALE=zh-Hant' }),
    handlers,
  );
  assert.equal(cookie.type, 'next');
});

test('only the locale segment of a known route is case-insensitive', async () => {
  for (const path of ['/EN/cards/', '/ZH-HANT/cards/', '/En/cards/', '/EN/']) {
    assert.equal((await route(req(path, EN), handlers)).type, 'next', path);
  }
  for (const path of ['/EN/nope/', '/EN/Cards/']) {
    assert.equal(
      (await route(req(path, EN), handlers)).type,
      'not-found',
      path,
    );
  }
});

test('OpenNext receives the canonical locale with the query and headers intact', async () => {
  const result = await route(req('/ZH-HANT/cards/?ref=webapp', EN), handlers);
  assert.equal(result.type, 'next');
  assert.equal(
    result.request.url,
    'https://site.test/zh-Hant/cards/?ref=webapp',
  );
  assert.equal(
    result.request.headers.get('accept-language'),
    EN['accept-language'],
  );
});

test('missing pages use the canonical locale without forwarding the query', async () => {
  for (const [path, fallback] of [
    ['/en/nope/', '/en/404/'],
    ['/EN/nope/?ref=abc', '/en/404/'],
    ['/ZH-HANT/nope/', '/zh-Hant/404/'],
    ['/enough/', '/404/'],
    ['/favicon.ico', '/404/'],
  ]) {
    const result = await route(req(path), handlers);
    assert.equal(result.type, 'not-found');
    assert.equal(result.request.url, 'https://site.test' + fallback);
  }
});

test('unknown paths and missing files are not found, never localized', async () => {
  assert.equal(
    (await route(req('/favicon.ico', EN), handlers)).type,
    'not-found',
  );
  assert.equal((await route(req('/en/nope/', EN), handlers)).type, 'not-found');
  assert.equal((await route(req('/en/cards/'), handlers)).type, 'next');
  assert.equal((await route(req('/_next/data/x.json'), handlers)).type, 'next');
});

test('cf-build validates the deploy target', () => {
  assert.ok(validateTarget({}));
  assert.ok(validateTarget({ CF_TARGET: 'staging' }));
  assert.ok(
    validateTarget({
      CF_TARGET: 'staging',
      NEXT_PUBLIC_CMS_REPO: 'ocftw/open-star-ter-village',
      NEXT_PUBLIC_CMS_BRANCH: 'x',
    }),
  );
  assert.equal(
    validateTarget({
      CF_TARGET: 'staging',
      NEXT_PUBLIC_CMS_REPO: 'me/test',
      NEXT_PUBLIC_CMS_BRANCH: 'test',
    }),
    undefined,
  );
  assert.equal(validateTarget({ CF_TARGET: 'production' }), undefined);
  assert.ok(
    validateTarget({
      CF_TARGET: 'production',
      NEXT_PUBLIC_CMS_REPO: 'me/test',
    }),
  );
});

test('CMS repository aliases identify production regardless of case', () => {
  for (const repo of [
    'OCFTW/open-star-ter-village',
    'ocftw/Open-Star-Ter-Village.GIT',
  ]) {
    const cms = { NEXT_PUBLIC_CMS_REPO: repo, NEXT_PUBLIC_CMS_BRANCH: 'main' };
    assert.match(
      validateTarget({ ...cms, CF_TARGET: 'staging' }),
      /production CMS repo/,
    );
    assert.equal(
      validateTarget({ ...cms, CF_TARGET: 'production' }),
      undefined,
    );
  }
  assert.ok(
    validateTarget({ CF_TARGET: 'production', NEXT_PUBLIC_CMS_BRANCH: 'Main' }),
  );
});

test('both builds reject invalid GitHub paths before Decap can resolve them', () => {
  for (const repo of [
    'ocftw/open-star-ter-village/.',
    'ocftw/open-star-ter-village/%2e',
    'ocftw/open-star-ter-village/',
    ' ocftw/open-star-ter-village ',
    'user',
    '',
    '/name',
    'user/',
    'user//name',
    'user/a/b',
    'user/.',
    'user/..',
    'user/..git',
    'user/...git',
    'user/.git',
    'ocftw/open-star-ter-village.git.git',
    'user/%2Fname',
    'user/name?x',
    'user/name#x',
    'user/a b',
    'user/a\\b',
    '-org/name',
    'org-/name',
    'o--rg/name',
    'org_1/name',
    'org.x/name',
    'org/na\nme',
    'org/K',
    'x'.repeat(40) + '/name',
    'org/' + 'x'.repeat(101),
  ]) {
    for (const CF_TARGET of ['staging', 'production']) {
      assert.match(
        validateTarget({
          CF_TARGET,
          NEXT_PUBLIC_CMS_REPO: repo,
          NEXT_PUBLIC_CMS_BRANCH: 'main',
        }),
        /owner\/name/,
        repo,
      );
    }
  }
  assert.equal(
    validateTarget({
      CF_TARGET: 'staging',
      NEXT_PUBLIC_CMS_REPO: 'org-1/Test.repo_2',
      NEXT_PUBLIC_CMS_BRANCH: 'main',
    }),
    undefined,
  );
});

test('the Next subprocess receives explicit CMS settings before dotenv loads', () => {
  const production = buildEnvironment({ CF_TARGET: 'production' });
  assert.equal(production.NEXT_PUBLIC_CMS_REPO, 'ocftw/open-star-ter-village');
  assert.equal(production.NEXT_PUBLIC_CMS_BRANCH, 'main');
  const staging = buildEnvironment({
    CF_TARGET: 'staging',
    NEXT_PUBLIC_CMS_REPO: 'Me/Test.git',
    NEXT_PUBLIC_CMS_BRANCH: 'preview',
  });
  assert.equal(staging.NEXT_PUBLIC_CMS_REPO, 'me/test');
  assert.equal(staging.NEXT_PUBLIC_CMS_BRANCH, 'preview');
});

test('Wrangler selects a stamp guard for each target and allows unstamped local dev', async (t) => {
  const dir = await mkdtemp('cf-test-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(`${dir}/.open-next`);
  for (const target of ['staging', 'production']) {
    const config = unstable_readConfig({
      config: resolve(import.meta.dirname, 'wrangler.jsonc'),
      env: target === 'production' ? target : '',
    });
    assert.equal(config.name, `open-star-ter-village-${target}`);
    const [node, script, ...args] = config.build.command.split(' ');
    assert.equal(node, 'node');
    const run = (env = {}) =>
      spawnSync(
        process.execPath,
        [resolve(import.meta.dirname, script), ...args],
        {
          cwd: dir,
          env: { WRANGLER_COMMAND: 'deploy', ...env },
          encoding: 'utf8',
        },
      );
    const stamp = `${dir}/.open-next/cf-target.json`;
    await rm(stamp, { force: true });
    assert.equal(run({ WRANGLER_COMMAND: 'dev' }).status, 0);
    assert.match(run().stderr, /Missing or invalid build stamp/);
    const other = target === 'production' ? 'staging' : 'production';
    await writeFile(stamp, JSON.stringify({ target: other }));
    assert.match(run().stderr, /Cannot deploy/);
    await writeFile(stamp, JSON.stringify({ target }));
    assert.equal(run().status, 0);
    assert.equal(run({ WRANGLER_CI_OVERRIDE_NAME: config.name }).status, 0);
    assert.match(
      run({ WRANGLER_CI_OVERRIDE_NAME: `open-star-ter-village-${other}` })
        .stderr,
      /target override/,
    );
    assert.match(
      run({ CLOUDFLARE_ENV: 'production' }).stderr,
      /target override/,
    );
  }
});

test('cf:deploy runs only for the stamped environment', async (t) => {
  const dir = await mkdtemp('cf-test-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stamp = `${dir}/cf-target.json`;
  const overrides = [
    'WRANGLER_API_ENVIRONMENT',
    'CLOUDFLARE_API_BASE_URL',
    'CF_API_BASE_URL',
    'CLOUDFLARE_BASE_URL',
    'CLOUDFLARE_COMPLIANCE_REGION',
  ];
  t.mock.property(process, 'env', {
    ...Object.fromEntries(overrides.map((name) => [name, 'test-override'])),
    WRANGLER_CI_OVERRIDE_NAME: 'wrong-worker',
    CLOUDFLARE_ENV: 'wrong-environment',
    WRANGLER_CI_MATCH_TAG: 'test-override',
  });
  const calls = [];
  const run = (bin, args, options) => {
    // Simulate OpenNext filling missing keys from app or workspace .env files.
    options.env.WRANGLER_CI_OVERRIDE_NAME ??= 'wrong-worker';
    options.env.CLOUDFLARE_ENV ??= 'wrong-environment';
    const target = args.includes('production') ? 'production' : 'staging';
    assert.equal(
      options.env.WRANGLER_CI_OVERRIDE_NAME,
      `open-star-ter-village-${target}`,
    );
    assert.equal(options.env.CLOUDFLARE_ENV, '');
    for (const name of overrides) assert.ok(!(name in options.env), name);
    assert.equal(options.env.WRANGLER_CI_MATCH_TAG, 'test-override');
    calls.push([bin, ...args]);
  };
  const check = (...args) => deploy(args, run, stamp);

  await assert.rejects(check(), /Missing or invalid build stamp/);
  await writeFile(stamp, '{');
  await assert.rejects(check(), /Missing or invalid build stamp/);
  await writeFile(stamp, JSON.stringify({ target: 'staging' }));
  await assert.rejects(
    check('--env', 'production'),
    /staging build to production/,
  );
  assert.deepEqual(calls, []);

  const base = ['pnpm', 'exec', 'opennextjs-cloudflare', 'deploy'];
  await check();
  assert.deepEqual(calls.pop(), [...base, '--', '--keep-vars']);

  await writeFile(stamp, JSON.stringify({ target: 'production' }));
  await assert.rejects(check(), /production build to staging/);
  await assert.rejects(check('--env=staging'), /production build to staging/);
  for (const args of [
    ['--env', 'production', '--env=staging'],
    ['--env=production', '--', '-e', 'staging'],
    ['--env', 'production', '--config', 'other.jsonc'],
    ['--name', 'open-star-ter-village-production'],
    ['--env', 'unknown'],
  ]) {
    await assert.rejects(check(...args), /Usage/);
  }
  assert.deepEqual(calls, []);

  for (const args of [['--env', 'production'], ['--env=production']]) {
    await check(...args);
    assert.deepEqual(calls.pop(), [
      ...base,
      '--env',
      'production',
      '--',
      '--keep-vars',
    ]);
  }
});

test('route manifest keys are normalized and the parity matrix is complete', () => {
  assert.deepEqual(
    routesFromManifest({
      routes: {
        '/zh-Hant': {},
        '/zh-Hant/cards': {},
        '/zh-Hant/admin': {},
        '/en': {},
        '/en/cards/': {},
      },
    }).sort(),
    [
      '/',
      '/admin',
      '/cards',
      '/en',
      '/en/cards',
      '/zh-Hant',
      '/zh-Hant/admin',
      '/zh-Hant/cards',
    ],
  );
  assert.equal(new Set(rows.map(([id]) => id)).size, 21);
});

const parityRow = (id, path) =>
  rows.find(([n, p]) => n === id && (!path || p === path));

const probeResponse = (row, response, options) =>
  probe('https://site.test', row, {
    request: async () => response,
    ...options,
  });

test('parity rejects identical wrong results and limits waivers to exact responses', async () => {
  const soft404 = new Response('ok');
  for (const host of ['https://a.test', 'https://b.test']) {
    assert.match(
      await probe(host, parityRow(10), { request: async () => soft404 }),
      /unexpected/,
    );
  }
  for (const [row, status, location] of [
    [parityRow(12, '/admin'), 308, '/admin/'],
    [parityRow(16), 307, '/en/'],
  ]) {
    const response = new Response(null, {
      status,
      headers: location ? { location } : {},
    });
    assert.match(await probeResponse(row, response), /unexpected/);
    assert.equal(await probeResponse(row, response, { waive: true }), 'WAIVED');
    assert.match(
      await probeResponse(
        row,
        Response.redirect('https://wrong.test/en/', 307),
        { waive: true },
      ),
      /unexpected/,
    );
  }
  assert.match(
    await probeResponse(
      parityRow(12, '/admin/'),
      Response.redirect('https://site.test/admin/', 308),
      { waive: true },
    ),
    /unexpected/,
  );
});

test('row 17 requires Chinese HTML and accepts the old redirect only on the baseline', async () => {
  for (const row of rows.filter(([id]) => id === 17)) {
    const redirect = Response.redirect('https://site.test/en/', 301);
    assert.equal(
      await probeResponse(row, redirect, { baseline: true }),
      'LEGACY',
    );
    assert.match(
      await probeResponse(row, redirect, { waive: true }),
      /unexpected/,
    );
    for (const baseline of [true, false]) {
      assert.equal(
        await probeResponse(row, new Response('<html lang="zh-Hant">'), {
          baseline,
        }),
        'PASS',
      );
      assert.match(
        await probeResponse(row, new Response('<html lang="en">'), {
          baseline,
        }),
        /Chinese/,
      );
    }
  }
});

test('legacy redirects take precedence over English and preserve the intended query', async () => {
  for (const [id, path, location] of [
    [14, '/zh-tw/cards/?ref=webapp', '/zh-Hant/cards/?ref=webapp'],
    [
      15,
      '/s/manual?ref=webapp',
      'https://drive.google.com/file/d/1PQQfFv0QSdt3qymEEu5B_NrmKSsn34UI/view?usp=sharing',
    ],
  ]) {
    const row = parityRow(id, path);
    assert.deepEqual(row[2], EN);
    assert.equal(
      await probeResponse(
        row,
        new Response(null, { status: 301, headers: { location } }),
      ),
      'PASS',
    );
    assert.match(
      await probeResponse(row, Response.redirect('https://site.test/en/', 307)),
      /unexpected/,
    );
  }
});

test('parity follows only the expected row 13 redirect and requires a terminal 404', async () => {
  for (const [destination, status, expected] of [
    ['/en/nope/', 404, 'PASS'],
    ['/en/nope/', 200, 'expected terminal 404'],
    [
      'https://elsewhere.test/en/nope/',
      404,
      'unexpected status or Location (HTTP 307)',
    ],
  ]) {
    const seen = [];
    const request = async (url, options) => {
      seen.push([url.pathname, options.redirect]);
      return seen.length === 1
        ? new Response(null, {
            status: 307,
            headers: { location: destination },
          })
        : new Response(null, { status });
    };
    assert.equal(
      await probe('https://site.test', parityRow(13), { request }),
      expected,
    );
    const paths = [['/nope/', 'manual']];
    if (destination.startsWith('/')) paths.push(['/en/nope/', 'manual']);
    assert.deepEqual(seen, paths);
  }
});

test('OAuth parity checks the app, same-origin callback, state and cookie without leaking fields', async () => {
  const params = new URLSearchParams({
    client_id: 'private-id',
    state: 'private-state',
    scope: 'public_repo',
    redirect_uri: 'https://site.test/.netlify/functions/callback',
  });
  const location = 'https://github.com/login/oauth/authorize?' + params;
  const cookie =
    'osv_oauth_state=private-state.signature; Secure; Max-Age=600; Path=/; HttpOnly; SameSite=Lax';
  const check = (url, value = cookie, clientId) =>
    probeResponse(
      parityRow(19),
      new Response(null, {
        status: 302,
        headers: { location: url, 'set-cookie': value },
      }),
      { clientId },
    );
  assert.equal(await check(location), 'missing expected client id');
  assert.equal(
    await check(location, cookie, ' '),
    'missing expected client id',
  );
  assert.equal(await check(location, cookie, 'private-id'), 'PASS');
  assert.equal(await check(location, cookie, 'different'), 'invalid client id');
  for (const url of [
    location.replace('client_id=', 'missing='),
    location.replace('private-id', ''),
    location.replace('site.test', 'wrong.test'),
    location.replace('public_repo', 'repo'),
    location.replace('private-state', 'other'),
    location.replace('github.com', 'github.com.invalid'),
    'https://[invalid?' + params,
  ]) {
    const result = await check(url, cookie, 'private-id');
    assert.notEqual(result, 'PASS');
    assert.doesNotMatch(result, /private-|signature|client_id|redirect_uri/);
  }
  for (const attr of ['Secure', 'HttpOnly', 'Lax', '600', 'Path=/']) {
    assert.equal(
      await check(location, cookie.replace(attr, 'wrong'), 'private-id'),
      'invalid state or cookie',
    );
  }
});

test('callback parity requires the error handshake and expired state cookie', async () => {
  const body = 'authorizing:github authorization:github:error:';
  const check = (age, html = body) =>
    probeResponse(
      parityRow(20),
      new Response(html, {
        status: 400,
        headers: {
          'set-cookie': `osv_oauth_state=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${age}`,
        },
      }),
    );
  assert.equal(await check(0), 'PASS');
  assert.equal(await check(600), 'invalid clearing cookie');
  assert.equal(await check(0, 'error'), 'missing error handshake');
});
