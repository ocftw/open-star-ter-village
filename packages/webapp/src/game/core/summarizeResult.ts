import type { State } from 'boardgame.io';
import { ScoreBoardSelector } from '@/game/store/slice/scoreBoard';

/** One seat's line in a finished match's result. */
export interface ResultPlayer {
  playerID: string;
  nickname: string;
  score: number;
  rank: number;
}

/** What the server keeps of a finished match (`matches.result`). */
export interface MatchResult {
  version: 1;
  endedAt: number;
  winners: string[];
  players: ResultPlayer[];
}

interface SeatLike {
  name?: unknown;
  data?: unknown;
}

const nonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';

/** The name shown for a seat with no usable nickname. Shared by the summary and the board. */
export const fallbackNickname = (playerID: string) => `玩家 ${playerID}`;

/** Lobby `name`, then `data.displayName`, then {@link fallbackNickname}. Any non-string is "no name". */
export function seatNickname(player: SeatLike | undefined, playerID: string): string {
  if (nonEmptyString(player?.name)) return player.name.trim();
  const data = player?.data;
  const saved = typeof data === 'object' && data !== null ? (data as { displayName?: unknown }).displayName : undefined;
  if (nonEmptyString(saved)) return saved.trim();
  return fallbackNickname(playerID);
}

/** The scoreboard as `[playerID, score]`, keeping only finite numbers. */
function readScores(state: State): [string, number][] {
  const board = (state.G as { table?: { scoreBoard?: Record<string, unknown> } } | undefined)?.table?.scoreBoard;
  if (typeof board !== 'object' || board === null) return [];
  return Object.entries(board).filter((entry): entry is [string, number] =>
    typeof entry[1] === 'number' && Number.isFinite(entry[1]));
}

/** 1, 2, 3, 3 or 1, 1, 3: a player's rank is one more than the number of higher scores. */
function rankOf(score: number, scores: number[]): number {
  return 1 + scores.filter((other) => other > score).length;
}

/**
 * The result of a finished match, computed from the scoreboard alone. The
 * winners are recomputed here instead of read from `ctx.gameover`, because a
 * browser can end the game with an arbitrary payload. Pure: `state` is not
 * changed.
 */
export function summarizeResult(
  state: State,
  metadata: { players?: Record<string, SeatLike | undefined> | Record<number, SeatLike | undefined> },
  endedAt: number,
): MatchResult {
  const scores = readScores(state);
  const all = scores.map(([, score]) => score);
  const board = Object.fromEntries(scores);
  const seats = (metadata.players ?? {}) as Record<string, SeatLike | undefined>;
  const players = scores
    .map(([playerID, score]) => ({
      playerID,
      nickname: seatNickname(seats[playerID], playerID),
      score,
      rank: rankOf(score, all),
    }))
    .sort((a, b) => a.rank - b.rank || Number(a.playerID) - Number(b.playerID));
  return { version: 1, endedAt, winners: ScoreBoardSelector.getWinner(board), players };
}

/**
 * Rebuild a stored result field by field; anything that is not exactly a
 * version 1 result is `undefined`. A nickname that is not a non-empty string
 * is treated as missing.
 */
export function parseResult(value: unknown): MatchResult | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const source = value as Record<string, unknown>;
  if (source.version !== 1 || typeof source.endedAt !== 'number' || !Number.isFinite(source.endedAt)) return undefined;
  if (!Array.isArray(source.winners) || !source.winners.every((id) => typeof id === 'string')) return undefined;
  if (!Array.isArray(source.players)) return undefined;
  const players: ResultPlayer[] = [];
  for (const raw of source.players as unknown[]) {
    if (typeof raw !== 'object' || raw === null) return undefined;
    const { playerID, nickname, score, rank } = raw as Record<string, unknown>;
    if (typeof playerID !== 'string' || typeof score !== 'number' || !Number.isFinite(score)) return undefined;
    if (typeof rank !== 'number' || !Number.isInteger(rank) || rank < 1) return undefined;
    players.push({ playerID, nickname: nonEmptyString(nickname) ? nickname : fallbackNickname(playerID), score, rank });
  }
  return { version: 1, endedAt: source.endedAt, winners: [...(source.winners as string[])], players };
}

/** True when the result's scores, ranks and winners are what the state's scoreboard gives. */
export function resultMatchesState(result: MatchResult, state: State): boolean {
  const expected = summarizeResult(state, {}, result.endedAt);
  if (expected.winners.length !== result.winners.length || expected.players.length !== result.players.length) return false;
  if (!expected.winners.every((id) => result.winners.includes(id))) return false;
  return expected.players.every((player) => result.players.some((p) =>
    p.playerID === player.playerID && p.score === player.score && p.rank === player.rank));
}

/** Structural equality for JSON values. */
export function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  return keysA.length === keysB.length &&
    keysA.every((key) => sameJson((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]));
}

/**
 * The stored result, if it can be trusted: a well-formed version 1 summary that
 * agrees with the same row's scoreboard, and is not just the raw `gameover`
 * that older servers stored (which a browser could have written).
 */
export function trustedResult(result: unknown, state: State): MatchResult | undefined {
  if (sameJson(result, state.ctx.gameover)) return undefined;
  const parsed = parseResult(result);
  return parsed && resultMatchesState(parsed, state) ? parsed : undefined;
}
