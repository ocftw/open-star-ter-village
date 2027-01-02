import type { Ctx, Game, State } from 'boardgame.io';
import { Client } from 'boardgame.io/client';
import { OpenStarTerVillage } from '@/game/game';
import type { ProjectCard } from '@/game/card';
import { ProjectBoardMutator, ProjectBoardSelector } from '@/game/store/slice/projectBoard';
import { ProjectSlotMutator } from '@/game/store/slice/projectSlot/projectSlot';
import type { GameState } from '@/game/store/store';
import { setup } from './setup';
import { parseResult, summarizeResult, trustedResult } from './summarizeResult';

const state = (scoreBoard: Record<string, number>, gameover?: unknown) =>
  ({ G: { table: { scoreBoard } }, ctx: { gameover }, _stateID: 5 }) as unknown as State;
const seats = (names: Record<number, unknown>) => ({
  players: Object.fromEntries(Object.entries(names).map(([id, name]) => [id, { id: Number(id), name }])),
});

describe('summarizeResult (END-A1)', () => {
  it('names a single winner and ranks everyone by score', () => {
    const result = summarizeResult(state({ '0': 4, '1': 9, '2': 6 }), seats({ 0: 'A', 1: 'B', 2: 'C' }), 1000);
    expect(result).toEqual({
      version: 1,
      endedAt: 1000,
      winners: ['1'],
      players: [
        { playerID: '1', nickname: 'B', score: 9, rank: 1 },
        { playerID: '2', nickname: 'C', score: 6, rank: 2 },
        { playerID: '0', nickname: 'A', score: 4, rank: 3 },
      ],
    });
  });

  it('gives tied scores one rank and skips the next (1, 1, 3)', () => {
    const result = summarizeResult(state({ '0': 9, '1': 9, '2': 5 }), seats({ 0: 'A', 1: 'B', 2: 'C' }), 1);
    expect(result.winners).toEqual(['0', '1']);
    expect(result.players.map((p) => p.rank)).toEqual([1, 1, 3]);
  });

  it('skips after a shared place too (1, 2, 3, 3)', () => {
    const result = summarizeResult(state({ '0': 9, '1': 7, '2': 5, '3': 5 }), seats({}), 1);
    expect(result.players.map((p) => p.rank)).toEqual([1, 2, 3, 3]);
  });

  it('takes winners from the scoreboard, not from gameover', () => {
    const forged = state({ '0': 1, '1': 8 }, { winners: ['0'] });
    expect(summarizeResult(forged, seats({ 0: 'A', 1: 'B' }), 1).winners).toEqual(['1']);
  });

  it('falls back to data.displayName, then 玩家 N, and ignores names that are not strings', () => {
    const result = summarizeResult(state({ '0': 3, '1': 2, '2': 1 }), {
      players: { 0: { name: { nested: 1 }, data: { displayName: 'Saved' } }, 1: { name: '  ' }, 2: { name: 7 } },
    }, 1);
    expect(result.players.map((p) => p.nickname)).toEqual(['Saved', '玩家 1', '玩家 2']);
  });

  it('does not change the state', () => {
    const input = state({ '0': 1, '1': 2 });
    const before = JSON.stringify(input);
    summarizeResult(input, seats({}), 1);
    expect(JSON.stringify(input)).toBe(before);
  });
});

describe('the real final round (END-A1)', () => {
  const card = (id: string): ProjectCard => ({ id, name: id, difficulty: 1, description: '', requirements: { 工程師: 4 } });

  it('is taken after settling projects, leftover AP and unfinished projects', () => {
    const lastRound: Game<GameState> = {
      ...OpenStarTerVillage,
      seed: 'finished-419',
      setup: (ctx: Parameters<typeof setup>[0]) => {
        const G = setup(ctx, {});
        G.decks.events.drawPile = G.decks.events.drawPile.slice(-1); // only 是芥末日 is left
        for (const [id, contributions] of [
          ['done', [['1', 3], ['0', 1]]],
          ['open', [['1', 2], ['0', 1]]],
        ] as [string, [string, number][]][]) {
          const project = card(id);
          ProjectBoardMutator.add(G.table.projectBoard, project);
          const slot = ProjectBoardSelector.getSlotByCard(G.table.projectBoard, project);
          ProjectSlotMutator.assignOwner(slot, '1', 1);
          contributions.forEach(([player, value]) => ProjectSlotMutator.pushWorker(slot, '工程師', player, value));
          slot.lastContributor = '0';
        }
        return G;
      },
    };
    const client = Client({ game: lastRound, numPlayers: 2 });
    client.start();
    const before = client.getState()!;
    expect(before.G.table.eventSlot?.type).toBe('last_round');
    const ap = (id: string) => client.getState()!.G.players[id].token.actions;
    const leftover = { '0': ap('0'), '1': ap('1') };
    client.updatePlayerID('0');
    client.moves.endActionTurn();
    client.updatePlayerID('1');
    client.moves.endActionTurn();
    const final = client.getState()!;
    client.stop();
    expect((final.ctx as Ctx).gameover).toBeDefined();

    // done: 1 contribution + 2 last contributor for '0', 3 contributions + 2 owner for '1';
    // leftover AP is 1 point each; open: floor(1 / 2) for '0' and floor(2 / 2) for '1'.
    const expected = { '0': 1 + 2 + leftover['0'] + 0, '1': 3 + 2 + leftover['1'] + 1 };
    const result = summarizeResult(final as unknown as State, seats({ 0: 'A', 1: 'B' }), 1);
    expect(leftover['0']).toBeGreaterThan(0);
    expect(Object.fromEntries(result.players.map((p) => [p.playerID, p.score]))).toEqual(expected);
    expect(result.winners).toEqual(['1']);
    expect(result.players.map((p) => [p.nickname, p.rank])).toEqual([['B', 1], ['A', 2]]);
  });
});

describe('reading a stored result', () => {
  const good = summarizeResult(state({ '0': 4, '1': 9 }), seats({ 0: 'A', 1: 'B' }), 1000);
  const final = state({ '0': 4, '1': 9 }, { winners: ['1'] });

  it('accepts a summary that agrees with the scoreboard and rebuilds it field by field', () => {
    const stored = { ...good, extra: 'dropped', players: good.players.map((p) => ({ ...p, secret: 'x' })) };
    const trusted = trustedResult(stored, final);
    expect(trusted).toEqual(good);
    expect(JSON.stringify(trusted)).not.toContain('secret');
  });

  it('rejects other versions, bad types and a summary that disagrees with the scoreboard', () => {
    expect(parseResult({ ...good, version: 2 })).toBeUndefined();
    expect(parseResult({ ...good, endedAt: 'soon' })).toBeUndefined();
    expect(parseResult({ ...good, players: [{ ...good.players[0], rank: 0 }] })).toBeUndefined();
    expect(trustedResult({ ...good, winners: ['0'] }, final)).toBeUndefined();
    expect(trustedResult({ ...good, players: good.players.map((p) => ({ ...p, score: 0 })) }, final)).toBeUndefined();
  });

  it('treats a result equal to ctx.gameover as an old row even if it looks like version 1', () => {
    const forged = { ...good, nickname: 'fake', endedAt: Date.now() + 1e9 };
    expect(trustedResult(forged, state({ '0': 4, '1': 9 }, forged))).toBeUndefined();
  });

  it('reads a nickname that is not a non-empty string as missing', () => {
    const stored = { ...good, players: good.players.map((p) => ({ ...p, nickname: { a: 1 } })) };
    expect(parseResult(stored)?.players.map((p) => p.nickname)).toEqual(['玩家 1', '玩家 0']);
  });
});
