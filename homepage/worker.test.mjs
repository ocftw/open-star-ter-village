import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import http from 'node:http';
import { resolve } from 'node:path';
import { Duplex } from 'node:stream';
import test from 'node:test';
import zlib from 'node:zlib';
import { unstable_readConfig } from 'wrangler';

import auth from '../netlify/functions/auth.mjs';
import callback from '../netlify/functions/callback.mjs';
import { locales } from './src/lib/i18n.ts';
import {
  excludedPathGlobs,
  finishResponse,
  isExcludedFromLocaleRedirect,
  route,
} from './worker-routes.mjs';
import { routesFromManifest } from './scripts/cf-routes.mjs';
import {
  writeAssetHeaders,
  buildEnvironment,
  validateTarget,
} from './scripts/cf-build.mjs';
import { deploy } from './scripts/cf-deploy.mjs';
import { main, probe, rows } from './scripts/parity.mjs';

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

const mockEnv = (t, env) => {
  const original = process.env;
  t.after(() => {
    process.env = original;
  });
  process.env = env;
};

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
  mockEnv(t, {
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

test('consecutive builds isolate static asset and redirect rules from Netlify', async (t) => {
  const dir = await mkdtemp('cf-test-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const output = dir + '/_headers';
  const source = resolve(import.meta.dirname, 'public/_headers');
  const rules = await readFile(source, 'utf8');
  assert.doesNotMatch(rules, /noindex/i);
  for (const target of ['production', 'staging', 'production']) {
    await writeAssetHeaders(target, output);
    const robots =
      target === 'staging' ? '\n/*\n  X-Robots-Tag: noindex\n' : '';
    assert.equal(await readFile(output, 'utf8'), rules + robots);
    assert.equal(await readFile(source, 'utf8'), rules);
  }
});

test('only staging adds noindex to pages, redirects, OAuth and real 404s', async () => {
  for (const target of ['staging', 'production']) {
    for (const [response, missing = false] of [
      [new Response('page', { headers: { 'cache-control': 'public' } })],
      [Response.redirect('https://site.test/en/', 307)],
      [
        new Response('callback', {
          status: 400,
          headers: { 'set-cookie': 'test=; Max-Age=0' },
        }),
      ],
      [
        new Response('error page', { headers: { 'cache-control': 'public' } }),
        true,
      ],
    ]) {
      const body = await response.clone().text();
      const expected = new Headers(response.headers);
      if (target === 'staging') expected.set('X-Robots-Tag', 'noindex');
      if (missing) expected.set('Cache-Control', 'private, no-store');
      const result = finishResponse(response, target, missing);
      assert.deepEqual([...result.headers], [...expected]);
      assert.equal(result.status, missing ? 404 : response.status);
      assert.equal(await result.text(), body);
    }
  }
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

test('cf:verify rejects an invalid target through a symlink', async (t) => {
  const dir = await mkdtemp('cf-test-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const link = `${dir}/scripts`;
  await symlink(resolve(import.meta.dirname, 'scripts'), link, 'dir');
  for (const flags of [[], ['--preserve-symlinks-main']]) {
    const result = spawnSync(
      process.execPath,
      [...flags, `${link}/cf-verify.mjs`, 'invalid'],
      { env: {}, encoding: 'utf8' },
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Unknown Wrangler deployment target/);
  }
});

test('cf:verify can be imported with a nonexistent argv[1]', () => {
  const result = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      "import './scripts/cf-verify.mjs'",
      'missing.mjs',
    ],
    { cwd: import.meta.dirname, env: {}, encoding: 'utf8' },
  );
  assert.equal(result.status, 0, result.stderr);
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
  mockEnv(t, {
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

test('only the named requests accept the approved Netlify and Worker results', async () => {
  const redirect = (status, location) =>
    new Response(null, { status, headers: location ? { location } : {} });
  for (const [id, path, oldStatus, oldLocation, status, location] of [
    [12, '/admin', 200, null, 308, '/admin/'],
    [16, '/', 301, '/en/', 307, '/en/'],
    [
      14,
      '/zh-tw/cards/?ref=webapp',
      307,
      '/en/zh-tw/cards/?ref=webapp',
      301,
      '/zh-Hant/cards/?ref=webapp',
    ],
    [
      15,
      '/s/manual?ref=webapp',
      307,
      '/en/s/manual?ref=webapp',
      301,
      'https://drive.google.com/file/d/1PQQfFv0QSdt3qymEEu5B_NrmKSsn34UI/view?usp=sharing',
    ],
  ]) {
    const row = parityRow(id, path);
    assert.deepEqual(row[2], EN);
    for (const baseline of [true, false]) {
      const check = (code, dest) =>
        probeResponse(row, redirect(code, dest), { baseline });
      const [code, dest] = baseline
        ? [oldStatus, oldLocation]
        : [status, location];
      assert.equal(await check(code, dest), baseline ? 'LEGACY' : 'PASS');
      assert.match(await check(302, dest), /unexpected/);
      assert.match(await check(code, 'https://wrong.test/en/'), /unexpected/);
      assert.match(
        await check(
          baseline ? status : oldStatus,
          baseline ? location : oldLocation,
        ),
        /unexpected/,
      );
    }
  }
  for (const baseline of [true, false]) {
    for (const [id, path, status, location] of [
      [10, '/favicon.ico', 200],
      [12, '/admin/', 308, '/admin/'],
      [14, '/zh-tw/cards/', 307, '/en/zh-tw/cards/'],
      [15, '/s/manual', 307, '/en/s/manual'],
    ])
      assert.match(
        await probeResponse(parityRow(id, path), redirect(status, location), {
          baseline,
        }),
        /unexpected/,
      );
  }
});

test('row 17 requires Chinese HTML and accepts the old redirect only on the baseline', async () => {
  for (const row of rows.filter(([id]) => id === 17)) {
    const redirect = Response.redirect('https://site.test/en/', 301);
    assert.equal(
      await probeResponse(row, redirect, { baseline: true }),
      'LEGACY',
    );
    assert.match(await probeResponse(row, redirect), /unexpected/);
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

const mockHttp = (t, reply) =>
  t.mock.method(
    http.globalAgent,
    'createConnection',
    () =>
      new Duplex({
        read() {},
        write(chunk, encoding, done) {
          reply(this, chunk);
          done();
        },
      }),
  );

test('row 18 requests identity encoding and omits Accept-Language on the wire', async (t) => {
  let sent = '';
  mockHttp(t, (socket, chunk) => {
    sent += chunk;
    socket.push(
      'HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n',
    );
  });
  assert.equal(await probe('http://site.test', parityRow(18)), 'PASS');
  assert.match(sent, /^GET \/ HTTP/);
  assert.match(sent, /^accept-encoding: identity\r?$/im);
  assert.doesNotMatch(sent, /accept-language/i);
});

const partialResponse = 'HTTP/1.1 200 OK\r\nContent-Length: 20\r\n\r\npartial';
const requestFailed = 'request failed or malformed response';

test('parity sanitizes a connection reset after headers', async (t) => {
  mockHttp(t, (socket) => {
    socket.push(partialResponse);
    setImmediate(() => socket.destroy(new Error('ECONNRESET private data')));
  });
  assert.equal(await probe('http://site.test', parityRow(18)), requestFailed);
});

test('parity bounds the wait for headers and for an incomplete body', async (t) => {
  t.mock.method(AbortSignal, 'timeout', () => {
    const controller = new AbortController();
    setImmediate(() => controller.abort());
    return controller.signal;
  });
  for (const response of ['', partialResponse]) {
    const connect = mockHttp(t, (socket) => socket.push(response));
    assert.equal(await probe('http://site.test', parityRow(18)), requestFailed);
    assert.ok(connect.mock.calls[0].result.destroyed);
    connect.mock.restore();
  }
});

test('parity decodes compressed Chinese HTML and unconfigured callbacks', async (t) => {
  mockEnv(t, {});
  const unconfigured = await callback(req('/.netlify/functions/callback'));
  const html = await unconfigured.text();
  const cookie = unconfigured.headers.get('set-cookie');
  const zh = '<html lang="zh-Hant">';
  const skip = 'SKIP OAuth app not configured';
  for (const [id, encoding, body, expected] of [
    [17, 'gzip', zlib.gzipSync(zh), 'PASS'],
    [17, 'br', zlib.brotliCompressSync(zh), 'PASS'],
    [20, 'gzip', zlib.gzipSync(html), skip],
    [20, 'deflate', zlib.deflateSync(html), skip],
    [20, 'zstd', zlib.zstdCompressSync(html), skip],
    [17, 'gzip', 'malformed', requestFailed],
    [17, 'unknown', zh, requestFailed],
  ]) {
    const status =
      id === 17 ? '200 OK' : `400 Bad Request\r\nSet-Cookie: ${cookie}`;
    const connect = mockHttp(t, (socket) => {
      socket.push(
        `HTTP/1.1 ${status}\r\nContent-Encoding: ${encoding}\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n`,
      );
      socket.push(body);
    });
    assert.equal(
      await probe('http://site.test', parityRow(id)),
      expected,
      encoding,
    );
    connect.mock.restore();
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
  assert.equal(await check(location), 'SKIP missing expected client id');
  assert.equal(
    await check(location, cookie, ' '),
    'SKIP missing expected client id',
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
  assert.equal(await check(0), 'unexpected callback error');
  assert.equal(await check(600), 'invalid clearing cookie');
  assert.equal(await check(0, 'error'), 'missing error handshake');
});

test('the real callback distinguishes missing secrets from missing state', async (t) => {
  mockEnv(t, {
    GITHUB_CLIENT_ID: 'test-id',
    OAUTH_STATE_SECRET: 'test-state-secret',
  });
  const check = () =>
    probe('https://site.test', parityRow(20), {
      request: async (url) =>
        (await route(new Request(url), { ...handlers, callback })).response,
    });
  assert.equal(await check(), 'SKIP OAuth app not configured');
  process.env.GITHUB_CLIENT_SECRET = 'test-secret';
  assert.equal(await check(), 'PASS');
});

test('parity saves sanitized variants, replays only against the candidate and rejects invalid files', async (t) => {
  const dir = await mkdtemp('parity-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = dir + '/baseline.json';
  const baseline = 'https://baseline.test';
  const candidate = 'https://candidate.test';
  const env = {
    GITHUB_CLIENT_ID: 'private-id',
    GITHUB_CLIENT_SECRET: 'private-secret',
    OAUTH_STATE_SECRET: 'private-signing-key',
    PARITY_BASELINE_CLIENT_ID: 'private-id',
    PARITY_CANDIDATE_CLIENT_ID: 'private-id',
  };
  mockEnv(t, env);
  const output = [];
  const hosts = new Set();
  let regression = false;
  const request = async (url, { headers }) => {
    hosts.add(url.origin);
    const path = url.pathname + url.search;
    if (path === '/en/nope/') return new Response(null, { status: 404 });
    const [id, , , status, location] = rows.find(
      ([, p, h]) => p === path && h === headers,
    );
    if (id === 19) return auth(new Request(url));
    if (id === 20) return callback(new Request(url));
    if (regression && id === 10) return new Response('soft 404');
    if (url.origin === baseline) {
      if (path === '/admin') return new Response('admin');
      if (
        id === 16 ||
        (id === 17 && headers['accept-language'] === 'zh-TW,en;q=0.8')
      )
        return Response.redirect(baseline + '/en/', 301);
      if ((id === 14 || id === 15) && url.search)
        return Response.redirect(baseline + '/en' + path, 307);
    }
    return new Response('<html lang="zh-Hant">private-body', {
      status,
      headers: location ? { location } : {},
    });
  };
  const run = (...args) => main(args, request, (line) => output.push(line));
  const replay = () => run('--baseline=' + file, candidate);
  assert.equal(await run(baseline, candidate, '--save-baseline=' + file), 0);
  assert.equal(output.at(-1), '29 passed, 0 skipped, 0 failed');
  const raw = await readFile(file, 'utf8');
  assert.doesNotMatch(
    raw + output.join(''),
    /private-|NEXT_LOCALE|osv_oauth|client_id|state=|signature|<html/,
  );
  const entries = JSON.parse(raw);
  assert.equal(new Set(entries.map((e) => e.variant)).size, rows.length);
  assert.deepEqual(
    entries.filter((e) => e.variant.startsWith('17 ')).map((e) => e.status),
    [200, 301],
  );
  const save = (data) => writeFile(file, JSON.stringify(data));
  await save(entries.reverse());
  hosts.clear();
  assert.equal(await replay(), 0);
  assert.deepEqual([...hosts], [candidate]);

  delete env.PARITY_CANDIDATE_CLIENT_ID;
  delete env.PARITY_BASELINE_CLIENT_ID;
  delete env.GITHUB_CLIENT_SECRET;
  assert.equal(await replay(), 0);
  assert.equal(output.at(-1), '27 passed, 2 skipped, 0 failed');
  regression = true;
  assert.equal(await replay(), 1);
  assert.equal(output.at(-1), '26 passed, 2 skipped, 1 failed');
  regression = false;
  assert.equal(await run(baseline, candidate, '--save-baseline=' + file), 0);
  Object.assign(env, {
    GITHUB_CLIENT_SECRET: 'private-secret',
    PARITY_CANDIDATE_CLIENT_ID: 'private-id',
  });
  assert.equal(await replay(), 0);
  assert.equal(output.at(-1), '27 passed, 2 skipped, 0 failed');

  hosts.clear();
  await writeFile(file, '{');
  assert.equal(await replay(), 2);
  for (const invalid of [
    entries.slice(1),
    [entries[1], ...entries.slice(1)],
    [{ ...entries[0], status: 301 }, ...entries.slice(1)],
    [{ ...entries[0], location: '/wrong' }, ...entries.slice(1)],
    [{ ...entries[0], extra: 'private' }, ...entries.slice(1)],
  ]) {
    await save(invalid);
    assert.equal(await replay(), 2);
  }
  assert.equal(hosts.size, 0);
});
