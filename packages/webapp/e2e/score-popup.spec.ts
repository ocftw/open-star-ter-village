/**
 * #520 score gain popup, through real accepted moves in the local three-seat dev game.
 * START gives +2 and refill gives +1. A frame recorder follows the popup from the first paint.
 */
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { Client, LobbyClient } from 'boardgame.io/client';
import { SocketIO } from 'boardgame.io/multiplayer';
import { OpenStarTerVillage } from '../src/game/game';
import { confirmButton, dismissRoundStartOverlay, endTurnButton, openActionPanel, selectDevPerspective, type DevPerspective } from './devTools';

type Box = { left: number; top: number; right: number; bottom: number };
type Frame = { t: number; text: string; placement: string; popup: Box; name: Box | null; rank: number; hits: string[] };

const popup = (page: Page) => page.getByTestId('score-gain-popup');
const status = (page: Page) => page.locator('.score-gain-announcer');

/** Every gain drawn on the board. The history line has a space, and the announcer is for screen readers only. */
const visibleGains = (page: Page) => page.getByText(/^影響力\+\d+$/).and(page.locator(':not(.score-gain-announcer *)'));

/** Evidence stills: card flights are skipped to their end, so only the popup is caught mid-motion. */
async function capture(page: Page, name: string) {
  const dir = process.env.SCORE_POPUP_EVIDENCE_DIR;
  if (!dir) return;
  await mkdir(dir, { recursive: true });
  await page.evaluate(() => document.getAnimations().forEach((animation) => {
    const target = (animation.effect as KeyframeEffect | null)?.target;
    const endless = animation.effect?.getComputedTiming().endTime === Infinity;
    if (!endless && !target?.closest('[data-testid="score-gain-popup"]')) animation.finish();
  }));
  await page.screenshot({ path: join(dir, `${name}.png`) });
}

/** Records every painted frame of the popup, and every announcement. */
async function record(page: Page) {
  await page.evaluate(() => {
    const w = window as unknown as { __frames: unknown[]; __said: string[] };
    w.__frames = [];
    w.__said = [];
    const box = (e: Element) => { const { left, top, right, bottom } = e.getBoundingClientRect(); return { left, top, right, bottom }; };
    // The name span fills its column; a range gives the box of the letters.
    const textBox = (e: Element) => { const r = document.createRange(); r.selectNodeContents(e); return box(r as unknown as Element); };
    const over = (a: ReturnType<typeof box>, b: ReturnType<typeof box>) =>
      a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
    const region = document.querySelector('.score-gain-announcer')!;
    new MutationObserver((records) => records.forEach((r) => r.addedNodes.forEach((n) => w.__said.push(n.textContent ?? ''))))
      .observe(region, { childList: true });
    const tick = () => {
      const all = document.querySelectorAll<HTMLElement>('[data-testid="score-gain-popup"]');
      all.forEach((el) => {
        const row = el.closest('.influence-ranking-row');
        const own = row?.querySelector('.influence-ranking-name') ?? null;
        const p = box(el);
        const column = el.closest('.board-col')?.getBoundingClientRect();
        const clipped = !!column && (p.top < column.top || p.bottom > column.bottom);
        const hits = [
          ...(clipped ? [el] : []),
          ...Array.from(document.querySelectorAll('.influence-ranking-name')).filter((n) => n !== own && over(p, textBox(n))),
          ...Array.from(document.querySelectorAll('.influence-ranking-topline b')).filter((n) => over(p, box(n))),
          ...Array.from(document.querySelectorAll('.influence-ranking h3, [data-testid="waiting-for-player-alert"]')).filter((n) => over(p, textBox(n))),
          ...Array.from(document.querySelectorAll('button, a[href]')).filter((n) => {
            // Only controls that are really on screen at that spot count, not ones scrolled under the header.
            const b = box(n);
            if (!over(p, b)) return false;
            const x = (Math.max(p.left, b.left) + Math.min(p.right, b.right)) / 2;
            const y = (Math.max(p.top, b.top) + Math.min(p.bottom, b.bottom)) / 2;
            return n.contains(document.elementFromPoint(x, y));
          }),
        ].map((n) => `${n.tagName}:${n.textContent}`);
        w.__frames.push({
          t: performance.now(), text: el.textContent, placement: el.dataset.placement, popup: p,
          name: own ? textBox(own) : null,
          rank: row ? Array.from(row.parentElement!.children).indexOf(row) : -1,
          hits, count: all.length,
        });
      });
      requestAnimationFrame(tick);
    };
    tick();
  });
}
const frames = (page: Page) => page.evaluate(() => (window as unknown as { __frames: Frame[] }).__frames);
const said = (page: Page) => page.evaluate(() => (window as unknown as { __said: string[] }).__said);
const overlaps = (a: Box, b: Box) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

