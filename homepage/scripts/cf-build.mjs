// Workers build: validates the deploy target, then runs the OpenNext build and
// writes the list of prerendered routes the Worker uses for real 404s.
import { spawnSync } from 'node:child_process';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { defaultLocale } from '../src/lib/i18n.ts';

const PRODUCTION_REPO = 'ocftw/open-star-ter-village';
const PRODUCTION_BRANCH = 'main';
export const targetStamp = '.open-next/cf-target.json';

const normalizeRepo = (repo) =>
  repo
    ?.trim()
    .toLowerCase()
    .replace(/\/+$/, '')
    .replace(/\.git$/, '');

export const validateTarget = (env) => {
  const target = env.CF_TARGET;
  if (target !== 'staging' && target !== 'production') {
    return 'CF_TARGET must be "staging" or "production"';
  }
  const repo = normalizeRepo(env.NEXT_PUBLIC_CMS_REPO);
  const branch = env.NEXT_PUBLIC_CMS_BRANCH;
  if (target === 'staging') {
    if (!repo || !branch?.trim()) {
      return 'staging needs NEXT_PUBLIC_CMS_REPO and NEXT_PUBLIC_CMS_BRANCH';
    }
    if (repo === PRODUCTION_REPO) {
      return 'staging must not target the production CMS repo';
    }
  } else if (
    (env.NEXT_PUBLIC_CMS_REPO && repo !== PRODUCTION_REPO) ||
    (branch && branch !== PRODUCTION_BRANCH)
  ) {
    return 'production must use the default CMS repo and branch';
  }
  return undefined;
};

// Next records i18n pages under locale-prefixed keys, including the default
// locale (`/zh-Hant/cards`). The default locale is also served unprefixed, so
// add those aliases (`/cards`, `/`).
export const routesFromManifest = (manifest) => {
  const routes = new Set();
  for (const key of Object.keys(manifest.routes ?? {})) {
    const route = key.length > 1 ? key.replace(/\/+$/, '') : key;
    routes.add(route);
    const prefix = `/${defaultLocale}`;
    if (route === prefix) routes.add('/');
    else if (route.startsWith(`${prefix}/`))
      routes.add(route.slice(prefix.length));
  }
  return [...routes];
};

const main = async () => {
  await rm(targetStamp, { force: true });
  const error = validateTarget(process.env);
  if (error) {
    console.error(error);
    process.exit(1);
  }
  const target = process.env.CF_TARGET;
  const args = ['exec', 'opennextjs-cloudflare', 'build'];
  if (target === 'production') args.push('--env', 'production');
  // Never reuse a Next build or inherit a different Wrangler environment.
  const env = {
    ...process.env,
    CLOUDFLARE_ENV: '',
    SKIP_NEXT_APP_BUILD: 'false',
  };
  if (env.NEXT_PUBLIC_CMS_REPO) {
    env.NEXT_PUBLIC_CMS_REPO = normalizeRepo(env.NEXT_PUBLIC_CMS_REPO);
  }
  const build = spawnSync('pnpm', args, { stdio: 'inherit', env });
  if (build.status !== 0) process.exit(build.status ?? 1);

  const manifest = JSON.parse(
    await readFile('.next/prerender-manifest.json', 'utf8'),
  );
  const routes = [...new Set([...routesFromManifest(manifest), '/404'])];
  await writeFile('.open-next/known-routes.json', JSON.stringify(routes));
  await writeFile(targetStamp, JSON.stringify({ target }));
};

if (import.meta.main) await main();
