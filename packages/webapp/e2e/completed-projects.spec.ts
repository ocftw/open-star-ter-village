import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { confirmButton, dismissRoundStartOverlay, selectDevPerspective, type DevPerspective, openActionPanel } from './devTools';

// Same seeded openings as contribute-flow: Alice owns 國民法官 (slot 0, needs 法務 3 / 公務 3 / 工程 2).
const setups = [
  ['player1', '37hg6q', '6tgd3p'],
  ['player2', 'edfu208', 'jv6e37o'],
  ['player3', 'i2n71f', '1ts8gf8'],
  ['player1', 'h7v1cs', 's2ujq4'],
  ['player2', '2nqaroo', '3mak1o8'],
  ['player3', 'ilrt64', 'b4d7a5'],
] as const satisfies readonly (readonly [DevPerspective, string, string])[];

const panel = (page: Page) => page.getByTestId('context-action');
const project = (page: Page, index: number) => page.getByTestId(`project-slot-${index}`);
const button = (page: Page) => page.getByTestId('completed-projects-button');
const dialog = (page: Page) => page.getByTestId('completed-projects-dialog');
const entries = (page: Page) => dialog(page).getByTestId('completed-project');
const ap = (page: Page) => page.getByTestId('ap-dots');

async function prepareBoard(page: Page) {
  await page.goto('/dev?seed=e2e-2');
  for (const [perspective, handId, jobId] of setups) {
    await dismissRoundStartOverlay(page);
    await selectDevPerspective(page, perspective);
    await dismissRoundStartOverlay(page);
    await expect(panel(page)).toHaveAttribute('data-mode', 'idle');
    await openActionPanel(page);
    await page.getByTestId('action-createProject').click();
    await page.getByTestId(`hand-card-${handId}`).click();
    await page.getByTestId(`job-card-${jobId}`).click();
    await confirmButton(page).click();
    await openActionPanel(page);
    await page.getByTestId('end-turn').click();
    await confirmButton(page).click();
    await expect(panel(page)).toHaveCount(0);
  }
  await dismissRoundStartOverlay(page);
  await selectDevPerspective(page, 'player1');
  await dismissRoundStartOverlay(page);
  await expect(panel(page)).toHaveAttribute('data-mode', 'idle');
  await expect(ap(page)).toHaveAttribute('data-ap', '4');
  await expect(project(page, 0)).toBeVisible();
}

const NOTEPAD = 'd15rtg'; // Alice's round-3 hand card: 工程師 8
const ENGINEER = '4evosn8'; // market 工程師 card in round 3

const notepad = (page: Page) => page.getByTestId(/^project-slot-/).filter({ hasText: 'Notepad++' });

/** Round 3, Alice: start Notepad++ (2 AP), leaving two contribute actions. */
async function startNotepad(page: Page) {
  await openActionPanel(page);
  await page.getByTestId('action-createProject').click();
  await page.getByTestId(`hand-card-${NOTEPAD}`).click();
  await page.getByTestId(`job-card-${ENGINEER}`).click();
  await confirmButton(page).click();
  await expect(notepad(page)).toBeVisible();
  await expect(ap(page)).toHaveAttribute('data-ap', '2');
}

/** One accepted contributeOwnedProjects move: raise Notepad++'s 工程師 row `clicks` times. */
async function contributeNotepad(page: Page, clicks: number) {
  await openActionPanel(page);
  await page.getByTestId('action-contributeOwnedProjects').click();
  const plus = notepad(page).getByRole('button', { name: '增加 工程師 貢獻' });
  for (let i = 0; i < clicks; i++) await plus.click();
  await confirmButton(page).click();
}

/** Ends the turn; the round's last player owes a forced 2-card discard under 四大自由. */
async function endTurn(page: Page) {
  await openActionPanel(page);
  await page.getByTestId('end-turn').click();
  await confirmButton(page).click();
  const discard = page.getByTestId('discard-job-cards-panel');
  const owed = await discard.waitFor({ state: 'visible', timeout: 2000 }).then(() => true).catch(() => false);
  if (owed) {
    const remove = page.locator('[data-testid^="job-remove-"]');
    await remove.first().click();
    await remove.first().click();
    await page.getByTestId('discard-confirm').click();
    await expect(discard).toHaveCount(0);
  }
  // A round rollover opens the next round's event card over the board.
  await dismissRoundStartOverlay(page);
}

async function passTurnAs(page: Page, who: DevPerspective) {
  await selectDevPerspective(page, who);
  await dismissRoundStartOverlay(page);
  await endTurn(page);
}

/** Round 3 Alice starts Notepad++ and adds `first`, then the table passes to round 4 with Alice up again. */
async function carryIntoRoundFour(page: Page, first: number) {
  await startNotepad(page);
  await contributeNotepad(page, first);
  await expect(ap(page)).toHaveAttribute('data-ap', '1');
  await endTurn(page); // unfinished: nothing settles
  await passTurnAs(page, 'player2');
  await passTurnAs(page, 'player3');
  await selectDevPerspective(page, 'player1');
  await dismissRoundStartOverlay(page);
  await expect(notepad(page)).toBeVisible();
  await expect(ap(page)).toHaveAttribute('data-ap', '4');
}

