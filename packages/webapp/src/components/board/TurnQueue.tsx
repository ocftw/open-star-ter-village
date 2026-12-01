import React from 'react';
import { GameContext } from '@/components/GameContextHelpers';
import { PLAYER_COLORS } from '@/components/design';
import { getPlayerName } from '@/components/playerNameMap';
import { buildTurnQueue } from './turnQueue';

const NAME_SPACE = 22;
const dotSize = (index: number, horizontal: boolean) =>
  index === 0 ? (horizontal ? 34 : 64) : (horizontal ? 24 : 34);
const dotOffset = (index: number, horizontal: boolean) => {
  if (index === 0) return 0;
  return horizontal ? 42 + (index - 1) * 18 : 74 + (index - 1) * 26;
};

// Pack the vertical stack into the measured queue box (0 = unmeasured, no packing).
// Roomy: unscaled. Short: keep the 64px current and compress upcoming steps.
// Very short: scale the dots into the space left after the unscaled name line.
const MIN_STEP = 4;
function packVertical(avail: number, last: number) {
  const unscaled = { scale: 1, step: 26 };
  if (avail <= 0 || last < 1) return unscaled;
  const full = NAME_SPACE + dotOffset(last, false) + dotSize(last, false);
  if (avail >= full) return unscaled;
  const room = avail - NAME_SPACE;
  const base = dotOffset(1, false) + dotSize(1, false);
  const gaps = Math.max(last - 1, 1);
  if (room >= base + MIN_STEP * gaps) {
    return { scale: 1, step: Math.min(26, (room - base) / gaps) };
  }
  const stack = dotOffset(last, false) + dotSize(last, false);
  return { scale: Math.max(room, 1) / stack, step: 26 };
}

export default function TurnQueue({ gameContext, horizontal = false }: {
  gameContext: GameContext;
  horizontal?: boolean;
}) {
  const { G, ctx, matchData } = gameContext;
  const queue = buildTurnQueue(G.playOrder, ctx.playOrderPos, G.starterRotation ?? 'none');
  const current = queue[0];
  const previous = React.useRef({ turn: ctx.turn, player: current });
  const [leaving, setLeaving] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (previous.current.turn === ctx.turn) return;
    const oldPlayer = previous.current.player;
    previous.current = { turn: ctx.turn, player: current };
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    setLeaving(oldPlayer);
    const timeout = window.setTimeout(() => setLeaving(null), 400);
    return () => window.clearTimeout(timeout);
  }, [ctx.turn, current]);

  const frameRef = React.useRef<HTMLDivElement>(null);
  const [avail, setAvail] = React.useState(0);
  const hasFrame = Boolean(current);
  React.useLayoutEffect(() => {
    if (horizontal || !hasFrame) return;
    const el = frameRef.current;
    if (!el) return;
    const measure = () => setAvail(el.clientHeight);
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure);
    observer?.observe(el);
    return () => observer?.disconnect();
  }, [horizontal, hasFrame]);

  if (!current) return null;
  const name = (id: string) => getPlayerName(matchData, id);
  const last = queue.length - 1;
  const layout = horizontal ? undefined : packVertical(avail, last);
  const sizeOf = (index: number) => layout
    ? (index === 0 ? 64 : 34) * layout.scale
    : dotSize(index, horizontal);
  const offsetOf = (index: number) => {
    if (!layout) return dotOffset(index, horizontal);
    if (index === 0) return 0;
    return (74 + (index - 1) * layout.step) * layout.scale;
  };
  const nameSpace = NAME_SPACE;
  const dot = (id: string, index: number, exiting = false) => {
    const size = sizeOf(index);
    const offset = offsetOf(index);
    return (
      <span
        key={exiting ? 'exit' : ctx.turn + index}
        className={`turn-queue-dot${exiting ? ' turn-queue-exit' : ''}`}
        data-testid={exiting ? 'turn-queue-exit' : index === 0 ? 'turn-queue-current' : 'turn-queue-next'}
        data-player-id={id}
        title={name(id)}
        aria-hidden="true"
        style={{
          width: size, height: size, fontSize: size * 0.45,
          bottom: horizontal ? undefined : nameSpace,
          transform: horizontal ? `translate(${offset}px, -50%)` : `translate(-50%, -${offset}px)`,
          background: PLAYER_COLORS[Number(id) % PLAYER_COLORS.length],
          zIndex: exiting ? 51 : 50 - index,
        }}
      >
        {Array.from(name(id))[0]}
      </span>
    );
  };

  // Horizontal chips are absolutely placed, so the group needs an explicit width to shrink/scroll on its own.
  const horizontalWidth = queue.length > 1 ? 42 + (queue.length - 2) * 18 + 24 : 34;
  return (
    <div
      ref={frameRef}
      className={`turn-queue${horizontal ? ' turn-queue-horizontal' : ''}`}
      style={horizontal ? { width: horizontalWidth } : undefined}
      data-testid="turn-queue"
      role="group"
      tabIndex={0}
      aria-label={`玩家順序：目前 ${name(current)}，接著 ${queue.slice(1).map(name).join('、')}`}
    >
      {queue.map((id, index) => dot(id, index))}
      {leaving && dot(leaving, 0, true)}
      {!horizontal && <small className="turn-queue-name" aria-hidden="true">{name(current)}</small>}
    </div>
  );
}
