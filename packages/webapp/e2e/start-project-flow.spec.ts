import { test, expect, type Locator } from '@playwright/test';
import { dismissRoundStartOverlay, openActionPanel } from './devTools';
import { openWildMatch } from './slashWildMatch';

const handSelector = '[data-testid^="hand-card-"]';
const marketSelector = '[data-testid^="job-card-"]';
const ids = (row: Locator) => row.evaluateAll((cards) => cards.map((card) => card.getAttribute('data-testid')));
const stableFirst = <T>(cards: T[], eligible: (card: T) => boolean) =>
  [...cards.filter(eligible), ...cards.filter((card) => !eligible(card))];

for (const width of [1280, 390]) {
  test.describe(`START at ${width}`, () => {
    test.use({ viewport: { width, height: width === 390 ? 844 : 832 } });

    test('reorders both ways, restores current rows and commits a single real pair', async ({ page }) => {
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.goto('/dev?seed=e2e-2');
      await dismissRoundStartOverlay(page);
      const hand = page.getByTestId('hand-panel');
      const market = page.getByTestId('job-market');
      const handCards = hand.locator(handSelector);
      const jobCards = market.locator(marketSelector);
      const projects = await handCards.evaluateAll((cards) => cards.map((card) => ({
        id: card.getAttribute('data-testid')!,
        requirements: card.getAttribute('data-requirements')!.split(','),
      })));
      const jobs = await jobCards.evaluateAll((cards) => cards.map((card) => ({
        id: card.getAttribute('data-testid')!,
        name: card.getAttribute('data-job-name')!,
      })));
      const baseHand = projects.map(({ id }) => id);
      const baseMarket = jobs.map(({ id }) => id);
      expect(baseHand.length).toBeGreaterThan(1);
      expect(baseMarket.length).toBeGreaterThan(1);
      const pair = projects.flatMap((project) => jobs
        .filter((job) => project.requirements.includes(job.name) &&
          projects.some((card) => !card.requirements.includes(job.name)) &&
          jobs.some((card) => !project.requirements.includes(card.name)))
        .map((job) => ({ project, job })))[0];
      expect(pair).toBeDefined();
      const { project, job } = pair;
      const filteredHand = stableFirst(projects, (card) => card.requirements.includes(job.name)).map(({ id }) => id);
      const filteredMarket = stableFirst(jobs, (card) => project.requirements.includes(card.name)).map(({ id }) => id);
      const checkRows = async (expectedHand: string[], expectedMarket: string[]) => {
        expect(await ids(handCards)).toEqual(expectedHand);
        expect(await ids(jobCards)).toEqual(expectedMarket);
        await expect(page.locator(handSelector)).toHaveCount(expectedHand.length);
        await expect(page.locator(marketSelector)).toHaveCount(expectedMarket.length);
      };
      const start = page.getByTestId('action-createProject');
      const host = page.getByTestId('start-project-flow');
      const confirm = page.getByTestId('ca-confirm');
      await openActionPanel(page);
      await start.click();
      await expect(page.getByTestId('start-project-heading')).toBeFocused();
      await expect(host).toContainText('COST 2');
      await expect(host.locator('dialog[open]')).toHaveCount(0);
      await expect(confirm).toBeDisabled();
      await expect(page.getByTestId('projects-section')).toHaveAttribute('inert', '');
      await checkRows(baseHand, baseMarket);
      const assertDesktopFit = async () => {
        if (width !== 1280) return;
        const hostBox = (await host.boundingBox())!;
        const bottom = (await page.getByTestId('board-bottom-row').boundingBox())!;
        expect(hostBox.y + hostBox.height).toBeLessThanOrEqual(bottom.y + 1);
        expect(bottom.y + bottom.height).toBeLessThanOrEqual(832);
        for (const rail of [hand, market]) {
          const box = (await rail.boundingBox())!;
          expect(box.y).toBeGreaterThanOrEqual(0);
          expect(box.y + box.height).toBeLessThanOrEqual(832);
        }
      };
      if (width === 390) {
        await expect(host.getByTestId('hand-panel')).toHaveCount(1);
        await expect(host.getByTestId('job-market')).toHaveCount(1);
        await expect(page.getByTestId('hand-panel')).toHaveCount(1);
        await expect(page.getByTestId('job-market')).toHaveCount(1);
        expect(await host.evaluate((section) => Array.from(section.querySelectorAll(
          '[data-testid="start-project-slots"], [data-testid="hand-panel"], [data-testid="job-market"], [data-testid="start-project-actions"]',
        ), (el) => el.getAttribute('data-testid')))).toEqual(['start-project-slots', 'hand-panel', 'job-market', 'start-project-actions']);
      } else {
        await assertDesktopFit();
      }
      for (const rail of [hand, market]) {
        for (let tab = 0; tab < 24 && !(await rail.evaluate((el) => el.contains(document.activeElement))); tab++) {
          await page.keyboard.press('Tab');
        }
        expect(await rail.evaluate((el) => el.contains(document.activeElement))).toBe(true);
      }

      await page.getByTestId(project.id).click();
      await checkRows(baseHand, filteredMarket);
      const disabledJob = market.locator('[data-visual-state="disabled"]').first();
      await expect(disabledJob).toBeDisabled();
      await disabledJob.dispatchEvent('click');
      await expect(host.getByTestId('start-clear-job')).toHaveCount(0);
      expect(await market.evaluate((el) => el.getAnimations({ subtree: true }).length)).toBe(0);

      await page.getByTestId(job.id).click();
      await expect(confirm).toBeEnabled();
      await assertDesktopFit();
      await checkRows(filteredHand, filteredMarket);
      await host.getByTestId('start-clear-project').click();
      await checkRows(filteredHand, baseMarket);
      await expect(confirm).toBeDisabled();
      await host.getByTestId('start-clear-job').click();
      await checkRows(baseHand, baseMarket);

      await page.getByTestId(job.id).click();
      await checkRows(filteredHand, baseMarket);
      const disabledProject = hand.locator('[data-visual-state="disabled"]').first();
      await expect(disabledProject).toHaveAttribute('aria-disabled', 'true');
      await disabledProject.dispatchEvent('click');
      await disabledProject.dispatchEvent('keydown', { key: 'Enter' });
      await expect(host.getByTestId('start-clear-project')).toHaveCount(0);
      expect(await hand.evaluate((el) => el.getAnimations({ subtree: true }).length)).toBe(0);

      await page.getByTestId(project.id).click();
      await checkRows(filteredHand, filteredMarket);
      await host.getByTestId('start-clear-job').click();
      await checkRows(baseHand, filteredMarket);
      await expect(confirm).toBeDisabled();
      await host.getByTestId('start-clear-project').click();
      await checkRows(baseHand, baseMarket);

      await page.getByTestId(job.id).click();
      if (width === 390) {
        // MA-A3: Escape folds the sheet and keeps START picks; cancel is explicit.
        await page.keyboard.press('Escape');
        await expect(page.getByTestId('mobile-action-sheet')).toBeHidden();
        await expect(page.getByTestId('dock-action')).toBeFocused();
        await page.getByTestId('dock-action').click();
        await expect(page.getByTestId('start-project-heading')).toBeFocused();
        await expect(host.getByTestId('start-clear-job')).toBeVisible();
        await page.getByTestId('ca-cancel').click();
        await expect(host).toHaveCount(0);
        await expect(page.getByTestId('mobile-action-sheet-heading')).toBeFocused();
      } else {
        await page.keyboard.press('Escape');
        await expect(host).toHaveCount(0);
        await expect(start).toBeFocused();
      }
      await checkRows(baseHand, baseMarket);
      if (width === 390) {
        // #522: the hand and market are page sections again (never duplicated by the dock container).
        await expect(page.getByTestId('hand-panel')).toHaveCount(1);
        await expect(page.getByTestId('job-market')).toHaveCount(1);
      }

      await start.click();
      await page.getByTestId(project.id).click();
      await page.getByTestId(job.id).click();
      await expect(confirm).toHaveCount(1);
      await confirm.click();
      await expect(host).toHaveCount(0);
      await expect(page.getByTestId('projects-yours').locator('[data-start-placed]')).toHaveCount(1);
      expect(await ids(handCards)).toEqual(baseHand.filter((id) => id !== project.id));
      const afterMarket = await ids(jobCards);
      expect(afterMarket).not.toContain(job.id);
      expect(afterMarket.filter((id) => baseMarket.includes(id!))).toEqual(baseMarket.filter((id) => id !== job.id));
      expect(afterMarket).toHaveLength(baseMarket.length);
      if (width === 390) {
        // #522: no ranking panel on mobile; the strip's AP meter shows Alice's balance.
        await expect(page.getByTestId('turn-ap')).toHaveAttribute('data-ap', '2');
      } else {
        await expect(page.getByTestId('ranking-row-Alice')).toHaveAttribute('data-actions', '2');
        await expect(page.getByTestId('ranking-row-Alice')).toHaveAttribute('data-score', '2');
      }
    });
  });
}

