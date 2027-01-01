import React from 'react';
import { AppHeader, Button } from '@/components/design';
import { GameContext } from '@/components/GameContextHelpers';
import RoundProgress from './RoundProgress';

/**
 * In-game bar. Its only controls open dialogs: the rules, and leaving, which asks
 * first. The brand is not a link and there is no member entry, so a stray tap cannot
 * take a player out of the match (#547). The compact (mobile) bar also shows the round; on desktop
 * the round lives above the influence ranking (#553).
 */
export default function GameHeader({
  gameContext,
  compact = false,
  onOpenRules,
  onLeave,
}: {
  gameContext: GameContext;
  compact?: boolean;
  /** The board owns both dialogs so they survive a layout swap. */
  onOpenRules: () => void;
  onLeave: () => void;
}) {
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
            data-testid="header-rules"
            data-analytics-id="game_rules"
            aria-label="規則 RULES"
            onClick={onOpenRules}
          >
            規則{!compact && <> <span className="tag-en">RULES</span></>}
          </Button>
          <Button
            size={compact ? 'small' : 'medium'}
            variant="sec"
            className="game-header-action"
            data-testid="header-leave"
            aria-label="離開 LEAVE"
            onClick={onLeave}
          >
            離開{!compact && <> <span className="tag-en">LEAVE</span></>}
          </Button>
        </>
      }
    />
  );
}
