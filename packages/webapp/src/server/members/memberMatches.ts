import { GAME_VERSION } from '@/game/gameVersion';
import { readPersistenceConfig } from '@/server/persistence/config';
import { summarizeResult, trustedResult, seatNickname, type MatchResult } from '@/game/core/summarizeResult';
import type { State } from 'boardgame.io';
import { memberDatabase } from './database';

/** One row of the lobby's 「你進行中的對局」. Nothing here can reach a seat credential. */
export interface OngoingSeat {
  matchID: string;
  /** ISO time the room was created; the database has no record of when play began. */
  createdAt: string;
  playerName: string;
  /** Nicknames of everyone else at the table, in seat order. */
  otherPlayers: string[];
  playerID: string;
}

export const ONGOING_SEATS_LIMIT = 10;

/**
 * "Can still be played": shared by the lobby's ongoing list and the history so
 * the two never disagree. The member's link must be for the seat's current
 * credential (compared in SQL; the credential is never selected). A started
 * match with a vacated seat was ended by a mid-game leave; a waiting room with
 * open seats is fine. Needs aliases `s` (match_seats) and `m` (matches), and
 * parameters $2 (resume hours) and $3 (game version).
 */
export const RESUMABLE_SQL = `
       s.credential_hash is not null
   and s.credential_hash = osv_seat_credential_key(m.metadata -> 'players' -> s.player_id ->> 'credentials')
   and m.is_gameover = false
   and m.abandoned_at is null
   and m.updated_at > now() - ($2 * interval '1 hour')
   and m.game_version = $3
   and coalesce(m.metadata -> 'players' -> s.player_id ->> 'name', '') <> ''
   and not (
     coalesce(m.metadata -> 'players' -> '0' -> 'data' ->> 'started', '') = 'true'
     and exists (
       select 1 from jsonb_each(m.metadata -> 'players') p
        where coalesce(trim(p.value ->> 'name'), '') = ''
     )
   )`;

/**
 * Selects only the columns the list shows. `metadata` holds every seat's
 * credential, so it is read inside SQL expressions and never returned whole.
 */
export const ONGOING_SEATS_SQL = `
select m.match_id, m.created_at, s.player_id,
       m.metadata -> 'players' -> s.player_id ->> 'name' as player_name,
       (select coalesce(jsonb_agg(p.value ->> 'name' order by p.key::int), '[]'::jsonb)
          from jsonb_each(m.metadata -> 'players') p
         where p.key <> s.player_id and coalesce(trim(p.value ->> 'name'), '') <> '') as other_players
  from match_seats s
  join matches m on m.match_id = s.match_id
 where s.user_id = $1
   and ${RESUMABLE_SQL}
 order by m.created_at desc
 limit ${ONGOING_SEATS_LIMIT}`;

interface Row {
  match_id: string;
  created_at: Date | string;
  player_id: string;
  player_name: string;
  other_players: string[];
}

/** The member's own seats in unfinished, resumable matches, newest first. Throws when the database cannot be read. */
export async function listOngoingSeats(memberId: string): Promise<OngoingSeat[]> {
  const { resumeWindowHours } = readPersistenceConfig(process.env);
  const pool = await memberDatabase();
  const { rows } = await pool.query<Row>(ONGOING_SEATS_SQL, [memberId, resumeWindowHours, GAME_VERSION]);
  return rows.map((row) => ({
    matchID: row.match_id,
    createdAt: new Date(row.created_at).toISOString(),
    playerName: row.player_name,
    otherPlayers: row.other_players,
    playerID: row.player_id,
  }));
}

export const MATCH_HISTORY_PAGE_SIZE = 20;

export type MatchHistoryStatus = 'ongoing' | 'finished' | 'unfinished';

export interface MatchHistoryPlayer {
  nickname: string;
  /** Only for a finished match with a result. */
  score?: number;
  rank?: number;
  isMe: boolean;
}

/** One saved match in the member's record. No credentials, metadata, state or member IDs. */
export interface MatchHistoryEntry {
  matchID: string;
  createdAt: string;
  status: MatchHistoryStatus;
  /** A result page that opens: finished, same game version, scores known. */
  hasResult: boolean;
  players: MatchHistoryPlayer[];
  myRank?: number;
  myScore?: number;
}

