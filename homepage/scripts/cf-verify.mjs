import { readFile } from 'node:fs/promises';
import { mainFile } from './main-file.mjs';
import { targetStamp } from './cf-build.mjs';

export const workerName = (target) => `open-star-ter-village-${target}`;

export const verifyBuild = async (target, stamp = targetStamp) => {
  if (target !== 'staging' && target !== 'production') {
    throw new Error('Unknown Wrangler deployment target.');
  }
  let builtFor;
  try {
    builtFor = JSON.parse(await readFile(stamp, 'utf8'))?.target;
  } catch {
    // An unreadable stamp is invalid, just like an unrecognized target.
  }
  if (builtFor !== 'staging' && builtFor !== 'production') {
    throw new Error('Missing or invalid build stamp. Run cf:build first.');
  }
  if (builtFor !== target) {
    throw new Error(
      `Cannot deploy a ${builtFor} build to ${target}. Run cf:build for ${target} first.`,
    );
  }
};

// Wrangler sets WRANGLER_COMMAND, but does not export --env to the hook.
// Use the target selected by wrangler.jsonc and check overrides after OpenNext
// has loaded the workspace and app .env files.
if (
  mainFile === import.meta.filename &&
  !['dev', 'types'].includes(process.env.WRANGLER_COMMAND)
) {
  const target = process.argv[2];
  const override = process.env.WRANGLER_CI_OVERRIDE_NAME;
  if (
    process.env.CLOUDFLARE_ENV ||
    (override !== undefined && override !== workerName(target))
  ) {
    throw new Error(
      'Unexpected Wrangler target override. Remove it or use cf:deploy.',
    );
  }
  await verifyBuild(target);
}
