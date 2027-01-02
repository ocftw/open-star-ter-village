import { createHash } from 'node:crypto';
import { QueryTypes, type Sequelize, type Transaction } from 'sequelize';
import type { Tx } from './matchesSql';

export interface SeatLink {
  player_id: string;
  user_id: string;
  join_request_hash: string | null;
  /** {@link seatCredentialHash} of the seat credential this link was made for. */
  credential_hash: string | null;
}

/**
 * Identifies a seat credential without storing it. Credentials are random
 * tokens, so a plain SHA-256 cannot be reversed or guessed; the prefix keeps
 * it distinct from the join request hash stored next to it.
 */
export const seatCredentialHash = (credential: string) =>
  createHash('sha256').update('osv-seat-credential:').update(credential).digest('hex');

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
  /**
   * The member's join request proof on this seat, read inside the write
   * transaction before the matches row changes: the sync_match_seats trigger
   * deletes the link when the credential changes, so it must be carried over.
   */
  joinRequestOf(tx: Tx, matchID: string, playerID: string, userID: string): Promise<string | null>;
  /**
   * Delete the match's links made for any credential but these, before the
   * matches row changes: a link older than the hash column goes by the
   * credential its seat still has there.
   */
  keepOnly(tx: Tx, matchID: string, credentialHashes: string[]): Promise<void>;
  link(
    tx: Tx, matchID: string, playerID: string, userID: string,
    claim?: { joinRequest?: string; credentialHash?: string; keepJoinRequest?: boolean; carriedJoinRequest?: string | null },
  ): Promise<void>;
}

export class SequelizeSeatsSql implements SeatsSql {
  constructor(private readonly sequelize: Sequelize) {}

  find(matchID: string, userID: string): Promise<SeatLink[]> {
    return this.sequelize.query<SeatLink>(
      'select player_id, user_id, join_request_hash, credential_hash from match_seats where match_id = $1 and user_id = $2',
      { bind: [matchID, userID], type: QueryTypes.SELECT },
    );
  }

  async joinRequestOf(tx: Tx, matchID: string, playerID: string, userID: string): Promise<string | null> {
    const rows = await this.sequelize.query<Pick<SeatLink, 'join_request_hash'>>(
      'select join_request_hash from match_seats where match_id = $1 and player_id = $2 and user_id = $3',
      { bind: [matchID, playerID, userID], type: QueryTypes.SELECT, transaction: tx as Transaction },
    );
    return rows[0]?.join_request_hash ?? null;
  }

  async keepOnly(tx: Tx, matchID: string, credentialHashes: string[]): Promise<void> {
    await this.sequelize.query(
      `delete from match_seats s using matches m
        where s.match_id = $1 and m.match_id = s.match_id
          and coalesce(s.credential_hash, osv_seat_credential_key(m.metadata->'players'->s.player_id->>'credentials'))
            <> all($2::text[])`,
      { bind: [matchID, credentialHashes], transaction: tx as Transaction },
    );
  }

  async link(
    tx: Tx, matchID: string, playerID: string, userID: string,
    { joinRequest, credentialHash, keepJoinRequest, carriedJoinRequest }: {
      joinRequest?: string; credentialHash?: string; keepJoinRequest?: boolean; carriedJoinRequest?: string | null;
    } = {},
  ): Promise<void> {
    // The caller locks the match row before inserting, so both unique keys can
    // be checked in the same transaction without overwriting an existing link.
    const rows = await this.sequelize.query<Pick<SeatLink, 'player_id' | 'user_id' | 'credential_hash'>>(
      'select player_id, user_id, credential_hash from match_seats where match_id = $1 and (player_id = $2 or user_id = $3)',
      { bind: [matchID, playerID, userID], type: QueryTypes.SELECT, transaction: tx as Transaction },
    );
    const own = rows.find((row) => row.player_id === playerID && row.user_id === userID);
    if (own) {
      // A seat moved to another device: the new credential replaces the old
      // one, and the old browser's join replay proof goes with it. A
      // replacement that only re-issues the credential to the same member
      // (join replay after a restart) keeps the proof, so a lost response can
      // be retried with the same join request.
      if (credentialHash && own.credential_hash !== credentialHash) {
        await this.sequelize.query(
          `update match_seats set credential_hash = $4${keepJoinRequest ? '' : ', join_request_hash = null'}
            where match_id = $1 and player_id = $2 and user_id = $3`,
          { bind: [matchID, playerID, userID, credentialHash], transaction: tx as Transaction },
        );
      }
      return;
    }
    if (rows.some((row) => row.user_id === userID)) throw new SeatConflictError('member-seated');
    if (rows.length) throw new SeatConflictError('seat-taken');
    await this.sequelize.query(
      `insert into match_seats (match_id, player_id, user_id, join_request_hash, credential_hash)
        values ($1, $2, $3, $4, $5)`,
      { bind: [matchID, playerID, userID, joinRequest ?? (keepJoinRequest ? carriedJoinRequest : null) ?? null, credentialHash ?? null], transaction: tx as Transaction },
    );
  }
}