export interface MatchHistoryPage {
  entries: MatchHistoryEntry[];
  page: number;
  hasNext: boolean;
}

/**
 * The member's own saved matches, newest first. The member ID is only ever a
 * bind parameter. Of `state` only the scoreboard and `ctx.gameover` are read
 * (to check the stored result the way the result route does), and of `metadata`
 * only each seat's nickname.
 */
export const MATCH_HISTORY_SQL = `
select m.match_id, m.created_at, m.updated_at, m.is_gameover, m.game_version, s.player_id,
       (${RESUMABLE_SQL}) as resumable,
       case when m.is_gameover then m.result end as result,
       case when m.is_gameover then m.state #> '{G,table,scoreBoard}' end as score_board,
       case when m.is_gameover then m.state #> '{ctx,gameover}' end as gameover,
       (select coalesce(jsonb_object_agg(p.key, jsonb_build_object('name', p.value ->> 'name', 'displayName', p.value -> 'data' ->> 'displayName')), '{}'::jsonb)
          from jsonb_each(m.metadata -> 'players') p) as seats
  from match_seats s
  join matches m on m.match_id = s.match_id
 where s.user_id = $1
 order by m.created_at desc, m.match_id desc
 limit $4 offset $5`;

interface HistoryRow {
  match_id: string;
  created_at: Date | string;
  updated_at: Date | string;
  is_gameover: boolean;
  game_version: string;
  player_id: string;
  resumable: boolean;
  result: unknown;
  score_board: unknown;
  gameover: unknown;
  seats: Record<string, { name?: unknown; displayName?: unknown }>;
}

/**
 * The result of a finished row, decided like the result route: a stored summary
 * that passes {@link trustedResult}, else one computed from the scoreboard; none
 * for another game version or an unreadable scoreboard.
 */
function resultOf(row: HistoryRow): MatchResult | undefined {
  if (row.game_version !== GAME_VERSION) return undefined;
  const state = { G: { table: { scoreBoard: row.score_board } }, ctx: { gameover: row.gameover } } as unknown as State;
  const seats = Object.fromEntries(Object.entries(row.seats ?? {}).map(([id, seat]) =>
    [id, { name: seat.name, data: { displayName: seat.displayName } }]));
  const summary = trustedResult(row.result, state) ?? summarizeResult(state, { players: seats }, new Date(row.updated_at).getTime());
  return summary.players.length ? summary : undefined;
}

function toEntry(row: HistoryRow): MatchHistoryEntry {
  const base = { matchID: row.match_id, createdAt: new Date(row.created_at).toISOString() };
  if (row.is_gameover) {
    const result = resultOf(row);
    if (result) {
      const mine = result.players.find((p) => p.playerID === row.player_id);
      return {
        ...base, status: 'finished', hasResult: true, myRank: mine?.rank, myScore: mine?.score,
        players: result.players.map((p) => ({ nickname: p.nickname, score: p.score, rank: p.rank, isMe: p.playerID === row.player_id })),
      };
    }
  }
  const players = Object.entries(row.seats ?? {})
    .sort(([a], [b]) => Number(a) - Number(b))
    .filter(([, seat]) => typeof seat.name === 'string' && seat.name.trim() !== '')
    .map(([id, seat]) => ({ nickname: seatNickname({ name: seat.name }, id), isMe: id === row.player_id }));
  return {
    ...base, status: row.is_gameover ? 'finished' : row.resumable ? 'ongoing' : 'unfinished',
    hasResult: false, players,
  };
}

/** `page` starts at 1. Throws when the database cannot be read. */
export async function listMemberMatches(memberId: string, page: number): Promise<MatchHistoryPage> {
  const { resumeWindowHours } = readPersistenceConfig(process.env);
  const pool = await memberDatabase();
  const { rows } = await pool.query<HistoryRow>(MATCH_HISTORY_SQL, [
    memberId, resumeWindowHours, GAME_VERSION, MATCH_HISTORY_PAGE_SIZE + 1, (page - 1) * MATCH_HISTORY_PAGE_SIZE,
  ]);
  return {
    entries: rows.slice(0, MATCH_HISTORY_PAGE_SIZE).map(toEntry),
    page,
    hasNext: rows.length > MATCH_HISTORY_PAGE_SIZE,
  };
}