async function as(page: Page, who: DevPerspective) {
  await dismissRoundStartOverlay(page);
  await selectDevPerspective(page, who);
  await dismissRoundStartOverlay(page);
}
async function open(page: Page) {
  await page.goto('/dev?seed=e2e-2');
  await as(page, 'player1');
}
/** Everything of START except the confirm. */
async function prepareStart(page: Page) {
  await openActionPanel(page);
  await page.getByTestId('action-createProject').click();
  await page.locator('[data-testid^="hand-card-"]:not([aria-disabled="true"])').first().click();
  await page.locator('[data-testid^="job-card-"]:not([aria-disabled="true"]):not([data-visual-state="disabled"])').first().click();
  await expect(confirmButton(page)).toBeEnabled();
}
async function refill(page: Page) {
  await page.getByTestId('refill-jobs').click();
  await page.locator('.job-remove').first().click();
  await confirmButton(page).click();
}
async function endTurn(page: Page) {
  await openActionPanel(page);
  await endTurnButton(page).click();
  await confirmButton(page).click();
}

for (const [width, height] of [[1280, 832], [1280, 560]] as const) {
  test.describe(`desktop ${width}x${height}`, () => {
    test.use({ viewport: { width, height } });

    test('SG-A1 SG-A3: +2 starts over the name, rises clear of it and expires', async ({ page }) => {
      await open(page);
      await record(page);
      await prepareStart(page);
      expect(await frames(page)).toEqual([]);
      await confirmButton(page).click();
      await expect(popup(page)).toHaveText('影響力+2');
      await capture(page, `start-plus2-${width}x${height}`);
      if (process.env.SCORE_POPUP_EVIDENCE_DIR) await page.waitForTimeout(400);
      await capture(page, `start-plus2-risen-${width}x${height}`);
      await expect(popup(page)).toHaveCount(0);
      const seen = await frames(page);
      const [first, last] = [seen[0], seen[seen.length - 1]];
      expect(overlaps(first.popup, first.name!)).toBe(true);
      expect(last.popup.bottom).toBeLessThanOrEqual(last.name!.top + 0.5);
      expect(last.t - first.t).toBeGreaterThan(900);
      expect(last.t - first.t).toBeLessThan(1500);
      expect(seen.flatMap((f) => f.hits)).toEqual([]);
      expect(seen.every((f) => f.placement === 'desktop' && f.popup.top >= 0 && f.popup.left >= 0)).toBe(true);
      expect(await said(page)).toEqual(['影響力+2']);
      await expect(page.getByTestId('ranking-row-Alice')).toHaveAttribute('data-score', '2');
    });

    test('SG-A1: follows the same player through a rank change', async ({ page }) => {
      await open(page);
      await refill(page);
      await expect(page.getByTestId('ranking-row-Alice')).toHaveAttribute('data-score', '1');
      await expect(popup(page)).toHaveCount(0);
      await endTurn(page);
      await as(page, 'player2');
      await record(page);
      await prepareStart(page);
      await expect(page.locator('.influence-ranking-row').nth(1)).toHaveAttribute('data-testid', 'ranking-row-Bob');
      await confirmButton(page).click();
      await expect(page.getByTestId('ranking-row-Bob').getByTestId('score-gain-popup')).toHaveText('影響力+2');
      await expect(popup(page)).toHaveCount(0);
      const seen = await frames(page);
      expect(seen[seen.length - 1].rank).toBe(0);
      expect(seen.flatMap((f) => f.hits)).toEqual([]);
    });

    test('SG-A1: a lower row, or one scrolled away, is brought into the column', async ({ page }) => {
      await open(page);
      const column = page.locator('.board-col--left');
      await record(page);
      for (const [who, name] of [['player1', 'Alice'], ['player2', 'Bob'], ['player3', 'Charlie']] as const) {
        await as(page, who);
        // Alice has scrolled down to the history; the others start from the top.
        await column.evaluate((el, end) => { el.scrollTop = end ? el.scrollHeight : 0; }, who === 'player1');
        await refill(page);
        await expect(page.getByTestId(`ranking-row-${name}`).getByTestId('score-gain-popup')).toHaveText('影響力+1');
        if (who === 'player3') await capture(page, `third-row-${width}x${height}`);
        await expect(popup(page)).toHaveCount(0);
        await endTurn(page);
      }
      expect((await frames(page)).flatMap((f) => f.hits)).toEqual([]);
    });

    test('SG-A3: reduced motion holds the gain above the name', async ({ page }) => {
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await open(page);
      await record(page);
      await prepareStart(page);
      await confirmButton(page).click();
      await expect(popup(page)).toHaveText('影響力+2');
      await capture(page, `reduced-motion-${width}x${height}`);
      await expect(popup(page)).toHaveCount(0);
      const seen = await frames(page);
      const offsets = seen.map((f) => Math.round(f.name!.top - f.popup.bottom));
      expect(offsets.every((offset) => offset === offsets[0])).toBe(true);
      expect(offsets[0]).toBeGreaterThanOrEqual(0);
      expect(seen.flatMap((f) => f.hits)).toEqual([]);
    });
  });
}

