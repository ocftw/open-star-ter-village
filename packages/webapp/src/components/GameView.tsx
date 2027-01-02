'use client';

import type { ComponentProps, Key } from 'react';
import Boardgame from '@/components/BoardGame';

export type GameViewProps = ComponentProps<typeof Boardgame> & {
  boardKey?: Key;
};

/** In-game shell shared by the game rooms and the developer page. */
export default function GameView({ boardKey, ...boardProps }: GameViewProps) {
  const isObserver = boardProps.playerID == null;

  return (
    <main>
      {isObserver && (
        <div
          data-testid="observer-mode-banner"
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            padding: '8px 20px',
            background: 'var(--ink)',
            color: 'white',
            fontSize: 13,
          }}
        >
          <span aria-hidden>👀</span>
          觀戰模式：這個瀏覽器沒有座位。
          <span className="en-cap" style={{ color: 'rgba(255,255,255,0.7)' }}>
            Observer mode — no seat claimed in this browser
          </span>
        </div>
      )}
      <Boardgame key={boardKey} {...boardProps} />
    </main>
  );
}
