import React from 'react';
import Link from 'next/link';
import { AppHeader, Button } from '@/components/design';
import { GameContext } from '@/components/GameContextHelpers';
import HeaderMember from '@/components/members/HeaderMember';
import ExitDialog from './ExitDialog';
import RoundProgress from './RoundProgress';

/**
 * Shared app shell. The compact (mobile) bar is the brand, a round-progress chip and the member entry:
 * rules/leave have no mobile in-room entry yet (known design gap, #522). On desktop the
 * round lives above the influence ranking (#553); the event stays on 事件 EVENT.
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
  if (compact) {
    return (
      <AppHeader sticky compact right={
        <>
          <RoundProgress gameContext={gameContext} compact />
          <span className="game-header-spacer" />
          <HeaderMember compact />
        </>
      } />
    );
  }
  return <DesktopGameHeader gameContext={gameContext} onOpenRules={onOpenRules} />;
}

function DesktopGameHeader({ gameContext, onOpenRules }: { gameContext: GameContext; onOpenRules?: () => void }) {
  const { matchID } = gameContext;
  const [exitOpen, setExitOpen] = React.useState(false);

  return (
    <AppHeader
      sticky
      right={
        <>
          <span className="game-header-spacer" />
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
          <HeaderMember />
          {/* Mounted lazily: ExitDialog uses the app router, which only exists
              once the user can actually open it. */}
          {exitOpen && <ExitDialog open onClose={() => setExitOpen(false)} matchID={matchID} />}
        </>
      }
    />
  );
}
