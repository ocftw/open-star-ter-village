import React from 'react';
import { formatScoreGain, type ScoreGain } from './scoreGain';

/** Visual gain text. Hidden from assistive tech; BoardGame announces it through ScoreGainAnnouncer. */
export function ScoreGainPopup({ gain, name, placement }: { gain: ScoreGain; name?: string; placement: 'desktop' | 'mobile' }) {
  return (
    <span
      key={gain.id}
      className={`score-gain-popup score-gain-popup--${placement}`}
      data-testid="score-gain-popup"
      data-placement={placement}
      aria-hidden="true"
    >
      {name && <span className="score-gain-popup__name">{name}</span>}
      {name && ' '}
      <span>{formatScoreGain(gain.amount)}</span>
    </span>
  );
}

/** Mobile placement: top-centred toast under the sticky header. Ignores pointer events. `name` is set for other players' gains. */
export function ScoreGainToast({ gain, name }: { gain: ScoreGain | null; name?: string }) {
  if (!gain) return null;
  return (
    <div className="score-gain-toast" data-testid="score-gain-toast">
      <ScoreGainPopup gain={gain} name={name} placement="mobile" />
    </div>
  );
}

/** One polite announcement per gain; the keyed node is replaced so it is read once. */
export function ScoreGainAnnouncer({ gain, name }: { gain: ScoreGain | null; name?: string }) {
  return (
    <div className="sr-only score-gain-announcer" role="status" aria-live="polite" aria-atomic="true">
      {gain ? <span key={gain.id}>{formatScoreGain(gain.amount, name)}</span> : null}
    </div>
  );
}
