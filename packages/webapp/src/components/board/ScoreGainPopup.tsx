import React from 'react';
import { formatScoreGain, type ScoreGain } from './scoreGain';

/** Visual gain text. Hidden from assistive tech; BoardGame announces it through ScoreGainAnnouncer. */
export function ScoreGainPopup({ gain, placement }: { gain: ScoreGain; placement: 'desktop' | 'mobile' }) {
  return (
    <span
      key={gain.id}
      className={`score-gain-popup score-gain-popup--${placement}`}
      data-testid="score-gain-popup"
      data-placement={placement}
      aria-hidden="true"
    >
      {formatScoreGain(gain.amount)}
    </span>
  );
}

/** Mobile placement: top-centred toast under the sticky header. Ignores pointer events. */
export function ScoreGainToast({ gain }: { gain: ScoreGain | null }) {
  if (!gain) return null;
  return (
    <div className="score-gain-toast" data-testid="score-gain-toast">
      <ScoreGainPopup gain={gain} placement="mobile" />
    </div>
  );
}

/** One polite announcement per gain; the keyed node is replaced so it is read once. */
export function ScoreGainAnnouncer({ gain }: { gain: ScoreGain | null }) {
  return (
    <div className="sr-only score-gain-announcer" role="status" aria-live="polite" aria-atomic="true">
      {gain ? <span key={gain.id}>{formatScoreGain(gain.amount)}</span> : null}
    </div>
  );
}
