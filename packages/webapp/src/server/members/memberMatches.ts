import { GAME_VERSION } from '@/game/gameVersion';
import { readPersistenceConfig } from '@/server/persistence/config';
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
 * Selects only the columns the list shows. `metadata` holds every seat's
 * credential, so it is read inside SQL expressions and never returned whole.
 * A started match with a vacated seat was ended by a mid-game leave, so it is
 * left out; a waiting room with open seats is listed.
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
   and s.credential_hash is not null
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
   )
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
