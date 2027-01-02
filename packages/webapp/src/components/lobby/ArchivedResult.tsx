import Link from 'next/link';
import ResultRanking from '@/components/board/ResultRanking';
import type { MatchResultView } from '@/app/lobby/actions';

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
      <div
        className="page-pad"
        data-testid="archived-result"
        style={{ display: 'flex', flexDirection: 'column', gap: 16, maxWidth: 480, margin: '0 auto' }}
      >
        <section
          style={{
            background: 'white',
            border: '2px solid var(--ink)',
            borderRadius: 16,
            boxShadow: '0 4px 0 var(--ink)',
            padding: 24,
          }}
        >
          <div style={{ textAlign: 'center' }}>
            <div aria-hidden="true" style={{ fontSize: 40 }}>🏆</div>
            <h1 style={{ fontWeight: 900, fontSize: 22, color: 'var(--ink)' }}>遊戲結束</h1>
            <div className="en-cap" style={{ marginTop: 2 }}>Game over</div>
            <div data-testid="archived-result-title" style={{ marginTop: 8, fontWeight: 700, color: 'var(--ink-soft)', overflowWrap: 'anywhere' }}>
              {result.winners.length > 0 ? title : null}
            </div>
          </div>
          <ResultRanking
            showRank
            winners={result.winners}
            rows={result.players.map(({ playerID, nickname, score, rank }) => ({ id: playerID, name: nickname, points: score, rank }))}
          />
          <p style={{ marginTop: 16, fontSize: 12, color: 'var(--ink-mute)', textAlign: 'center' }}>
            這局已結束超過 24 小時，只保留結果。
            <span className="en-cap"> This game ended over 24 hours ago; only its result is kept.</span>
          </p>
        </section>
        <Link href="/lobby" className="btn-sticker" style={{ alignSelf: 'flex-start' }}>
          回大廳 <span style={{ opacity: 0.8, fontFamily: 'var(--font-en)', fontWeight: 500 }}>· Back to lobby</span>
        </Link>
      </div>
    </main>
  );
}
