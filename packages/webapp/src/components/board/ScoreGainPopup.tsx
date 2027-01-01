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

/** Desktop placement: on the scorer's ranking row, which is scrolled into its column first when that is short. */
export function ScoreGainAnchor({ gain }: { gain: ScoreGain }) {
  const ref = React.useRef<HTMLSpanElement>(null);
  React.useLayoutEffect(() => {
    const row = ref.current?.closest('.influence-ranking-row');
    const column = row?.closest('.board-col');
    if (!row || !column) return;
    const { top, bottom } = row.getBoundingClientRect();
    const view = column.getBoundingClientRect();
    const rise = 30;
    if (top - rise < view.top) column.scrollTop -= view.top - top + rise;
    else if (bottom > view.bottom) column.scrollTop += bottom - view.bottom;
  }, [gain.id]);
  return (
    <span ref={ref} className="influence-ranking-gain-anchor" data-testid="score-gain-anchor">
      <ScoreGainPopup gain={gain} placement="desktop" />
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
