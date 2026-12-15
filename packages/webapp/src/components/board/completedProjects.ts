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
  revision: number;
  turn: number;
  gameover: boolean;
  board: ProjectSlotState[];
  entries: CompletedProject[];
};

/** An accepted public board snapshot from the game client. */
export type PublicSnapshot = {
  matchID: string;
  revision: number;
  turn: number;
  gameover: boolean;
  board: ProjectSlotState[];
  sync?: boolean;
};

export function observeSnapshot(
  session: CompletedProjectsSession | null,
  { sync, ...next }: PublicSnapshot,
): CompletedProjectsSession {
  if (!session || session.matchID !== next.matchID) return { ...next, entries: [] };
  if (sync) return { ...next, entries: session.entries };
  if (next.revision <= session.revision || next.turn < session.turn) return session;

  // settleProjects runs at turn end, including a terminal settlement.
  const settled = next.turn > session.turn || (next.gameover && !session.gameover);
  if (!settled) return { ...next, entries: session.entries };

  const transition = `${session.turn}->${next.turn}${next.gameover ? ':end' : ''}`;
  const remaining = new Set(next.board.flatMap((slot) => (slot.card ? [slot.card.id] : [])));
  const seen = new Set(session.entries.map((entry) => entry.key));
  const added: CompletedProject[] = [];
  for (const slot of session.board) {
    const card = slot.card;
    if (!card || remaining.has(card.id)) continue;
    const key = `${next.matchID}:${transition}:${card.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    added.push({ key, matchID: next.matchID, transition, card, owner: slot.owner });
  }
  return { ...next, entries: added.length ? [...session.entries, ...added] : session.entries };
}
