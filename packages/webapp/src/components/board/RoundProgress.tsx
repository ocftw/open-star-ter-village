import { GameContext } from '@/components/GameContextHelpers';
import { getRoundProgress, roundProgressLabel } from './roundProgress';

/** Non-interactive `回合 N / T` text; `compact` is the mobile header chip. */
export default function RoundProgress({ gameContext, compact = false }: { gameContext: GameContext; compact?: boolean }) {
  const progress = getRoundProgress(gameContext.G.table.round, gameContext.G.rules);
  if (!progress) return null;
  return (
    <div
      className={compact ? 'round-progress round-progress--compact' : 'round-progress'}
      data-testid="round-progress"
      role="group"
      aria-label={roundProgressLabel(progress)}
    >
      <span className="round-progress__label" aria-hidden="true">回合</span>{' '}
      <b className="round-progress__current" aria-hidden="true">{progress.current}</b>{' '}
      <span className="round-progress__total" aria-hidden="true">/ {progress.total}</span>
    </div>
  );
}