for (const width of [390, 420]) {
  test.describe(`mobile ${width}`, () => {
    test.use({ viewport: { width, height: 844 }, hasTouch: true, isMobile: true });

    test('SG-A1 SG-A3: +2 shows as a toast under the header, also after a scroll', async ({ page }) => {
      await open(page);
      await record(page);
      await prepareStart(page);
      await confirmButton(page).click();
      await expect(popup(page)).toHaveText('影響力+2');
      await page.evaluate(() => window.scrollBy(0, 160));
      await capture(page, `start-plus2-${width}`);
      await expect(popup(page)).toHaveCount(0);
      const seen = await frames(page);
      expect(seen.every((f) => f.placement === 'mobile' && f.popup.left >= 0 && f.popup.right <= width)).toBe(true);
      expect(seen.every((f) => f.popup.top >= 0 && f.popup.top < 844 / 3)).toBe(true);
      expect(Math.abs((seen[0].popup.left + seen[0].popup.right) / 2 - width / 2)).toBeLessThan(2);
      expect(seen.flatMap((f) => f.hits)).toEqual([]);
      expect(await said(page)).toEqual(['影響力+2']);
    });

    test('SG-A1 SG-A3: a refill shows its +1 once, on a solid toast', async ({ page }) => {
      await open(page);
      await record(page);
      await refill(page);
      await expect(popup(page)).toHaveText('影響力+1');
      await expect(visibleGains(page)).toHaveCount(1);
      await expect(page.getByRole('status').filter({ hasText: '影響力+1' })).toHaveCount(1);
      await expect(popup(page)).toHaveCSS('background-color', 'rgb(255, 255, 255)');
      await expect(page.getByTestId('job-market')).toHaveAttribute('data-refill-phase', 'dealing');
      await capture(page, `refill-plus1-${width}`);
      await expect(popup(page)).toHaveCount(0);
      expect((await frames(page)).flatMap((f) => f.hits)).toEqual([]);
      expect(await said(page)).toEqual(['影響力+1']);
    });
  });
}

