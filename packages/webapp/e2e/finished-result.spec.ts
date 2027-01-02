import { expect, test, type Page } from '@playwright/test';
import { Client, LobbyClient } from 'boardgame.io/client';
import { SocketIO } from 'boardgame.io/multiplayer';
import { Pool } from 'pg';
import { OpenStarTerVillage } from '../src/game/game';
import { readHostTokenSecret } from '../src/server/persistence/hostToken';
import { issueTestHostToken } from '../src/server/persistence/testHostToken';
import { dismissRoundStartOverlay } from './devTools';

/** #419: what the URL of a finished match shows, during and after its grace period. */
const gameName = 'OpenStarTerVillage';
const server = `http://localhost:${process.env.PLAYWRIGHT_GAME_SERVER_PORT ?? '3001'}`;
const lobby = new LobbyClient({ server });
const databaseUrl = process.env.TEST_DATABASE_URL;
const viewports = [{ width: 1280, height: 900 }, { width: 390, height: 844 }];

async function expectCard(page: Page, title: string) {
  await expect(page.getByTestId('archived-result')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId('archived-result-title')).toHaveText(title);
  await expect(page.getByTestId('match-expired-note')).toHaveCount(0);
  await expect(page.locator('[data-game-board]')).toHaveCount(0);
  await expect(page.getByRole('link', { name: /回大廳/ })).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
}

for (const viewport of viewports) {
  test(`shows the read-only result card at ${viewport.width}px (mocked response)`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const headers = { 'access-control-allow-origin': '*' };
    await page.route(`${server}/games/${gameName}/old-match`, (route) => route.fulfill({ status: 404, headers, body: 'not found' }));
    await page.route(`${server}/games/${gameName}/old-match/result`, (route) => route.fulfill({
      headers,
      json: {
        endedAt: Date.UTC(2026, 11, 31, 12, 8),
        winners: ['2'],
        players: [
          { playerID: '2', nickname: '小美', score: 62, rank: 1 },
          { playerID: '0', nickname: '星村旅人', score: 55, rank: 2 },
          { playerID: '1', nickname: '阿明', score: 48, rank: 3 },
          { playerID: '3', nickname: 'Kai', score: 48, rank: 3 },
        ],
      },
    }));
    await page.goto('/game/old-match');
    await expectCard(page, '小美 獲勝！');
    await expect(page.getByTestId(/^result-rank-/)).toHaveText(['1', '2', '3', '3']);
    await expect(page.getByRole('heading', { name: '這局已經結束' })).toBeVisible();
    await expect(page.getByText(/^2026\/12\/31 \d\d:08 結束$/)).toBeVisible();
    await page.screenshot({ path: `test-results/finished-result-card-${viewport.width}.png`, animations: 'disabled' });
  });
}

/** A real member-hosted match, finished through a socket, then left by everyone. */
async function finishedAndLeft(memberId: string) {
  const token = await issueTestHostToken(readHostTokenSecret(process.env.GAME_SERVER_AUTH_SECRET)!, { sub: memberId });
  const { matchID } = await lobby.createMatch(gameName, { numPlayers: 2 }, { headers: { Authorization: `Bearer ${token}` } });
  const credentials: string[] = [];
  for (const [playerID, playerName] of [['0', '阿村'], ['1', '小青']]) {
    credentials.push((await lobby.joinMatch(gameName, matchID, { playerID, playerName, data: { displayName: playerName } })).playerCredentials);
  }
  await lobby.updatePlayer(gameName, matchID, { playerID: '0', credentials: credentials[0], data: { started: true, displayName: '阿村' } });
  const client = Client({
    game: OpenStarTerVillage, matchID, playerID: '0', credentials: credentials[0], multiplayer: SocketIO({ server }),
  });
  try {
    client.start();
    await expect.poll(() => client.getState()?.isConnected).toBe(true);
    client.events.endGame!({ winners: ['0'] });
    await expect.poll(() => client.getState()?.ctx.gameover).toBeTruthy();
  } finally {
    client.stop();
  }
  for (const playerID of ['0', '1']) {
    await lobby.leaveMatch(gameName, matchID, { playerID, credentials: credentials[Number(playerID)] });
  }
  return matchID;
}

test('a real match: a fresh browser sees the final board after everyone left, and the card once the grace period is over', async ({ browser }) => {
  test.setTimeout(120_000);
  if (!databaseUrl) {
    expect(process.env.E2E_REQUIRE_DB, 'TEST_DATABASE_URL is required when E2E_REQUIRE_DB=1').not.toBe('1');
    test.skip(true, 'Set TEST_DATABASE_URL to run the real PostgreSQL flow');
    return;
  }
  if (!readHostTokenSecret(process.env.GAME_SERVER_AUTH_SECRET)) throw new Error('This flow requires a throwaway GAME_SERVER_AUTH_SECRET.');
  const db = new Pool({ connectionString: databaseUrl });
  const memberId = `e2e-finished-${Date.now()}`;
  const matches: string[] = [];
  try {
    await db.query('insert into users (id, nickname) values ($1, $2)', [memberId, '阿村']);
    const recent = await finishedAndLeft(memberId);
    matches.push(recent);
    const old = await finishedAndLeft(memberId);
    matches.push(old);

    // Nobody has opened this one since the last leave, so the server reads it from the row.
    await db.query(
      `update matches set result = jsonb_set(result, '{endedAt}', to_jsonb((extract(epoch from now()) * 1000)::bigint - 90000000)) where match_id = $1`,
      [old]);

    for (const viewport of viewports) {
      const context = await browser.newContext({ viewport });
      const page = await context.newPage();
      await page.goto(`/game/${recent}`);
      await expect(page.locator('[data-game-board]')).toBeVisible({ timeout: 20_000 });
      const dialog = page.getByLabel('遊戲結束');
      await expect(dialog).toBeVisible();
      // The seats are empty now, so these names come from what was saved with the match.
      await expect(dialog).toContainText('平手：阿村、小青');
      await expect(dialog.getByTestId('result-row-0')).toContainText('阿村');
      await expect(dialog.getByTestId('result-row-1')).toContainText('小青');
      // The phone layout has no ranking panel.
      if (viewport.width === 1280) {
        await expect(page.getByTestId('influence-ranking').locator('.influence-ranking-name')).toHaveText(['阿村', '小青']);
      }
      await expect(page.getByTestId('archived-result')).toHaveCount(0);
      await expect(page.getByTestId('match-expired-note')).toHaveCount(0);
      await dismissRoundStartOverlay(page);
      await page.screenshot({ path: `test-results/finished-result-board-${viewport.width}.png`, animations: 'disabled' });

      await page.goto(`/game/${old}`);
      await expectCard(page, '平手：阿村、小青');
      await page.screenshot({ path: `test-results/finished-result-real-card-${viewport.width}.png`, animations: 'disabled' });
      await context.close();
    }
  } finally {
    await db.query('delete from matches where match_id = any($1)', [matches]);
    await db.query('delete from users where id = $1', [memberId]);
    await db.end();
  }
});
