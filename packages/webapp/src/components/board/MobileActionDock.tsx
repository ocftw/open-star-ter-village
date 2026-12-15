import { ReactNode, useEffect, useRef } from 'react';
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
  sheet,
  sheetId = 'mobile-action-sheet',
}: {
  open: boolean;
  onToggleAction: () => void;
  onEndTurn: () => void;
  /** Escape on the board folds the sheet (presentation only). */
  onClose?: () => void;
  /** True when the viewer cannot act (waiting, observing, discarding, game over). */
  disabled?: boolean;
  sheet?: ReactNode;
  sheetId?: string;
}) {
  const expanded = open && !disabled;
  const toggleRef = useRef<HTMLButtonElement>(null);
  const wasExpanded = useRef(false);

  const escapeClosed = useRef(false);

  // Closing hands focus back to the toggle when it was inside the dock, lost, or
  // the sheet was folded with Escape from anywhere on the board.
  useEffect(() => {
    if (wasExpanded.current && !expanded) {
      const active = document.activeElement;
      if (
        escapeClosed.current || !active || active === document.body
        || active.closest('[data-testid="mobile-dock"]')
      ) {
        toggleRef.current?.focus({ preventScroll: true });
      }
      escapeClosed.current = false;
    }
    wasExpanded.current = expanded;
  }, [expanded, sheetId]);

  // Escape folds the nonmodal sheet wherever focus is on the board, but yields
  // to open dialogs and handlers that already consumed it. During START it only
  // folds; selections are kept and cancelling is explicit (取消行動).
  useEffect(() => {
    if (!expanded || !onClose) return;
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]')) return;
      escapeClosed.current = true;
      onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [expanded, onClose]);

  // The end-turn prompt renders earlier in DOM order; move focus onto it.
  const handleEndTurn = () => {
    onEndTurn();
    window.setTimeout(() => {
      const confirm = document.querySelector<HTMLElement>(`#${sheetId} [data-testid="ca-confirm"]`);
      confirm?.focus({ preventScroll: true });
      // The capped sheet can leave the prompt below its scrollport.
      confirm?.scrollIntoView?.({ block: 'nearest' });
    }, 0);
  };

  return (
    <div className="m-dock" data-testid="mobile-dock">
      <MobileActionSheet id={sheetId} open={expanded}>{sheet}</MobileActionSheet>
      <div className="m-dock__bar">
        <button
          ref={toggleRef}
          type="button"
          className="m-dock__btn m-dock__btn--primary"
          data-testid="dock-action"
          aria-expanded={expanded}
          aria-controls={sheetId}
          disabled={disabled}
          onClick={onToggleAction}
        >
          {expanded ? '收起行動' : '行動'}
        </button>
        <button
          type="button"
          className="m-dock__btn m-dock__btn--secondary"
          data-testid="dock-end-turn"
          disabled={disabled}
          onClick={handleEndTurn}
        >
          結束我的回合
        </button>
      </div>
    </div>
  );
}
