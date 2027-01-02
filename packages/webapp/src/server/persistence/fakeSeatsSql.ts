import type { Tx } from './matchesSql';
import { SeatConflictError, type SeatLink, type SeatsSql } from './seatsSql';

/** In-memory `match_seats` with the same conflict rules as {@link SequelizeSeatsSql}. */
export class FakeSeatsSql implements SeatsSql {
  readonly rows = new Map<string, SeatLink[]>();

  async find(matchID: string, userID: string): Promise<SeatLink[]> {
    return (this.rows.get(matchID) ?? []).filter((row) => row.user_id === userID);
  }

  async joinRequestOf(_tx: Tx, matchID: string, playerID: string, userID: string): Promise<string | null> {
    return (this.rows.get(matchID) ?? [])
      .find((row) => row.player_id === playerID && row.user_id === userID)?.join_request_hash ?? null;
  }

  async keepOnly(_tx: Tx, matchID: string, credentialHashes: string[]): Promise<void> {
    this.rows.set(matchID, (this.rows.get(matchID) ?? [])
      .filter((row) => row.credential_hash === null || credentialHashes.includes(row.credential_hash)));
  }

  async link(
    _tx: Tx, matchID: string, playerID: string, userID: string,
    { joinRequest, credentialHash, keepJoinRequest, carriedJoinRequest }: {
      joinRequest?: string; credentialHash?: string; keepJoinRequest?: boolean; carriedJoinRequest?: string | null;
    } = {},
  ): Promise<void> {
    let rows = this.rows.get(matchID) ?? [];
    const changed = rows.find((row) => row.player_id === playerID && row.user_id === userID);
    if (changed && credentialHash && changed.credential_hash !== credentialHash) {
      // Like the sync_match_seats trigger: the matches write that changed the
      // credential already deleted the link, so link() below inserts anew.
      rows = rows.filter((row) => row !== changed);
      this.rows.set(matchID, rows);
    }
    const own = rows.find((row) => row.player_id === playerID && row.user_id === userID);
    if (own) return;
    if (rows.some((row) => row.user_id === userID)) throw new SeatConflictError('member-seated');
    if (rows.some((row) => row.player_id === playerID)) throw new SeatConflictError('seat-taken');
    this.rows.set(matchID, [...rows, {
      player_id: playerID, user_id: userID, join_request_hash: joinRequest ?? (keepJoinRequest ? carriedJoinRequest : null) ?? null, credential_hash: credentialHash ?? null,
    }]);
  }
}
