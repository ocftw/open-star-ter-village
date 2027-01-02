'use client';

import { Fragment, useEffect, useState } from 'react';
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
  const { status, myRank, myScore } = entry;
  const ranked = myRank !== undefined && myScore !== undefined;
  const href = `/game/${entry.matchID}`;
  return (
    <li className="match-history-row" data-testid="match-history-row" data-status={status}>
      <span className="match-history-date">{date}</span>
      <span className="match-history-status"><span data-testid="match-history-status">{STATUS_COPY[status]}</span></span>
      <span className="match-history-players" data-testid="match-history-players">
        {entry.players.map((player, index) => {
          const text = player.score === undefined ? player.nickname : `${player.nickname} ${player.score}`;
          return (
            <Fragment key={index}>
              {index > 0 && '、'}
              {player.isMe ? <strong>{text}</strong> : text}
            </Fragment>
          );
        })}
      </span>
      {ranked && <span className="match-history-rank" data-testid="match-history-rank">第 {myRank} 名 · {myScore} 分</span>}
      {status === 'ongoing' && <Link href={href} className="btn-sticker sm">繼續 · Continue</Link>}
      {status === 'finished' && entry.hasResult && (
        <Link href={href} className="btn-sticker ghost sm">查看結果 · Result</Link>
      )}
    </li>
  );
}
