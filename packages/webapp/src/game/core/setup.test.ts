import { Ctx } from 'boardgame.io';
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
