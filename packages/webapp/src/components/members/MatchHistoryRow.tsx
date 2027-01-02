'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import type { MatchHistoryEntry } from '@/server/members/memberMatches';

const STATUS_COPY = {
  ongoing: '進行中 · Ongoing',
  finished: '已結束 · Finished',
  unfinished: '未完成 · Not finished',
} as const;

const TAIPEI_OFFSET_MS = 8 * 60 * 60 * 1000;

/** The same text on the server and in the first client render, so hydration matches. */
const serverDate = (iso: string) =>
  new Date(Date.parse(iso) + TAIPEI_OFFSET_MS).toISOString().slice(0, 16).replace(/-/g, '/').replace('T', ' ');

/** The browser's own time zone and locale, like the lobby's MatchRow, applied after hydration. */
const browserDate = (iso: string) =>
  new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(Date.parse(iso));

export default function MatchHistoryRow({ entry }: { entry: MatchHistoryEntry }) {
  const [date, setDate] = useState(() => serverDate(entry.createdAt));
  useEffect(() => setDate(browserDate(entry.createdAt)), [entry.createdAt]);
  return (
    <li
      data-testid="match-history-row"
      data-status={entry.status}
      style={{
        display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', padding: '10px 14px',
        background: 'white', border: '1.5px solid var(--ink)', borderRadius: 12, boxShadow: '0 2px 0 var(--ink)',
      }}
    >
      <div style={{ flex: '1 1 220px', minWidth: 0 }}>
        <div style={{ fontSize: 11, color: 'var(--ink-mute)' }}>
          <span>{date}</span> · <span data-testid="match-history-status">{STATUS_COPY[entry.status]}</span>
          {entry.myRank !== undefined && entry.myScore !== undefined && (
            <strong data-testid="match-history-rank" style={{ marginLeft: 8, color: 'var(--ink)' }}>
              第 {entry.myRank} 名 · {entry.myScore} 分
            </strong>
          )}
        </div>
        <ul style={{ listStyle: 'none', margin: '6px 0 0', padding: 0, display: 'flex', flexWrap: 'wrap', gap: '4px 14px' }}>
          {entry.players.map((player, index) => (
            <li key={index} style={{ fontSize: 14, fontWeight: player.isMe ? 800 : 400, overflowWrap: 'anywhere' }}>
              {player.nickname}
              {player.score !== undefined && <span className="en-cap"> {player.score} 分</span>}
            </li>
          ))}
        </ul>
      </div>
      {entry.status === 'ongoing' && (
        <Link href={`/game/${entry.matchID}`} className="btn-sticker sm">繼續 · Continue</Link>
      )}
      {entry.status === 'finished' && entry.hasResult && (
        <Link href={`/game/${entry.matchID}`} className="btn-sticker sm">查看結果 · Result</Link>
      )}
    </li>
  );
}
