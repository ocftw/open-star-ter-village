import { execFileSync } from 'node:child_process';
import { mainFile } from './main-file.mjs';
import { verifyBuild, workerName } from './cf-verify.mjs';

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

export const deploy = async (args, run, stamp) => {
  const target = deployTarget(args);
  await verifyBuild(target, stamp);

  // Staging is the top-level Wrangler config, not a named environment.
  const command = ['exec', 'opennextjs-cloudflare', 'deploy'];
  if (target === 'production') command.push('--env', 'production');
  command.push('--', '--keep-vars');
  // OpenNext fills absent keys from .env files. Pin the name because Wrangler
  // treats even an empty CI override as a literal Worker name.
  const env = {
    ...process.env,
    CLOUDFLARE_ENV: '',
    WRANGLER_CI_OVERRIDE_NAME: workerName(target),
  };
  delete env.WRANGLER_API_ENVIRONMENT;
  delete env.CLOUDFLARE_API_BASE_URL;
  delete env.CF_API_BASE_URL;
  delete env.CLOUDFLARE_BASE_URL;
  delete env.CLOUDFLARE_COMPLIANCE_REGION;
  run('pnpm', command, { stdio: 'inherit', env });
};

if (mainFile === import.meta.filename) {
  try {
    await deploy(process.argv.slice(2), execFileSync);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
