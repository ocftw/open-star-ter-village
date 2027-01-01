import React from 'react';
import { AppHeader, Button } from '@/components/design';
import { GameContext } from '@/components/GameContextHelpers';
import ExitDialog from './ExitDialog';
import RoundProgress from './RoundProgress';

/**
 * In-game bar. Leaving is its only control, and it asks first: the brand is not a
 * link and there is no rules or member entry, so a stray tap cannot take a player
 * out of the match (#547). The compact (mobile) bar also shows the round; on desktop
 * the round lives above the influence ranking (#553).
 */
export default function GameHeader({
  gameContext,
  compact = false,
}: {
  gameContext: GameContext;
  compact?: boolean;
}) {
  const [exitOpen, setExitOpen] = React.useState(false);

  return (
    <AppHeader
      sticky
      compact={compact}
      homeLink={false}
      right={
        <>
          {compact && <RoundProgress gameContext={gameContext} compact />}
          <Button
            size={compact ? 'small' : 'medium'}
            variant="sec"
            className="game-header-action"
            data-testid="header-leave"
            aria-label="離開 LEAVE"
            onClick={() => setExitOpen(true)}
          >
            離開{!compact && <> <span className="tag-en">LEAVE</span></>}
          </Button>
          {/* Mounted lazily: ExitDialog uses the app router, which only exists
              once the user can actually open it. */}
          {exitOpen && <ExitDialog open onClose={() => setExitOpen(false)} matchID={gameContext.matchID} />}
        </>
      }
    />
  );
}
