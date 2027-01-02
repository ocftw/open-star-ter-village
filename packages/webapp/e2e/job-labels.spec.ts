import { expect, test, type Page } from '@playwright/test';
import { confirmButton, dismissRoundStartOverlay, openActionPanel, startThreeProjects } from './devTools';
import { openWildMatch } from './slashWildMatch';

// 國民法官 (own), 公共政策網路參與平臺 (has 議題工作者, five characters) and Panoramax.
const JOBS = [
  ['法務合規', '公務員', '工程師'],
  ['議題工作者', '公務員', '法務合規'],
  ['工程師', '視覺設計', '文字編輯'],
];

const card = (page: Page, index: number) => page.getByTestId(`project-slot-${index}`);

/** Every name shows, the bars start at one line and are wide enough to read, and nothing leaves the card. */
async function expectRowsFit(page: Page, index: number, minBar: number) {
  await expect(card(page, index).getByTestId('job-name')).toHaveText(JOBS[index]);
  const box = (await card(page, index).boundingBox())!;
  const rows = await card(page, index).locator('.project-card__progress-row').evaluateAll((elements) => elements.map((row) => {
    const rect = (selector: string) => row.querySelector(selector)!.getBoundingClientRect();
    const [name, bar, count] = ['[data-testid="job-name"]', '[data-testid="job-progress"]', '.contribution-row-count'].map(rect);
    return { nameRight: name.right, nameWidth: name.width, barLeft: bar.left, barWidth: bar.width, countRight: count.right };
  }));
  expect(rows).toHaveLength(3);
  for (const row of rows) {
    expect(row.nameWidth).toBeGreaterThanOrEqual(22);
    expect(row.nameRight).toBeLessThanOrEqual(row.barLeft);
    expect(row.barLeft).toBeCloseTo(rows[0].barLeft, 0);
    expect(row.barWidth).toBeGreaterThanOrEqual(minBar);
    expect(row.countRight).toBeLessThanOrEqual(box.x + box.width);
  }
}

for (const [width, height] of [[1280, 800], [390, 844]] as const) {
  test(`project cards name each job beside its avatar at ${width}px (#553)`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await startThreeProjects(page);
    await page.setViewportSize({ width, height });
    await dismissRoundStartOverlay(page);
    for (const index of [0, 1, 2]) await expectRowsFit(page, index, 34);
    await page.screenshot({ path: testInfo.outputPath(`job-labels-${width}.png`) });

    // A screen reader hears each full name once, also the one that ends in "…".
    for (const index of [0, 1, 2]) {
      const spoken = await card(page, index).locator('.project-card__jobs').ariaSnapshot();
      for (const job of JOBS[index]) expect(spoken.split(job)).toHaveLength(2);
    }
    const long = card(page, 1).getByTestId('job-name').first();
    await expect(long).toHaveAttribute('title', '議題工作者');
    expect(await long.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true);
    // The card-wide button must not cover it, or the tooltip with the full name never shows.
    await long.scrollIntoViewIfNeeded();
    expect(await long.evaluate((element) => {
      const { x, y, width, height } = element.getBoundingClientRect();
      return document.elementFromPoint(x + width / 2, y + height / 2) === element;
    })).toBe(true);

    // Steppers take room from the names first.
    await openActionPanel(page);
    await page.getByTestId('action-contributeOwnedProjects').click();
    await expect(card(page, 0).getByTestId('contribution-increment')).toBeVisible();
    await expectRowsFit(page, 0, 18);
    await expect(card(page, 0).getByRole('button', { name: '增加 公務員 貢獻' })).toBeVisible();
    await card(page, 0).scrollIntoViewIfNeeded();
    await page.screenshot({ path: testInfo.outputPath(`job-labels-stepping-${width}.png`) });
  });
}

test('rows that 斜槓青年 can take are named by their job, once (#553)', async ({ page, request }) => {
  await openWildMatch(page, request);
  const market = page.getByTestId('job-market').locator('[data-job-name]:not([data-wild="true"])');
  const jobs = await market.evaluateAll((cards) => cards.map((element) => element.getAttribute('data-job-name')!));
  const hand = await page.getByTestId('hand-panel').locator('[data-testid^="hand-card-"][data-requirements]').evaluateAll((cards) =>
    cards.map((element) => ({ id: element.getAttribute('data-testid')!, requirements: element.getAttribute('data-requirements')!.split(',') })));
  const project = hand.find(({ requirements }) => requirements.length > 1 && requirements.some((name) => jobs.includes(name)));
  if (!project) throw new Error('The opening hand needs a project with two jobs, one of them in the market.');

  await openActionPanel(page);
  await page.getByTestId('action-createProject').click();
  await page.getByTestId(project.id).click();
  // Picking a project moves the jobs it can use to the front, so the card is found by its name, not its place.
  const job = jobs.find((name) => project.requirements.includes(name))!;
  await market.and(page.locator(`[data-job-name="${job}"]`)).first().click();
  await confirmButton(page).click();
  const own = page.getByTestId('projects-yours').locator('[data-testid^="project-slot-"]');
  await expect(own).toHaveCount(1);

  await openActionPanel(page);
  await page.getByTestId('action-recruit').click();
  await page.locator('[data-testid^="job-card-slash-0-"]').click();
  await own.click();
  const rows = own.locator('[data-testid^="profession-target-"]');
  await expect(rows).toHaveCount(project.requirements.length - 1);
  for (const row of await rows.all()) {
    const name = (await row.getAttribute('data-testid'))!.replace('profession-target-', '');
    expect((await row.ariaSnapshot()).split(name)).toHaveLength(2);
    await expect(row).toHaveAccessibleName(new RegExp(`^${name}`));
  }
});
