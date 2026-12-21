import React from 'react';
import { Modal, StickerButton } from '@/components/design';
import { getTutorialText, splitTutorialBlocks, type TutorialVariant } from './tutorialContent';

/** Keep the uppercase COST label on one line via styling; text is untouched. */
function renderBlock(block: string): React.ReactNode {
  return block.split(/(COST)/).map((part, index) =>
    part === 'COST' ? (
      <span key={index} className="tutorial-cost">{part}</span>
    ) : (
      <React.Fragment key={index}>{part}</React.Fragment>
    ),
  );
}

/**
 * Read-only rules dialog (#519). Pure presentation: no game state, moves or
 * private data. Modal supplies focus entry, inert background, Escape and
 * focus restoration to the invoking control.
 */
export default function TutorialDialog({
  open,
  onClose,
  variant = 'desktop',
}: {
  open: boolean;
  onClose: () => void;
  variant?: TutorialVariant;
}) {
  const blocks = splitTutorialBlocks(getTutorialText(variant));
  return (
    <Modal
      open={open}
      onClose={onClose}
      ariaLabelledBy="tutorial-dialog-title"
      width="min(640px, 100%)"
      dataTestid="tutorial-dialog"
    >
      <div className="tutorial-dialog">
        <header className="tutorial-dialog__head">
          <h2 id="tutorial-dialog-title" className="tutorial-dialog__title">新手教學</h2>
          <StickerButton variant="ghost" size="sm" onClick={onClose} data-testid="tutorial-close">
            關閉
          </StickerButton>
        </header>
        <div className="tutorial-dialog__body" data-testid="tutorial-body" tabIndex={0}>
          {blocks.map((block, index) => (
            <p key={index} className="tutorial-dialog__block">{renderBlock(block)}</p>
          ))}
        </div>
      </div>
    </Modal>
  );
}
