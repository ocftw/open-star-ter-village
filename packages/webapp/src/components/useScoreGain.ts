import React from 'react';
import {
  SCORE_GAIN_DURATION_MS,
  getScoreGain,
  initialScoreGainState,
  scoreGainReducer,
  type ScoreGain,
} from './board/scoreGain';

type Options = {
  /** Changes whenever the match, viewer or connection changes; establishes a silent baseline. */
  resetKey: string;
  /** Accepted total for the seated viewer; undefined for observers. */
  score: number | undefined;
  durationMs?: number;
};

/** Queues the seated viewer's accepted positive score gains, one visible at a time. */
export function useScoreGain({ resetKey, score, durationMs = SCORE_GAIN_DURATION_MS }: Options): ScoreGain | null {
  const [state, dispatch] = React.useReducer(scoreGainReducer, initialScoreGainState);
  const baseline = React.useRef<{ key: string; score: number | undefined } | null>(null);

  React.useEffect(() => {
    const previous = baseline.current;
    baseline.current = { key: resetKey, score };
    if (!previous || previous.key !== resetKey) {
      if (previous) dispatch({ type: 'reset' });
      return;
    }
    const amount = getScoreGain(previous.score, score);
    if (amount > 0) dispatch({ type: 'gain', amount });
  }, [resetKey, score]);

  const activeId = state.active?.id;
  React.useEffect(() => {
    if (activeId === undefined) return;
    const timer = setTimeout(() => dispatch({ type: 'expire', id: activeId }), durationMs);
    return () => clearTimeout(timer);
  }, [activeId, durationMs]);

  return state.active;
}
