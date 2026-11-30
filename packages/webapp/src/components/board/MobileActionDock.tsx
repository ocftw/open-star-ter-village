import { KeyboardEvent, ReactNode, useEffect, useRef } from 'react';
import MobileActionSheet from './MobileActionSheet';

/**
 * Two-slot mobile dock (prototype 82/86). Both buttons stay mounted in a stable
 * order: 行動 / 收起行動 on the left, and always 結束我的回合 on the right. The left
 * button only toggles presentation. The caller owns state and callbacks;
 * `sheet` is the action content rendered inside the sheet above the bar.
 */
export default function MobileActionDock({
  open,
  onToggleAction,
  onEndTurn,
  onClose,
  disabled = false,
  actionLocked = false,
  sheet,
  sheetId = 'mobile-action-sheet',
}: {
  open: boolean;
  onToggleAction: () => void;
  onEndTurn: () => void;
  /** Escape inside the dock folds the sheet (presentation only). */
  onClose?: () => void;
  /** True when the viewer cannot act (waiting, observing, discarding, game over). */
  disabled?: boolean;
  /** True when START pins the sheet open; the 行動 toggle must not look enabled. */
  actionLocked?: boolean;
  sheet?: ReactNode;
  sheetId?: string;
}) {
  const expanded = open && !disabled;
  const toggleRef = useRef<HTMLButtonElement>(null);
  const wasExpanded = useRef(false);

  // Closing hands focus back to the toggle when it was inside the sheet or lost.
  useEffect(() => {
    if (wasExpanded.current && !expanded) {
      const active = document.activeElement;
      if (!active || active === document.body || active.closest(`#${sheetId}`) || active === toggleRef.current) {
        toggleRef.current?.focus({ preventScroll: true });
      }
    }
    wasExpanded.current = expanded;
  }, [expanded, sheetId]);

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Escape' || event.defaultPrevented || !expanded) return;
    onClose?.();
  };

  return (
    <div className="m-dock" data-testid="mobile-dock" onKeyDown={handleKeyDown}>
      <MobileActionSheet id={sheetId} open={expanded}>{sheet}</MobileActionSheet>
      <div className="m-dock__bar">
        <button
          ref={toggleRef}
          type="button"
          className="m-dock__btn m-dock__btn--primary"
          data-testid="dock-action"
          aria-expanded={expanded}
          aria-controls={sheetId}
          disabled={disabled || actionLocked}
          onClick={onToggleAction}
        >
          {expanded ? '收起行動' : '行動'}
        </button>
        <button
          type="button"
          className="m-dock__btn m-dock__btn--secondary"
          data-testid="dock-end-turn"
          disabled={disabled}
          onClick={onEndTurn}
        >
          結束我的回合
        </button>
      </div>
    </div>
  );
}
