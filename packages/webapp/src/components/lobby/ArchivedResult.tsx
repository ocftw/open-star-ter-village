import Link from 'next/link';
import type { MatchResultView } from '@/app/lobby/actions';
import ResultRanking from '@/components/board/ResultRanking';
import LobbyNav from '@/components/lobby/LobbyNav';

const endedAtFormat = new Intl.DateTimeFormat('zh-TW', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

/**
 * Read-only result of a finished member match, shown at its URL once the
 * final board is no longer kept. Never mounts the board.
 */
export default function ArchivedResult({ result }: { result: MatchResultView }) {
  const nameOf = (id: string) => result.players.find((player) => player.playerID === id)?.nickname ?? `玩家 ${id}`;
  const title = result.winners.length > 1
    ? `平手：${result.winners.map(nameOf).join('、')}`
    : `${nameOf(result.winners[0])} 獲勝！`;
  return (
    <main>
      <LobbyNav />
      <div className="page-pad">
        <section data-testid="archived-result" className="paper-card" style={{ maxWidth: 640, padding: 24 }}>
          <div style={{ textAlign: 'center' }}>
            <div aria-hidden="true" style={{ fontSize: 40, lineHeight: 1.2 }}>🏆</div>
            <h1 style={{ fontWeight: 900, fontSize: 22, color: 'var(--ink)' }}>這局已經結束</h1>
            <div className="en-cap">This game has ended</div>
            <div data-testid="archived-result-title" style={{ marginTop: 8, fontWeight: 700, color: 'var(--ink-soft)', overflowWrap: 'anywhere' }}>
              {result.winners.length > 0 ? title : null}
            </div>
            <time
              dateTime={new Date(result.endedAt).toISOString()}
              style={{ display: 'block', marginTop: 2, fontSize: 12, color: 'var(--ink-mute)' }}
            >
              {endedAtFormat.format(result.endedAt)} 結束
            </time>
          </div>
          <ResultRanking
            showRank
            winners={result.winners}
            rows={result.players.map(({ playerID, nickname, score, rank }) => ({ id: playerID, name: nickname, points: score, rank }))}
          />
          <Link href="/lobby" className="btn-sticker" style={{ width: '100%', marginTop: 18 }}>
            回大廳 <span style={{ fontFamily: 'var(--font-en)', fontWeight: 500 }}>· Back to lobby</span>
          </Link>
        </section>
      </div>
    </main>
  );
}