test.describe('silence and layout changes', () => {
  test.use({ viewport: { width: 1280, height: 832 } });

  test('SG-A2: refill shows +1; cancel and a viewer change stay silent', async ({ page }) => {
    await open(page);
    await record(page);
    await prepareStart(page);
    await page.getByTestId('ca-cancel').click();
    await expect(confirmButton(page)).toHaveCount(0);
    expect(await frames(page)).toEqual([]);
    await refill(page);
    await expect(popup(page)).toHaveText('影響力+1');
    await expect(visibleGains(page)).toHaveCount(1);
    await expect(page.getByRole('status').filter({ hasText: '影響力+1' })).toHaveCount(1);
    await expect(page.getByTestId('job-market')).toHaveAttribute('data-refill-phase', 'dealing');
    await capture(page, 'refill-plus1-1280x832');
    await expect(popup(page)).toHaveCount(0);
    expect(await said(page)).toEqual(['影響力+1']);
    const count = (await frames(page)).length;
    await as(page, 'player2');
    await as(page, 'player1');
    await expect(page.getByTestId('ranking-row-Alice')).toHaveAttribute('data-score', '1');
    await expect(status(page)).toBeEmpty();
    expect((await frames(page)).length).toBe(count);
  });

  test('SG-A4: observers see the score but no gain', async ({ page }) => {
    await open(page);
    await prepareStart(page);
    await confirmButton(page).click();
    await expect(popup(page)).toHaveText('影響力+2');
    await as(page, 'observer');
    await expect(page.getByTestId('ranking-row-Alice')).toHaveAttribute('data-score', '2');
    await expect(popup(page)).toHaveCount(0);
    await expect(status(page)).toBeEmpty();
  });

  test('SG-A3: a resize moves the one active gain without a second announcement', async ({ page }) => {
    await open(page);
    await record(page);
    await prepareStart(page);
    await confirmButton(page).click();
    await expect(popup(page)).toHaveAttribute('data-placement', 'desktop');
    await page.setViewportSize({ width: 420, height: 844 });
    await expect(popup(page)).toHaveAttribute('data-placement', 'mobile');
    await expect(popup(page)).toHaveCount(0);
    const seen = await frames(page);
    expect(seen[seen.length - 1].t - seen[0].t).toBeLessThan(1500);
    expect(await said(page)).toEqual(['影響力+2']);
  });
});

