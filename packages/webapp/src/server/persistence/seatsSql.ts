import { QueryTypes, type Sequelize, type Transaction } from 'sequelize';
import type { Tx } from './matchesSql';

export interface SeatLink {
  player_id: string;
  user_id: string;
  join_request_hash: string | null;
}

export type SeatConflict = 'seat-taken' | 'member-seated';

export class SeatConflictError extends Error {
  constructor(readonly reason: SeatConflict) {
    super(reason === 'member-seated'
      ? '此帳號已在本局入座 · This member already has a seat in this match.'
      : '此座位已綁定其他會員 · This seat belongs to another member.');
  }
}

/** Seat-link storage; {@link SequelizeSeatsSql} in production, an in-memory fake in unit tests. */
export interface SeatsSql {
  find(matchID: string, userID: string): Promise<SeatLink[]>;
  link(tx: Tx, matchID: string, playerID: string, userID: string, joinRequest?: string): Promise<void>;
}

export class SequelizeSeatsSql implements SeatsSql {
  constructor(private readonly sequelize: Sequelize) {}

  find(matchID: string, userID: string): Promise<SeatLink[]> {
    return this.sequelize.query<SeatLink>(
      'select player_id, user_id, join_request_hash from match_seats where match_id = $1 and user_id = $2',
      { bind: [matchID, userID], type: QueryTypes.SELECT },
    );
  }

  async link(tx: Tx, matchID: string, playerID: string, userID: string, joinRequest?: string): Promise<void> {
    // The caller locks the match row before inserting, so both unique keys can
    // be checked in the same transaction without overwriting an existing link.
    const rows = await this.sequelize.query<SeatLink>(
      'select player_id, user_id from match_seats where match_id = $1 and (player_id = $2 or user_id = $3)',
      { bind: [matchID, playerID, userID], type: QueryTypes.SELECT, transaction: tx as Transaction },
    );
    if (rows.some((row) => row.player_id === playerID && row.user_id === userID)) return;
    if (rows.some((row) => row.user_id === userID)) throw new SeatConflictError('member-seated');
    if (rows.length) throw new SeatConflictError('seat-taken');
    await this.sequelize.query(
      'insert into match_seats (match_id, player_id, user_id, join_request_hash) values ($1, $2, $3, $4)',
      { bind: [matchID, playerID, userID, joinRequest ?? null], transaction: tx as Transaction },
    );
  }
}
