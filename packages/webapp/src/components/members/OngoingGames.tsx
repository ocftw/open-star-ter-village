'use client';

import Link from 'next/link';
import { PaperCard } from '@/components/design';
import CardHeading from '@/components/lobby/CardHeading';
import Note from '@/components/lobby/Note';
import { clearSeatMovedAway } from '@/lib/matchCredentials';

export interface OngoingGame {
  matchID: string;
  createdAt: string;
  playerName: string;
  otherPlayers: string[];
  playerID: string;
}

const TAIPEI_OFFSET_MS = 8 * 60 * 60 * 1000;

/**
 * Taipei time, for example `2027/01/02 01:05`. Not `Intl`: Node and browsers put
 * different space characters in its output, which breaks hydration.
 */
const created = (iso: string) =>
  new Date(Date.parse(iso) + TAIPEI_OFFSET_MS).toISOString().slice(0, 16).replace(/-/g, '/').replace('T', ' ');

/**
 * 「你進行中的對局」: the signed-in member's own saved seats. `games` undefined
 * means the lookup failed; an empty list renders nothing.
 */
export default function OngoingGames({ games }: { games?: OngoingGame[] }) {
  if (games && games.length === 0) return null;
  return (
    <PaperCard padding={24} data-testid="ongoing-games" style={{ marginBottom: 24 }}>
      <CardHeading icon="↺" iconBackground="var(--orange)" zh="你進行中的對局" en="Your ongoing games" />
      <p style={{ fontSize: 13, color: 'var(--ink-soft)', lineHeight: 1.5, marginTop: 10 }}>
        換了裝置也能回到原本的座位。
        <br />
        <span className="en-cap">Return to your seat from any device.</span>
      </p>
      {games ? (
        <ul style={{ listStyle: 'none', margin: '12px 0 0', padding: 0, display: 'flex', flexDirection: 'column', gap: 10 }}>
          {games.map((game) => (
            <li
              key={game.matchID}
              data-testid="ongoing-game"
              style={{
                display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', padding: '10px 14px',
                background: 'white', border: '1.5px solid var(--ink)', borderRadius: 12, boxShadow: '0 2px 0 var(--ink)',
              }}
            >
              <div style={{ flex: '1 1 200px', minWidth: 0 }}>
                <div style={{ fontSize: 14, fontWeight: 700, overflowWrap: 'anywhere' }}>
                  {[game.playerName, ...game.otherPlayers].join('、')}
                </div>
                <div style={{ fontSize: 11, color: 'var(--ink-mute)', marginTop: 2 }}>
                  {created(game.createdAt)} 建立 · 座位 Seat {game.playerID}
                </div>
              </div>
              <Link
                href={`/game/${game.matchID}`}
                // Coming back on purpose: a "moved away" mark must not keep this browser from the seat.
                onClick={() => clearSeatMovedAway(game.matchID)}
                className="btn-sticker sm"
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
