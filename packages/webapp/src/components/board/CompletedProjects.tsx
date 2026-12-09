import React from 'react';
import type { GameContext } from '@/components/GameContextHelpers';
import { Modal, PLAYER_COLORS, StickerButton } from '@/components/design';
import { getPlayerName } from '@/components/playerNameMap';
import ProjectCardFace from './ProjectCardFace';
import type { CompletedProject } from './completedProjects';

const LABEL = '完成專案 / Project completed';

/**
 * Desktop 完成專案 entry under EVENT. Opens a read-only list of public cards
 * seen leaving the board at an accepted turn-end settlement since this board
 * mounted. Session only: there is no public history to replay, and nothing
 * here reads hands or decks.
 */
export default function CompletedProjects({ entries, matchData }: {
  entries: CompletedProject[];
  matchData: GameContext['matchData'];
}) {
  const [open, setOpen] = React.useState(false);
  const titleId = React.useId();

  return (
    <>
      <button
        type="button"
        className="completed-projects-btn"
        data-testid="completed-projects-button"
        aria-label={LABEL}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(true)}
      >
        <span>完成專案</span><small>Project completed</small>
      </button>
      <Modal
        open={open}
        onClose={() => setOpen(false)}
        ariaLabelledBy={titleId}
        width="min(560px, 100%)"
        dataTestid="completed-projects-dialog"
      >
        <div className="completed-projects-head">
          <h2 id={titleId}>完成專案</h2>
          <StickerButton type="button" variant="ghost" size="sm" onClick={() => setOpen(false)} aria-label="關閉">
            ✕
          </StickerButton>
        </div>
        {entries.length > 0 && (
          <ul
            className="completed-projects-list"
            data-testid="completed-projects-list"
            tabIndex={0}
            aria-labelledby={titleId}
          >
            {entries.map((entry) => (
              <li key={entry.key} data-testid="completed-project" data-card-id={entry.card.id}>
                <ProjectCardFace card={entry.card} />
                <span className="completed-projects-owner">
                  <i style={{ background: PLAYER_COLORS[Number(entry.owner) % PLAYER_COLORS.length] }} aria-hidden="true" />
                  {getPlayerName(matchData, entry.owner)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Modal>
    </>
  );
}
