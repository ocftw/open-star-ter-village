import { ReactNode, useState } from 'react';
import { DoubleChevron, IconButton } from '@/components/design';

/** Mobile stacks the actions and collapsible hand in normal document flow. */
export default function MobileSheet({
  action,
  hand,
  startActive = false,
}: {
  action: ReactNode;
  hand: ReactNode;
  startActive?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  return (
    <div
      data-testid="mobile-sheet"
      data-expanded={startActive || expanded}
      style={{ display: 'flex', flexDirection: 'column', gap: 14, padding: 12, minWidth: 0 }}
    >
      {action}
      {hand && !startActive && (
        <>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <IconButton
              label={expanded ? '收合你的專案卡 · Hide hand' : '展開你的專案卡 · Show hand'}
              data-testid="mobile-sheet-handle"
              aria-expanded={expanded}
              aria-controls="mobile-hand"
              onClick={() => setExpanded((value) => !value)}
            >
              <DoubleChevron direction={expanded ? 'up' : 'down'} />
            </IconButton>
            <span style={{ fontSize: 12, fontWeight: 700 }}>你的專案卡</span>
          </div>
          <div id="mobile-hand" hidden={!expanded}>{hand}</div>
        </>
      )}
    </div>
  );
}
