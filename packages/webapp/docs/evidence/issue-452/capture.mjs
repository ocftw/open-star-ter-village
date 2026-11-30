import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Dev server + test login, with real PostgreSQL via TEST_DATABASE_URL.
// Default to the v3 screenshots. Pass --baseline to regenerate the earlier set.
const webapp = new URL('../../../', import.meta.url);
const baseline = process.argv.includes('--baseline');
const uiOnly = process.argv.includes('--ui-only');
const env = {
  ...process.env,
  E2E_REQUIRE_DB: '1',
  AUTH_TEST_LOGIN: '1',
  PLAYWRIGHT_WEB_PORT: '3590',
  PLAYWRIGHT_GAME_SERVER_PORT: '3591',
  MEMBER_EVIDENCE_DIR: fileURLToPath(new URL('./', import.meta.url)),
};
const title = baseline ? 'member sign-in persists' : uiOnly
  ? 'status fixture|sign-in failure'
  : 'member intents|sign-in failure';
let result = spawnSync('pnpm', ['e2e', 'e2e/member-sign-in-persist.spec.ts', '--reporter=line', '-g', title], {
  cwd: webapp, env, stdio: 'inherit',
});
// Production build (run `pnpm e2e:production` once first): lobby-header-mobile (390px, member notice).
if (baseline && result.status === 0 && existsSync(new URL('.next/standalone', webapp))) {
  result = spawnSync('pnpm', ['exec', 'playwright', 'test', '--config', 'playwright.production.config.ts', '-g', '390px lobby header'], {
    cwd: webapp, env: { ...env, PLAYWRIGHT_PRODUCTION_WEB_PORT: '3593', PLAYWRIGHT_BROWSERS_PATH: '/tmp/pw-browsers' }, stdio: 'inherit',
  });
}
process.exitCode = result.status ?? 1;
