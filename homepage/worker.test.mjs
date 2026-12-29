import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import test from 'node:test';

import { locales } from './src/lib/i18n.ts';
import {
  excludedPathGlobs,
  isExcludedFromLocaleRedirect,
  route,
} from './worker-routes.mjs';
import { routesFromManifest, validateTarget } from './scripts/cf-build.mjs';
import { deploy } from './scripts/cf-deploy.mjs';
import { rows } from './scripts/parity.mjs';

const knownRoutes = [
  '/',
  '/404',
  '/cards',
  '/en',
  '/en/cards',
  '/zh-Hant',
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
    ' ocftw/Open-Star-Ter-Village.GIT/ ',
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

test('cf:deploy runs only for the stamped environment', async (t) => {
  const dir = await mkdtemp('cf-test-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stamp = `${dir}/cf-target.json`;
  const calls = [];
  const run = (bin, args, options) => {
    assert.equal(options.env.CLOUDFLARE_ENV, '');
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
