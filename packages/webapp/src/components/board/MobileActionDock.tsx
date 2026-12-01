import { ReactNode } from 'react';

/**
 * Two-slot mobile dock (prototype 82): 行動 on the left, 結束我的回合 on the
 * right, fixed to the bottom with safe-area padding. The caller owns the
 * state and callbacks; `sheet` is whatever container 行動 toggles. The final
 * sheet presentation (footer, focus, toggle styling) belongs to #521.
 */
export default function MobileActionDock({
  open,
  onToggleAction,
  onEndTurn,
  disabled = false,
  actionLocked = false,
  sheet,
  sheetId = 'mobile-action-sheet',
}: {
  open: boolean;
  onToggleAction: () => void;
  onEndTurn: () => void;
  /** True when the viewer cannot act (waiting, observing, discarding, game over). */
  disabled?: boolean;
  /** True when START pins the sheet open; the 行動 toggle must not look enabled. */
  actionLocked?: boolean;
  sheet?: ReactNode;
  sheetId?: string;
}) {
  return (
    <div className="m-dock" data-testid="mobile-dock">
      <div id={sheetId} className="m-dock__sheet" data-testid="mobile-action-sheet" hidden={!open || disabled}>
        {sheet}
      </div>
      <div className="m-dock__bar">
        <button
          type="button"
          className="m-dock__btn m-dock__btn--primary"
          data-testid="dock-action"
          aria-expanded={open && !disabled}
          aria-controls={sheetId}
          disabled={disabled || actionLocked}
          onClick={onToggleAction}
        >
          行動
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
