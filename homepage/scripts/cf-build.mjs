// Stamp only a successful OpenNext build with a validated CMS target.
import { spawnSync } from 'node:child_process';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { mainFile } from './main-file.mjs';

const PRODUCTION_REPO = 'ocftw/open-star-ter-village';
const PRODUCTION_BRANCH = 'main';
export const targetStamp = '.open-next/cf-target.json';

// Reject paths that URL parsing could resolve to another GitHub repository.
const normalizeRepo = (repo) => {
  const [owner, name, extra] = repo.split('/');
  if (extra !== undefined || !name || owner.length > 39 || name.length > 100)
    return;
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/i.test(owner)) return;
  if (!/^[a-z0-9_.-]+$/i.test(name)) return;
  const slug = name.replace(/\.git$/i, '');
  if (!slug || slug === '.' || slug === '..' || /\.git$/i.test(slug)) return;
  return `${owner}/${slug}`.toLowerCase();
};

export const validateTarget = (env) => {
  const target = env.CF_TARGET;
  if (target !== 'staging' && target !== 'production') {
    return 'CF_TARGET must be "staging" or "production"';
  }
  const rawRepo = env.NEXT_PUBLIC_CMS_REPO;
  const repo = rawRepo === undefined ? undefined : normalizeRepo(rawRepo);
  if (rawRepo !== undefined && !repo) {
    return 'NEXT_PUBLIC_CMS_REPO must be a GitHub owner/name';
  }
  const branch = env.NEXT_PUBLIC_CMS_BRANCH;
  if (target === 'staging') {
    if (!repo || !branch?.trim()) {
      return 'staging needs NEXT_PUBLIC_CMS_REPO and NEXT_PUBLIC_CMS_BRANCH';
    }
    if (repo === PRODUCTION_REPO) {
      return 'staging must not target the production CMS repo';
    }
  } else if (
    (repo && repo !== PRODUCTION_REPO) ||
    (branch && branch !== PRODUCTION_BRANCH)
  ) {
    return 'production must use the default CMS repo and branch';
  }
  return undefined;
};

// Next and OpenNext load .env files after validation. Supply both values even
// when production relies on defaults so a file cannot change the CMS target.
export const buildEnvironment = (env) => ({
  ...env,
  NEXT_PUBLIC_CMS_REPO:
    env.CF_TARGET === 'production'
      ? PRODUCTION_REPO
      : normalizeRepo(env.NEXT_PUBLIC_CMS_REPO),
  NEXT_PUBLIC_CMS_BRANCH:
    env.CF_TARGET === 'production'
      ? PRODUCTION_BRANCH
      : env.NEXT_PUBLIC_CMS_BRANCH,
  CLOUDFLARE_ENV: '',
  SKIP_NEXT_APP_BUILD: 'false',
});

// Static files and _redirects can bypass worker.ts. Always start from the
// shared public rules, never from a previous target's generated assets.
export const writeAssetHeaders = async (
  target,
  file = '.open-next/assets/_headers',
) => {
  const rules = await readFile(
    new URL('../public/_headers', import.meta.url),
    'utf8',
  );
  const robots = target === 'staging' ? '\n/*\n  X-Robots-Tag: noindex\n' : '';
  await writeFile(file, rules + robots);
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
  const build = spawnSync('pnpm', args, {
    stdio: 'inherit',
    env: buildEnvironment(process.env),
  });
  if (build.status !== 0) process.exit(build.status ?? 1);

  await writeAssetHeaders(target);
  await writeFile(targetStamp, JSON.stringify({ target }));
};

if (mainFile === import.meta.filename) await main();