async function openArchive(page: Page) {
  await button(page).click();
  await expect(dialog(page)).toBeVisible();
}

async function closeWithKeyboard(page: Page) {
  await page.keyboard.press('Escape');
  await expect(dialog(page)).toHaveCount(0);
  await expect(button(page)).toBeFocused();
}

const shots = process.env.ISSUE_489_SCREENSHOTS;
async function shot(page: Page, name: string, fullPage = false) {
  if (!shots) return;
  await mkdir(shots, { recursive: true });
  await page.screenshot({ path: join(shots, name), fullPage });
}

test.describe('desktop 1280', () => {
  test.beforeEach(async ({ page }) => {
    test.setTimeout(150_000);
    await page.setViewportSize({ width: 1280, height: 832 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
  });

  test('label sits under EVENT above the player stack; empty archive on fresh load', async ({ page }) => {
    await prepareBoard(page);
    const [event, label, queue, strip] = await Promise.all([
      page.getByTestId('event-button').boundingBox(),
      button(page).boundingBox(),
      page.getByTestId('turn-queue').boundingBox(),
      page.getByTestId('turn-strip').boundingBox(),
    ]);
    expect(label!.y).toBeGreaterThanOrEqual(event!.y + event!.height);
    expect(label!.y + label!.height).toBeLessThanOrEqual(queue!.y + 1);
    expect(label!.x).toBeGreaterThanOrEqual(strip!.x);
    await expect(button(page)).toHaveAccessibleName('完成專案 / Project completed');
    await expect(page.getByTestId('turn-queue-current')).toBeVisible();
    await shot(page, 'desktop-1280-label-under-event.png');

    await button(page).focus();
    await page.keyboard.press('Enter');
    await expect(dialog(page)).toBeVisible();
    await expect(dialog(page).getByRole('heading', { name: '完成專案' })).toBeVisible();
    await expect(entries(page)).toHaveCount(0);
    await expect(dialog(page).getByRole('button')).toHaveCount(1);
    await closeWithKeyboard(page);

    await page.reload();
    await dismissRoundStartOverlay(page);
    await openArchive(page);
    await expect(entries(page)).toHaveCount(0);
  });

  test('explicit end-turn settlement records the public card once; late observer starts empty, no hand', async ({ page }) => {
    await prepareBoard(page);
    await carryIntoRoundFour(page, 4);
    await openArchive(page);
    await expect(entries(page)).toHaveCount(0);
    await closeWithKeyboard(page);

    await contributeNotepad(page, 3); // fulfils it, 3 AP left
    await expect(ap(page)).toHaveAttribute('data-ap', '3');
    await expect(notepad(page)).toBeVisible();
    await openArchive(page);
    await expect(entries(page)).toHaveCount(0);
    await closeWithKeyboard(page);
    await shot(page, 'desktop-1280-before-settlement.png');

    await endTurn(page);
    await expect(notepad(page)).toHaveCount(0);
    await openArchive(page);
    await expect(entries(page)).toHaveCount(1);
    await expect(entries(page).first()).toContainText('Notepad++');
    await expect(entries(page).first()).toContainText('Alice');
    await shot(page, 'desktop-1280-archive-after-settlement.png');
    await closeWithKeyboard(page);

    await openArchive(page);
    await page.setViewportSize({ width: 899, height: 832 });
    await expect(button(page)).toHaveCount(0);
    await expect(dialog(page)).toHaveCount(0);
    await expect(page.getByTestId('completed-projects-list')).toHaveCount(0);
    await expect(page.locator('[data-completed-flight]')).toHaveCount(0);
    await page.setViewportSize({ width: 1280, height: 832 });
    await openArchive(page);
    await expect(entries(page)).toHaveCount(1);
    await expect(entries(page).first()).toContainText('Notepad++');
    await closeWithKeyboard(page);

    // A late-joining observer mounts a fresh board: no earlier completion can be rebuilt, and no hand shows.
    await selectDevPerspective(page, 'observer');
    await dismissRoundStartOverlay(page);
    await expect(page.getByTestId('hand-panel')).toHaveCount(0);
    await openArchive(page);
    await expect(entries(page)).toHaveCount(0);
    await expect(dialog(page).getByRole('heading', { name: '完成專案' })).toBeVisible();
    await shot(page, 'desktop-1280-observer-late-join-empty.png');
    await closeWithKeyboard(page);
  });

  test('final-AP contribution settles automatically: unfinished → absent, recorded exactly once', async ({ page }) => {
    await prepareBoard(page);
    await carryIntoRoundFour(page, 4);
    // Each action runs once a turn: spend 3 AP on START + recruit so the single contribute is the final AP.
    const marketJob = (name: string) => page.locator('[data-testid^="job-card-"]').filter({ hasText: name }).first();
    await openActionPanel(page);
    await page.getByTestId('action-createProject').click();
    await page.getByTestId('hand-card-q3c00b').click();
    await marketJob('工程師').click();
    await confirmButton(page).click();
    await expect(ap(page)).toHaveAttribute('data-ap', '2');
    await openActionPanel(page);
    await page.getByTestId('action-recruit').click();
    await marketJob('視覺設計').click();
    await page.getByTestId(/^project-slot-/).filter({ hasText: 'Panoramax' }).getByRole('button', { name: /選擇專案/ }).click();
    await confirmButton(page).click();
    await expect(ap(page)).toHaveAttribute('data-ap', '1');
    await expect(notepad(page)).toBeVisible();
    await openArchive(page);
    await expect(entries(page)).toHaveCount(0);
    await closeWithKeyboard(page);
    await contributeNotepad(page, 3); // final AP: fulfils and settles in the same accepted turn end
    await expect(notepad(page)).toHaveCount(0);
    await expect(page.getByTestId('turn-queue-current')).toHaveAttribute('data-player-id', '1');
    await openArchive(page);
    await expect(entries(page)).toHaveCount(1);
    await expect(entries(page).first()).toContainText('Notepad++');
    await shot(page, 'desktop-1280x832-final-ap-archive.png');
    await closeWithKeyboard(page);
  });

  test('the short strip fits the stack and the archive scrolls by keyboard at 1280×560', async ({ page }) => {
    await prepareBoard(page);
    await carryIntoRoundFour(page, 4);
    await contributeNotepad(page, 3);
    await endTurn(page);
    await expect(notepad(page)).toHaveCount(0);
    await page.setViewportSize({ width: 1280, height: 560 });
    const projects = page.getByTestId('projects-section');
    const chevron = page.getByRole('button', { name: '專案區往下捲' });
    const nextDots = page.getByTestId('turn-queue-next');
    await expect(chevron).toBeInViewport({ ratio: 1 });
    await expect(nextDots).toHaveCount(6);
    const upcoming = await nextDots.all();
    const [event, label, badge, scrollButton, ...dots] = await Promise.all([
      page.getByTestId('event-button').boundingBox(),
      button(page).boundingBox(),
      page.getByTestId('turn-queue-current').boundingBox(),
      chevron.boundingBox(),
      ...upcoming.map((dot) => dot.boundingBox()),
    ]);
    expect(event!.y + event!.height).toBeLessThanOrEqual(label!.y);
    for (const dot of dots) {
      expect(label!.y + label!.height).toBeLessThanOrEqual(dot!.y);
      expect(dot!.y + dot!.height).toBeLessThanOrEqual(badge!.y);
    }
    expect(badge!.y + badge!.height).toBeLessThanOrEqual(scrollButton!.y);
    expect(scrollButton!.y + scrollButton!.height).toBeLessThanOrEqual(560);
    await shot(page, 'desktop-1280x560-project-overflow.png');
    const pageY = await page.evaluate(() => window.scrollY);
    const projectY = await projects.evaluate((el) => el.scrollTop);
    await chevron.click();
    await expect.poll(() => projects.evaluate((el) => el.scrollTop)).toBeGreaterThan(projectY);
    expect(await page.evaluate(() => window.scrollY)).toBe(pageY);

    await openArchive(page);
    const box = await dialog(page).boundingBox();
    expect(box!.y).toBeGreaterThanOrEqual(0);
    expect(box!.y + box!.height).toBeLessThanOrEqual(560);
    await expect(entries(page)).toHaveCount(1);
    await shot(page, 'desktop-1280x560-archive-bounded.png');
    const list = dialog(page).getByRole('list', { name: '完成專案' });
    // Geometry fixture: repeat the rendered public card to overflow the list.
    await list.evaluate((el) => {
      const item = el.firstElementChild!;
      el.append(...Array.from({ length: 11 }, () => item.cloneNode(true)));
    });
    const last = entries(page).last();
    await expect(last).not.toBeInViewport();
    await expect(dialog(page).getByRole('button', { name: '關閉' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(list).toBeFocused();
    await expect(list).toHaveCSS('outline-style', 'solid');
    await page.keyboard.press('End');
    await expect.poll(() => list.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
    await expect(last).toBeInViewport({ ratio: 1 });
    await closeWithKeyboard(page);
  });
});

for (const width of [390, 420]) {
  test(`mobile ${width}: no completed-projects entry, list or flight`, async ({ page }) => {
    test.setTimeout(150_000);
    await page.setViewportSize({ width, height: 844 });
    await page.goto('/dev?seed=e2e-2');
    await dismissRoundStartOverlay(page);
    await expect(page.getByTestId('turn-strip')).toBeVisible();
    await expect(button(page)).toHaveCount(0);
    await expect(page.getByTestId('completed-projects-dialog')).toHaveCount(0);
    await expect(page.getByText('完成專案')).toHaveCount(0);
    await expect(page.locator('[data-completed-flight]')).toHaveCount(0);
    if (width === 390) await shot(page, 'mobile-390-entry-absent.png', true);
  });
}