test('START sorts the real wild tile after matches and commits the chosen profession', async ({ page, request }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await openWildMatch(page, request);
  const market = page.getByTestId('job-market');
  const wild = market.locator(`${marketSelector}[data-wild="true"]`);
  await expect(wild).toBeVisible();
  const wildId = await wild.getAttribute('data-testid');
  const jobCards = market.locator(`${marketSelector}:not([data-wild="true"])`);
  const ordinary = await jobCards.evaluateAll((cards) => cards.map((card) => ({
    id: card.getAttribute('data-testid')!,
    name: card.getAttribute('data-job-name')!,
  })));
  const projects = await page.getByTestId('hand-panel').locator(handSelector).evaluateAll((cards) => cards.map((card) => ({
    id: card.getAttribute('data-testid')!,
    requirements: card.getAttribute('data-requirements')!.split(','),
  })));
  const project = projects.find(({ requirements }) => ordinary.some(({ name }) => requirements.includes(name)) &&
    ordinary.some(({ name }) => !requirements.includes(name)));
  expect(project).toBeDefined();
  if (!project) throw new Error('The opening hand needs a project with both matching and mismatched jobs.');
  const matches = ordinary.filter(({ name }) => project.requirements.includes(name));
  const mismatches = ordinary.filter(({ name }) => !project.requirements.includes(name));

  await openActionPanel(page);
  await page.getByTestId('action-createProject').click();
  await page.getByTestId(project.id).click();
  expect(await ids(market.locator(marketSelector))).toEqual([
    ...matches.map(({ id }) => id), wildId, ...mismatches.map(({ id }) => id),
  ]);
  await expect(wild).toBeEnabled();
  for (const { id } of mismatches) {
    await expect(market.getByTestId(id)).toBeDisabled();
    await expect(market.getByTestId(id)).toHaveAttribute('data-visual-state', 'disabled');
  }
  const picker = page.getByTestId('start-wild-picker');
  const confirm = page.getByTestId('ca-confirm');
  await expect(picker).toHaveCount(0);
  await wild.click();
  await expect(picker).toBeVisible();
  await expect(picker.getByRole('button')).toHaveText([...project.requirements, '取消']);
  await expect(confirm).toBeDisabled();
  const profession = project.requirements.at(-1)!;
  await picker.getByRole('button', { name: profession, exact: true }).click();
  await confirm.click();

  await expect(page.getByTestId('start-project-flow')).toHaveCount(0);
  await expect(wild).toHaveCount(0);
  const placed = page.getByTestId('projects-yours').locator('[data-start-placed]');
  const professionRow = placed.locator('.project-card__progress-row').filter({ has: page.getByTitle(profession, { exact: true }) });
  await expect(professionRow.getByTitle('Alice +1', { exact: true })).toBeVisible();
});