test.describe("other players' gains in a real match", () => {
  const gameName = 'OpenStarTerVillage';
  const server = `http://localhost:${process.env.PLAYWRIGHT_GAME_SERVER_PORT ?? '3001'}`;
  const lobby = new LobbyClient({ server });
  const LONG = '名字非常非常長的玩家一號二號三號四號五號';

  /** Seat 0 is played from here; seat 1 is Bob's page. */
  async function startMatch(scorer: string) {
    const { matchID } = await lobby.createMatch(gameName, {
      numPlayers: 2, setupData: { forcedFirstEvent: 'increase_one_owned_project_contribution_value' },
    });
    const seats = await Promise.all([scorer, 'Bob'].map(async (playerName, index) => {
      const playerID = String(index);
      const joined = await lobby.joinMatch(gameName, matchID, { playerID, playerName });
      return { matchID, playerID, playerName, credential: joined.playerCredentials };
    }));
    await lobby.updatePlayer(gameName, matchID, { playerID: '0', credentials: seats[0].credential, data: { started: true } });
    const rival = Client({
      game: OpenStarTerVillage, matchID, playerID: '0', credentials: seats[0].credential, multiplayer: SocketIO({ server }),
    });
    return { matchID, seats, rival };
  }

  for (const { layout, scorer, use } of [
    { layout: 'desktop', scorer: LONG, use: { viewport: { width: 1280, height: 832 } } },
    { layout: 'mobile', scorer: '小明', use: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } },
    { layout: 'mobile', scorer: LONG, use: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } },
  ] as const) {
    test(`${layout}: a seated player sees whose gain it is, an observer sees none (${scorer.length} characters)`, async ({ browser }) => {
      const { matchID, seats, rival } = await startMatch(scorer);
      const seated = await browser.newContext(use);
      const watching = await browser.newContext(use);
      try {
        rival.start();
        await expect.poll(() => rival.getState()?.isConnected).toBe(true);
        await seated.addInitScript((seat) => {
          localStorage.setItem(`open-star-ter-village.match-credentials.${seat.matchID}`, JSON.stringify(seat));
        }, seats[1]);
        const bob = await seated.newPage();
        const observer = await watching.newPage();
        for (const page of [bob, observer]) {
          await page.goto(`/game/${matchID}`);
          await dismissRoundStartOverlay(page);
          await record(page);
        }
        expect(await frames(bob)).toEqual([]);

        rival.moves.removeAndRefillJobs([rival.getState()!.G.table.jobSlots[0].id]);

        if (layout === 'desktop') {
          // On the scorer's own row, so the name is not repeated.
          await expect(bob.getByTestId(`ranking-row-${scorer}`).getByTestId('score-gain-popup')).toHaveText('影響力+1');
        } else {
          await expect(popup(bob)).toHaveText(`${scorer} 影響力+1`);
          // However long the name is, the amount stays whole inside the toast.
          const [toast, amount] = await popup(bob).evaluate((el) => [el, el.lastElementChild!].map((e) => e.getBoundingClientRect().right));
          expect(amount).toBeLessThan(toast);
        }
        await expect(popup(bob)).toHaveCount(1);
        await capture(bob, `other-player-${layout}-${scorer === LONG ? 'long' : 'short'}-name`);
        await expect(popup(bob)).toHaveCount(0);
        const seen = await frames(bob);
        expect(seen.flatMap((f) => f.hits)).toEqual([]);
        expect(seen.every((f) => f.popup.left >= 0 && f.popup.right <= use.viewport.width)).toBe(true);
        expect(await said(bob)).toEqual([`${scorer} 影響力+1`]);
        // The update did reach the observer.
        if (layout === 'desktop') await expect(observer.getByTestId(`ranking-row-${scorer}`)).toHaveAttribute('data-score', '1');
        else await expect(observer.getByTestId('turn-ap')).toHaveAttribute('data-ap', '3');
        expect(await frames(observer)).toEqual([]);
        expect(await said(observer)).toEqual([]);

        // A reload takes the new score as the silent baseline.
        await bob.reload();
        await dismissRoundStartOverlay(bob);
        await expect(status(bob)).toBeEmpty();
        await expect(popup(bob)).toHaveCount(0);
      } finally {
        rival.stop();
        await seated.close();
        await watching.close();
      }
    });
  }

  test('a gain behind a dialog waits until it is closed', async ({ browser }) => {
    const { matchID, seats, rival } = await startMatch('小明');
    const seated = await browser.newContext({ viewport: { width: 1280, height: 832 } });
    try {
      rival.start();
      await expect.poll(() => rival.getState()?.isConnected).toBe(true);
      await seated.addInitScript((seat) => {
        localStorage.setItem(`open-star-ter-village.match-credentials.${seat.matchID}`, JSON.stringify(seat));
      }, seats[1]);
      const bob = await seated.newPage();
      await bob.goto(`/game/${matchID}`);
      await expect(bob.getByTestId('round-start-overlay')).toBeVisible();
      await record(bob);
      rival.moves.removeAndRefillJobs([rival.getState()!.G.table.jobSlots[0].id]);
      await expect(bob.getByTestId('ranking-row-小明')).toHaveAttribute('data-score', '1');
      await bob.waitForTimeout(1500);
      expect(await frames(bob)).toEqual([]);
      expect(await said(bob)).toEqual([]);

      await dismissRoundStartOverlay(bob);
      await expect(popup(bob)).toHaveText('影響力+1');
      await expect(popup(bob)).toHaveCount(0);
      expect(await said(bob)).toEqual(['小明 影響力+1']);
    } finally {
      rival.stop();
      await seated.close();
    }
  });
});
