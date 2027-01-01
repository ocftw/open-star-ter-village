import React from 'react';
import {
  SCORE_GAIN_DURATION_MS,
  initialScoreGainState,
  orderGains,
  scoreGainReducer,
  type ScoreFeed,
  type ScoreGain,
} from './board/scoreGain';

type Options = {
  /** Changes whenever the match, viewer or connection changes; establishes a silent baseline. */
  resetKey: string;
  /** Accepted score updates from the game client's store. */
  feed: ScoreFeed;
  /** Seated viewer; null for observers, who see no gains. */
  playerID: string | null;
  /** Something covers the board: gains wait in the queue until it is gone. */
  held?: boolean;
  durationMs?: number;
};

/** Queues every player's accepted positive score gains for a seated viewer, one visible at a time. */
export function useScoreGain({ resetKey, feed, playerID, held = false, durationMs = SCORE_GAIN_DURATION_MS }: Options): ScoreGain | null {
  const [state, dispatch] = React.useReducer(scoreGainReducer, initialScoreGainState);
  const cursor = React.useRef<{ key: string; epoch: number; count: number } | null>(null);

  // Before paint, so a previous viewer's gain never shows under the new one.
  React.useLayoutEffect(() => {
    const previous = cursor.current;
    cursor.current = { key: resetKey, epoch: feed.epoch, count: feed.updates.length };
    if (!previous) return;
    const synced = previous.epoch !== feed.epoch;
    const reset = synced || previous.key !== resetKey;
    if (reset) dispatch({ type: 'reset' });
    if (playerID === null || (reset && !synced)) return;
    // A sync empties the feed, so everything in it afterwards is live.
    for (const update of feed.updates.slice(synced ? 0 : previous.count)) {
      orderGains(update, playerID).forEach((gain) => dispatch({ type: 'gain', ...gain }));
    }
  }, [resetKey, feed, playerID]);

  const ready = !held && !state.active && state.queue.length > 0;
  React.useLayoutEffect(() => {
    if (ready) dispatch({ type: 'next' });
  }, [ready]);

  const activeId = state.active?.id;
  React.useEffect(() => {
    if (activeId === undefined) return;
    const timer = setTimeout(() => dispatch({ type: 'expire', id: activeId }), durationMs);
    return () => clearTimeout(timer);
  }, [activeId, durationMs]);

  return state.active;
}
