import type { Tx } from './matchesSql';
import { SeatConflictError, type SeatLink, type SeatsSql } from './seatsSql';

/** In-memory `match_seats` with the same conflict rules as {@link SequelizeSeatsSql}. */
export class FakeSeatsSql implements SeatsSql {
  readonly rows = new Map<string, SeatLink[]>();

  async find(matchID: string, userID: string): Promise<SeatLink[]> {
    return (this.rows.get(matchID) ?? []).filter((row) => row.user_id === userID);
  }

  async link(
    _tx: Tx, matchID: string, playerID: string, userID: string,
    { joinRequest, credentialHash, keepJoinRequest }: { joinRequest?: string; credentialHash?: string; keepJoinRequest?: boolean } = {},
  ): Promise<void> {
    const rows = this.rows.get(matchID) ?? [];
    const own = rows.find((row) => row.player_id === playerID && row.user_id === userID);
    if (own) {
      if (credentialHash && own.credential_hash !== credentialHash) {
        this.rows.set(matchID, rows.map((row) => row === own
          ? { ...row, credential_hash: credentialHash, join_request_hash: keepJoinRequest ? row.join_request_hash : null } : row));
      }
      return;
    }
    if (rows.some((row) => row.user_id === userID)) throw new SeatConflictError('member-seated');
    if (rows.some((row) => row.player_id === playerID)) throw new SeatConflictError('seat-taken');
    this.rows.set(matchID, [...rows, {
      player_id: playerID, user_id: userID, join_request_hash: joinRequest ?? null, credential_hash: credentialHash ?? null,
    }]);
  }
}
