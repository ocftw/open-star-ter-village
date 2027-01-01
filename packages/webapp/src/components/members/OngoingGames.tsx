'use client';

import Link from 'next/link';
import { PaperCard } from '@/components/design';
import Note from '@/components/lobby/Note';
import { clearSeatMovedAway } from '@/lib/matchCredentials';

export interface OngoingGame {
  matchID: string;
  createdAt: string;
  playerName: string;
  playerID: string;
}

const TAIPEI_OFFSET_MS = 8 * 60 * 60 * 1000;

/**
 * Taipei time, for example `1/2 01:05`. Not `Intl`: Node and browsers put
 * different space characters in its output, which breaks hydration.
 */
const created = (iso: string) => {
  const [, month, day, time] = new Date(Date.parse(iso) + TAIPEI_OFFSET_MS).toISOString().match(/-(\d\d)-(\d\d)T(\d\d:\d\d)/)!;
  return `${Number(month)}/${Number(day)} ${time}`;
};

/**
 * 「你進行中的對局」: the signed-in member's own saved seats. `games` undefined
 * means the lookup failed; an empty list renders nothing.
 */
export default function OngoingGames({ games }: { games?: OngoingGame[] }) {
  if (games && games.length === 0) return null;
  return (
    <PaperCard padding={20} data-testid="ongoing-games" style={{ marginBottom: 24 }}>
      <h2 style={{ display: 'flex', flexDirection: 'column', gap: 2, fontSize: 16, fontWeight: 800 }}>
        你進行中的對局 <span className="en-cap">Your ongoing games</span>
      </h2>
      {games ? (
        <ul style={{ listStyle: 'none', margin: '14px 0 0', padding: 0, display: 'flex', flexDirection: 'column', gap: 8 }}>
          {games.map((game) => (
            <li
              key={game.matchID}
              data-testid="ongoing-game"
              style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}
            >
              <span style={{ fontSize: 14 }}>
                <strong>{game.playerName}</strong>
                <span style={{ color: 'var(--ink-soft)' }}>
                  {' · '}建立 {created(game.createdAt)}{' · '}座位 {game.playerID}
                </span>
              </span>
              <Link
                href={`/game/${game.matchID}`}
                // Coming back on purpose: a "moved away" mark must not keep this browser from the seat.
                onClick={() => clearSeatMovedAway(game.matchID)}
                style={{ fontWeight: 800 }}
              >
                回到座位 · Return to seat
              </Link>
            </li>
          ))}
        </ul>
      ) : (
        <div style={{ marginTop: 12 }}>
          <Note tone="error" data-testid="ongoing-games-error">
            暫時讀不到你的對局，請重新整理 · Could not load your games. Reload to try again.
          </Note>
        </div>
      )}
    </PaperCard>
  );
}
