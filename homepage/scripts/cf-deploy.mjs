import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { targetStamp } from './cf-build.mjs';

const deployTarget = (args) => {
  if (args.length === 0) return 'staging';
  for (const target of ['staging', 'production']) {
    if (
      (args.length === 1 && args[0] === `--env=${target}`) ||
      (args.length === 2 && args[0] === '--env' && args[1] === target)
    )
      return target;
  }
  throw new Error('Usage: cf:deploy [--env staging|production]');
};

export const deploy = async (args, run, stamp = targetStamp) => {
  const target = deployTarget(args);
  let builtFor;
  try {
    builtFor = JSON.parse(await readFile(stamp, 'utf8'))?.target;
  } catch {
    throw new Error('Missing or invalid build stamp. Run cf:build first.');
  }
  if (builtFor !== target) {
    throw new Error(
      `Cannot deploy a ${builtFor} build to ${target}. Run cf:build for ${target} first.`,
    );
  }

  // Staging is the top-level Wrangler config, not a named environment.
  const command = ['exec', 'opennextjs-cloudflare', 'deploy'];
  if (target === 'production') command.push('--env', 'production');
  command.push('--', '--keep-vars');
  // Wrangler's CI name takes precedence over even an explicit --env.
  // Keep account credentials and the CI match tag, which verifies the Worker.
  const env = { ...process.env, CLOUDFLARE_ENV: '' };
  delete env.WRANGLER_CI_OVERRIDE_NAME;
  delete env.WRANGLER_API_ENVIRONMENT;
  delete env.CLOUDFLARE_API_BASE_URL;
  delete env.CF_API_BASE_URL;
  delete env.CLOUDFLARE_BASE_URL;
  delete env.CLOUDFLARE_COMPLIANCE_REGION;
  run('pnpm', command, { stdio: 'inherit', env });
};

if (import.meta.main) {
  try {
    await deploy(process.argv.slice(2), execFileSync);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
