import { ReactNode, useEffect, useRef } from 'react';

/**
 * Nonmodal action sheet above the mobile dock (prototype 86). It is a labelled
 * region, never a dialog: no backdrop and no inert ancestors, so the dock's
 * 結束我的回合 stays operable. It stays mounted while folded so unfinished
 * selections survive; `hidden` only changes presentation.
 */
export default function MobileActionSheet({
  id,
  open,
  children,
}: {
  id: string;
  open: boolean;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const wasOpen = useRef(false);

  // Opening moves focus to the heading (or the sheet itself while the start flow hides it).
  useEffect(() => {
    const el = ref.current;
    if (open && !wasOpen.current && el && !el.contains(document.activeElement)) {
      const visible = (node: HTMLElement | null) => (node && !node.closest('[hidden]') ? node : null);
      const target = visible(el.querySelector<HTMLElement>('#mobile-action-sheet-heading'))
        ?? visible(el.querySelector<HTMLElement>('[data-testid="start-project-heading"]'))
        ?? el;
      target.focus({ preventScroll: true });
      target.scrollIntoView?.({ block: 'nearest' });
    }
    wasOpen.current = open;
  }, [open]);

  return (
    <div
      ref={ref}
      id={id}
      className="m-dock__sheet"
      data-testid="mobile-action-sheet"
      role="region"
      aria-labelledby="mobile-action-sheet-heading"
      tabIndex={-1}
      hidden={!open}
    >
      {children}
    </div>
  );
}
