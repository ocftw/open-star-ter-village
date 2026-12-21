import React from 'react';
import Link from 'next/link';
import { AppHeader, Button } from '@/components/design';
import { GameContext } from '@/components/GameContextHelpers';
import ExitDialog from './ExitDialog';

/**
 * Shared app shell with round context. The compact (mobile) bar is brand-only:
 * rules/leave have no mobile in-room entry yet (known design gap, #522).
 */
export default function GameHeader({
  gameContext,
  compact = false,
  onOpenRules,
}: {
  gameContext: GameContext;
  compact?: boolean;
  /** Desktop only: opens the in-room rules dialog. Falls back to /rules. */
  onOpenRules?: () => void;
}) {
  if (compact) return <AppHeader sticky compact />;
  return <DesktopGameHeader gameContext={gameContext} onOpenRules={onOpenRules} />;
}

function DesktopGameHeader({ gameContext, onOpenRules }: { gameContext: GameContext; onOpenRules?: () => void }) {
  const { G, matchID } = gameContext;
  const [exitOpen, setExitOpen] = React.useState(false);

  return (
    <AppHeader
      sticky
      right={
        <>
          <span className="game-header-round" data-testid="header-round">
            第 {G.table.round} 輪
            {G.table.eventSlot && ` · ${G.table.eventSlot.name}`}
          </span>
          {onOpenRules ? (
            <Button
              variant="sec"
              className="game-header-action"
              data-testid="header-rules"
              data-analytics-id="game_rules"
              onClick={onOpenRules}
            >
              規則 <span className="tag-en">RULES</span>
            </Button>
          ) : (
            <Link href="/rules" target="_blank" rel="noreferrer" className="gr-btn gr-btn--medium gr-btn--sec game-header-action" data-analytics-id="game_rules">
              規則 <span className="tag-en">RULES</span>
            </Link>
          )}
          <Button
            variant="sec"
            className="game-header-action"
            data-testid="header-leave"
            onClick={() => setExitOpen(true)}
          >
            離開 <span className="tag-en">LEAVE</span>
          </Button>
          {/* Mounted lazily: ExitDialog uses the app router, which only exists
              once the user can actually open it. */}
          {exitOpen && <ExitDialog open onClose={() => setExitOpen(false)} matchID={matchID} />}
        </>
      }
    />
  );
}
