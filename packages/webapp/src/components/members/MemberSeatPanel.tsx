'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { StickerButton } from '@/components/design';
import Note from '@/components/lobby/Note';
import { memberEntry } from '@/lib/memberCallback';
import { type MatchCredentials, listSavedSeats } from '@/lib/matchCredentials';
import { getMemberMatchStatus, linkMemberSeat } from '@/lib/memberSeats';
import { useGameMember } from './GameMemberContext';

type LinkState = 'pending' | 'linked' | 'error';

export default function MemberSeatPanel({ seat }: { seat: MatchCredentials }) {
  const { available, nickname } = useGameMember();
  const [memberHosted, setMemberHosted] = useState<boolean>();
  const [linkState, setLinkState] = useState<LinkState>();
  const [others, setOthers] = useState<MatchCredentials[]>([]);
  const [otherStates, setOtherStates] = useState<Record<string, LinkState>>({});
  const statusRequest = useRef<ReturnType<typeof getMemberMatchStatus>>();
  const linking = useRef<Promise<void>>();
  const { matchID } = seat;

  useEffect(() => {
    if (!available) return;
    let active = true;
    statusRequest.current ??= getMemberMatchStatus(matchID);
    void statusRequest.current.then((status) => {
      if (active && status) setMemberHosted(status.memberHosted);
    }).catch(() => undefined);
    return () => { active = false; };
  }, [available, matchID]);

  useEffect(() => {
    if (!nickname || !memberHosted) return;
    let active = true;
    linking.current ??= linkMemberSeat(seat);
    void linking.current.then(async () => {
      if (!active) return;
      setLinkState('linked');
      const candidates = await Promise.all(listSavedSeats()
        .filter((other) => other.matchID !== matchID)
        .map(async (other) => {
          const status = await getMemberMatchStatus(other.matchID).catch(() => undefined);
          return status?.memberHosted && status.ongoing ? other : null;
        }));
      if (active) setOthers(candidates.filter((candidate): candidate is MatchCredentials => candidate !== null));
    }).catch(() => {
      if (active) setLinkState('error');
    });
    return () => { active = false; };
  }, [nickname, memberHosted, seat, matchID]);

  const linkOther = async (other: MatchCredentials) => {
    setOtherStates((states) => ({ ...states, [other.matchID]: 'pending' }));
    try {
      await linkMemberSeat(other);
      setOtherStates((states) => ({ ...states, [other.matchID]: 'linked' }));
    } catch {
      setOtherStates((states) => ({ ...states, [other.matchID]: 'error' }));
    }
  };

  if (!available) return null;
  const signIn = memberEntry('/sign-in', `/game/${matchID}`);
  if (seat.memberCreate && memberHosted === false) {
    return (
      <Note tone="warning">
        這個房間只保存在記憶體，伺服器重啟後將無法接續。
        {' '}This room is memory-only and will be lost if the server restarts.
        {' '}<Link href={`${signIn}&reauth=1`}>重新登入 · Retry sign-in</Link>
      </Note>
    );
  }
  if (!memberHosted) return null;
  if (!nickname) {
    return (
      <Note>
        <Link href={signIn}>登入以將此座位連結至你的帳號 · Sign in to link this seat to your account</Link>
      </Note>
    );
  }
  return (
    <>
      {linkState === 'error' && (
        <Note tone="warning">無法連結此座位，你仍可繼續遊戲。 Could not link this seat. You can keep playing.</Note>
      )}
      {others.length > 0 && (
        <section className="member-other-seats" aria-label="連結其他座位 · Link other seats">
          <p>也可連結此瀏覽器上的其他進行中座位 · Link other ongoing seats saved in this browser</p>
          <ul>
            {others.map((other) => (
              <li key={other.matchID}>
                <span>{other.matchID}</span>
                <StickerButton size="sm" variant="ghost"
                  disabled={otherStates[other.matchID] === 'pending' || otherStates[other.matchID] === 'linked'}
                  onClick={() => void linkOther(other)}
                >
                  {otherStates[other.matchID] === 'linked' ? '已連結 · Linked' :
                    otherStates[other.matchID] === 'pending' ? '連結中… · Linking…' : '連結座位 · Link seat'}
                </StickerButton>
                {otherStates[other.matchID] === 'error' && <span role="alert">連結失敗 · Link failed</span>}
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}
