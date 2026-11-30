import type { ProjectCard, ProjectSlotState } from '@/game';

/** One completed public card, kept from the snapshot taken before it left the board. */
export type CompletedProject = {
  /** match + settlement transition + card id; never a reusable slot id. */
  key: string;
  matchID: string;
  transition: string;
  card: ProjectCard;
  owner: string;
};

export type CompletedProjectsSession = {
  matchID: string;
  turn: number;
  gameover: boolean;
  board: ProjectSlotState[];
  entries: CompletedProject[];
  keys: string[];
};

/** A public board snapshot as delivered by the live game client. */
export type PublicSnapshot = {
  matchID: string;
  turn: number;
  gameover: boolean;
  board: ProjectSlotState[];
  /** False while the transport is down; the next snapshot is a resync. */
  connected: boolean;
};

export const baseline = (s: PublicSnapshot): CompletedProjectsSession => ({
  matchID: s.matchID,
  turn: s.turn,
  gameover: s.gameover,
  board: s.board,
  entries: [],
  keys: [],
});

/**
 * Fold the next accepted public snapshot into the session archive. Pure.
 *
 * Only a live update that crosses a turn boundary (public ctx.turn advances,
 * or the game ends) can record completions: that is where settleProjects runs.
 * Everything else — first mount, a new match, a reconnect, a stale or repeated
 * snapshot, a card vanishing mid-turn — only refreshes the baseline.
 */
export function observeSnapshot(
  session: CompletedProjectsSession | null,
  next: PublicSnapshot,
): CompletedProjectsSession | null {
  // While disconnected nothing is trusted; the next connected snapshot is a baseline.
  if (!next.connected) return null;
  if (!session || session.matchID !== next.matchID) return baseline(next);
  if (session.board === next.board && session.turn === next.turn && session.gameover === next.gameover) {
    return session;
  }
  if (next.turn < session.turn) return session; // stale
  const settled = next.turn > session.turn || (next.gameover && !session.gameover);
  if (!settled) return { ...session, board: next.board, gameover: next.gameover };

  const transition = `${session.turn}->${next.turn}${next.gameover ? ':end' : ''}`;
  const remaining = new Set(next.board.flatMap((slot) => (slot.card ? [slot.card.id] : [])));
  const seen = new Set(session.keys);
  const added: CompletedProject[] = [];
  for (const slot of session.board) {
    const card = slot.card;
    if (!card || remaining.has(card.id)) continue;
    const key = `${next.matchID}:${transition}:${card.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    added.push({ key, matchID: next.matchID, transition, card, owner: slot.owner });
  }
  return {
    matchID: next.matchID,
    turn: next.turn,
    gameover: next.gameover,
    board: next.board,
    entries: [...session.entries, ...added],
    keys: Array.from(seen),
  };
}
