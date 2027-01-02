import { PLAYER_COLORS } from '@/components/design';

export interface RankingRow {
  id: string;
  name: string;
  points: number;
  /** Shown as a number before the name when `showRank` is set. */
  rank?: number;
}

/**
 * The name and score rows of a finished game, shared by the 遊戲結束 dialog
 * and the archived result card. Rows come in display order. Only the card
 * shows rank numbers, so the dialog looks as it always did.
 */
export default function ResultRanking({
  rows,
  winners,
  showRank = false,
}: {
  rows: RankingRow[];
  winners: string[];
  showRank?: boolean;
}) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 18 }}>
      {rows.map(({ id, name, points, rank }) => {
        const winner = winners.includes(id);
        return (
          <div
            key={id}
            data-testid={`result-row-${id}`}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 10,
              padding: '8px 12px',
              background: winner ? 'var(--orange-soft)' : 'white',
              border: winner ? '2px solid var(--orange)' : '1.5px solid var(--ink)',
              borderRadius: 12,
              boxShadow: '0 2px 0 var(--ink)',
            }}
          >
            {showRank && (
              <strong data-testid={`result-rank-${id}`} style={{ fontFamily: 'var(--font-en)', minWidth: 18, textAlign: 'center' }}>
                {rank}
              </strong>
            )}
            <span
              style={{
                width: 26,
                height: 26,
                borderRadius: 999,
                background: PLAYER_COLORS[Number(id) % PLAYER_COLORS.length],
                color: 'white',
                border: '1.5px solid var(--ink)',
                display: 'grid',
                placeItems: 'center',
                fontFamily: 'var(--font-en)',
                fontWeight: 800,
                fontSize: 12,
              }}
            >
              {name[0]}
            </span>
            <span style={{ fontWeight: 700, flex: 1, overflowWrap: 'anywhere' }}>{name}</span>
            <strong style={{ fontFamily: 'var(--font-en)' }}>{points} VP</strong>
          </div>
        );
      })}
    </div>
  );
}
