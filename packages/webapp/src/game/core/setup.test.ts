import { Ctx } from 'boardgame.io';
import rawJobCards from '../data/card/jobs.json';
import rawProjectCards from '../data/card/projects.json';
import { RuleSelector } from '../store/slice/rule';
import { setup } from './setup';

const ENTRY_PROJECT_STARS = [1, 2];

const setupGame = (numPlayers: number) =>
  setup({
    ctx: { numPlayers, playOrder: Array.from({ length: numPlayers }, (_, seat) => String(seat)) } as Ctx,
    random: { Number: Math.random, Shuffle: <T,>(cards: T[]) => cards },
  } as never);

const namesOf = (cards: { name: string }[]) => cards.map((card) => card.name).sort();

describe('project card data', () => {
  const POINTS_BY_STARS: Record<number, number> = { 1: 8, 2: 16, 3: 22, 4: 24 };
  const jobNames = rawJobCards.map((job) => job.name);

  it.each(rawProjectCards.map((card) => [card.name, card] as const))(
    '%s only needs jobs in the job deck and has the points of its star level',
    (_name, card) => {
      const requirements = Object.entries(card.requirements);

      expect(jobNames).toEqual(expect.arrayContaining(requirements.map(([job]) => job)));
      expect(requirements.reduce((sum, [, points]) => sum + points, 0)).toBe(POINTS_BY_STARS[card.difficulty]);
    },
  );
});

describe('job card data', () => {
  // 2026 revision: tuned to the job points of the 2026 project cards.
  const CARDS_BY_JOB = {
    工程師: 14,
    議題工作者: 8,
    文字編輯: 6,
    公務員: 7,
    視覺設計: 7,
    法務合規: 4,
    社群行銷: 4,
  };

  it('deals the 50-card job deck of the 2026 revision', () => {
    const G = setupGame(2);
    const dealtJobs = [...G.decks.jobs.drawPile, ...G.table.jobSlots].map((card) => card.name);
    const dealtByJob = Object.fromEntries(
      Object.keys(CARDS_BY_JOB).map((job) => [job, dealtJobs.filter((name) => name === job).length]),
    );

    expect(dealtByJob).toEqual(CARDS_BY_JOB);
    expect(dealtJobs).toHaveLength(50);
  });
});

describe('Simplified Mode project deck', () => {
  it('holds every 1-2 star project and no 3-4 star project', () => {
    const G = setupGame(2);
    const handCards = Object.values(G.players).flatMap((player) => player.hand.projects);
    const entryProjects = rawProjectCards.filter((card) => ENTRY_PROJECT_STARS.includes(card.difficulty));

    expect(namesOf([...G.decks.projects.drawPile, ...handCards])).toEqual(namesOf(entryProjects));
  });

  it.each([2, 3, 4])('has enough projects for every draw in a %i-player game', (numPlayers) => {
    const G = setupGame(numPlayers);
    // 發起專案 costs 2 AP, so 加班 cannot repeat it: one project, and one redraw, per turn.
    const maxRedraws = numPlayers * RuleSelector.getTotalRounds(G.rules);

    expect(G.decks.projects.drawPile.length).toBeGreaterThanOrEqual(maxRedraws);
  });
});
