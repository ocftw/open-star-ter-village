/** Duration each accepted score gain stays visible, in ms. */
export const SCORE_GAIN_DURATION_MS = 1200;

export type ScoreGain = { id: number; amount: number };

export type ScoreGainState = {
  active: ScoreGain | null;
  queue: number[];
  seq: number;
};

export type ScoreGainAction =
  | { type: 'reset' }
  | { type: 'gain'; amount: number }
  | { type: 'expire'; id: number };

export const initialScoreGainState: ScoreGainState = { active: null, queue: [], seq: 0 };

/** Positive net gain between two accepted totals; zero, decreases and unknown totals are silent. */
export function getScoreGain(previous: number | undefined, next: number | undefined): number {
  if (previous === undefined || next === undefined) return 0;
  const delta = next - previous;
  return Number.isFinite(delta) && delta > 0 ? delta : 0;
}

/** Live gains of one accepted server update, by player ID. */
export type ScoreUpdate = Record<string, number>;

/** Accepted score updates since the last authoritative sync. */
export type ScoreFeed = {
  /** Changes with every sync, which is a silent baseline. */
  epoch: number;
  updates: ScoreUpdate[];
};

type ScoreTotals = Record<string, number>;
export type ScoreSession = { matchID: string; totals: ScoreTotals; feed: ScoreFeed };

export const EMPTY_SCORE_FEED: ScoreFeed = { epoch: 0, updates: [] };

/** Folds one accepted public snapshot into the feed, so no update is lost between two renders. */
export function observeScores(
  session: ScoreSession | null,
  { matchID, totals, sync }: { matchID: string; totals: ScoreTotals; sync: boolean },
): ScoreSession {
  if (!session || sync || session.matchID !== matchID) {
    return { matchID, totals, feed: { epoch: (session?.feed.epoch ?? 0) + 1, updates: [] } };
  }
  const gains = Object.keys(totals).flatMap((id) => {
    const amount = getScoreGain(session.totals[id], totals[id]);
    return amount > 0 ? [[id, amount] as const] : [];
  });
  if (gains.length === 0) return { ...session, totals };
  const { epoch, updates } = session.feed;
  return { matchID, totals, feed: { epoch, updates: [...updates, Object.fromEntries(gains)] } };
}

export function formatScoreGain(amount: number): string {
  return `影響力+${amount}`;
}

export function scoreGainReducer(state: ScoreGainState, action: ScoreGainAction): ScoreGainState {
  switch (action.type) {
    case 'reset':
      // Keep the sequence so ids never repeat across resets.
      return { active: null, queue: [], seq: state.seq };
    case 'gain': {
      if (state.active) return { ...state, queue: [...state.queue, action.amount] };
      const seq = state.seq + 1;
      return { active: { id: seq, amount: action.amount }, queue: state.queue, seq };
    }
    case 'expire': {
      if (!state.active || state.active.id !== action.id) return state;
      const [next, ...rest] = state.queue;
      if (next === undefined) return { ...state, active: null };
      const seq = state.seq + 1;
      return { active: { id: seq, amount: next }, queue: rest, seq };
    }
  }
}
