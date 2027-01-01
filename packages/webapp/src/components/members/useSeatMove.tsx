'use client';

import React from 'react';
import { StickerButton } from '@/components/design';
import Note from '@/components/lobby/Note';
import type { LobbyMatch } from '@/app/lobby/actions';
import {
  clearCredentials, clearSeatMovedAway, isSeatMovedAway, loadCredentials, markSeatMovedAway, saveCredentials,
  type MatchCredentials,
} from '@/lib/matchCredentials';
import { checkSeat, fetchMySeat, moveSeat, type MySeat, type SeatCallFailure } from '@/lib/seatMoveApi';
import SeatMoveDialog from './SeatMoveDialog';

export const SEAT_BACK_COPY = '已回到你的座位 · You are back in your seat';

/** The server puts `seatVersion` on every public seat; it is absent until a seat has moved. */
const seatVersionOfSlot = (player: object | undefined) => {
  const version = (player as { seatVersion?: unknown } | undefined)?.seatVersion;
  return typeof version === 'number' ? version : 0;
};

const isStored = (seat: Pick<MatchCredentials, 'matchID' | 'playerID' | 'credential'>) => {
  const stored = loadCredentials(seat.matchID);
  return stored?.playerID === seat.playerID && stored.credential === seat.credential;
};

/**
 * True unless another tab has since stored a different seat or credential.
 * An empty store counts: a sibling tab may have just cleared the same seat.
 */
const mayReplace = (seat: MatchCredentials) => {
  const stored = loadCredentials(seat.matchID);
  return !stored || (stored.playerID === seat.playerID && stored.credential === seat.credential);
};

/** A rematch moved this seat's occupant to the host seat (#445); the marker is on seat 0. */
const promotedFromSeat = (match: Pick<LobbyMatch, 'players'>, seat: MatchCredentials) => {
  const host = match.players.find((player) => player.id === 0);
  return seat.playerID !== '0' && Boolean(host?.name) && host?.data?.promotedFromSeat === seat.playerID;
};

export type LoadedSeatVerdict =
  | { kind: 'keep'; credentials: MatchCredentials }
  | { kind: 'clear' }
  | { kind: 'moved' };

/**
 * Judge a saved credential against the room when a page loads. Promoted hosts
 * come first: after a seat moved, the promotion check fails, and the old seat
 * is by then empty or someone else's, which must not be read as "this seat is
 * gone". Only then does the ordinary empty-seat rule apply.
 */
export async function verifyLoadedSeat(match: LobbyMatch, seat: MatchCredentials): Promise<LoadedSeatVerdict> {
  if (promotedFromSeat(match, seat)) {
    return (await promotedSeatMoved(match, seat)) ? { kind: 'moved' } : { kind: 'keep', credentials: seat };
  }
  const slot = match.players.find((player) => player.id === Number(seat.playerID));
  if (!slot?.name || slot.name !== seat.playerName) return { kind: 'clear' };
  if (seatVersionOfSlot(slot) === (seat.seatVersion ?? 0)) return { kind: 'keep', credentials: seat };
  const result = await checkSeat(seat.matchID, seat.playerID, seat.credential);
  if (!result.ok) return { kind: 'keep', credentials: seat };
  if (!result.value.current) return { kind: 'moved' };
  return { kind: 'keep', credentials: { ...seat, seatVersion: result.value.seatVersion } };
}

/**
 * A promoted player's old credential failed the promotion check. It is a
 * moved seat only if it is neither the current credential of the original seat
 * (someone seated there since: theirs stays) nor of the host seat.
 * Undefined when a check failed, so nothing is known yet.
 */
async function promotedSeatMoved(match: LobbyMatch, seat: MatchCredentials): Promise<boolean | undefined> {
  const original = match.players.find((player) => player.id === Number(seat.playerID));
  if (original?.name) {
    const result = await checkSeat(seat.matchID, seat.playerID, seat.credential);
    if (!result.ok) return undefined;
    if (result.value.current) return false;
  }
  const host = await checkSeat(seat.matchID, '0', seat.credential);
  return host.ok ? !host.value.current : undefined;
}

const FAILURE_COPY: Partial<Record<SeatCallFailure, string>> = {
  'no-seat': '找不到可以回去的座位 · There is no seat to return to.',
  limited: '操作太頻繁，請稍後再試 · Too many tries. Wait a moment and try again.',
};
const GENERIC_FAILURE = '無法回到座位，請再試一次 · Could not return to your seat. Try again.';

type Notify = (message: string, severity: 'success' | 'error' | 'info') => void;

interface Pending {
  seat: Pick<MySeat, 'playerID' | 'playerName' | 'seatVersion'>;
}

/**
 * Moving a member seat between devices (#573), for the game page.
 *
 * - New device (no saved seat, signed in): look up the member's seat once;
 *   move it at once when no device holds it, ask first when one does.
 * - Old device (a saved seat whose version differs from the room's): ask the
 *   server whether the credential is still current; if not, remember that in
 *   localStorage, drop it and say so. Nothing here takes a seat back on its
 *   own after that, not even on reload or in another tab.
 */
export function useSeatMove({
  matchID, match, credentials, credentialsReady, signedIn, setCredentials, notify,
}: {
  matchID: string;
  match: LobbyMatch | null;
  credentials: MatchCredentials | null;
  credentialsReady: boolean;
  signedIn: boolean;
  setCredentials: (credentials: MatchCredentials | null) => void;
  notify: Notify;
}) {
  const [dialog, setDialog] = React.useState<'confirm' | 'moved' | null>(null);
  const [pending, setPending] = React.useState<Pending | null>(null);
  const [canReturn, setCanReturn] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  // Set once this page stay must not move a seat by itself.
  const noAuto = React.useRef(false);
  const attempted = React.useRef(false);
  const checking = React.useRef<string | null>(null);
  const verified = React.useRef<string | null>(null);
  const keptPromotion = React.useRef<string | null>(null);

  const adopt = React.useCallback((moved: { playerID: string; playerCredentials: string; playerName: string; seatVersion: number }) => {
    const seat: MatchCredentials = {
      matchID, playerID: moved.playerID, credential: moved.playerCredentials, playerName: moved.playerName, seatVersion: moved.seatVersion,
    };
    saveCredentials(seat);
    setCredentials(seat);
    setPending(null);
    setDialog(null);
    setCanReturn(false);
    notify(SEAT_BACK_COPY, 'success');
  }, [matchID, setCredentials, notify]);

  const holdBack = React.useCallback(() => {
    noAuto.current = true;
    setDialog(null);
    setPending(null);
    setCanReturn(true);
  }, []);

  /** Look the seat up and move it. `manual`: the member pressed the button, so failures are shown. */
  const run = React.useCallback(async (manual: boolean) => {
    const fail = (reason: SeatCallFailure) => {
      if (!manual) return;
      if (reason !== 'no-seat') holdBack(); // keep the button, so the member can try again
      notify(FAILURE_COPY[reason] ?? GENERIC_FAILURE, 'error');
    };
    const found = await fetchMySeat(matchID);
    if (!found.ok) return fail(found.reason);
    const seat = found.value;
    if (seat.connected) {
      setPending({ seat });
      setDialog('confirm');
      return;
    }
    const moved = await moveSeat(matchID, seat.playerID, seat.seatVersion, false);
    if (moved.ok) return adopt(moved.value);
    if (moved.reason === 'connected') {
      setPending({ seat });
      setDialog('confirm');
    } else if (moved.reason === 'changed') {
      // Another device won the race and may not be connected yet: do not kick it.
      holdBack();
    } else fail(moved.reason);
  }, [matchID, adopt, holdBack, notify]);

  // New device.
  React.useEffect(() => {
    if (!credentialsReady || credentials || !signedIn || !match || noAuto.current || attempted.current) return;
    if (isSeatMovedAway(matchID)) {
      noAuto.current = true;
      setCanReturn(true);
      return;
    }
    attempted.current = true;
    void run(false);
  }, [credentialsReady, credentials, signedIn, match, matchID, run]);

  const showMoved = React.useCallback(() => {
    noAuto.current = true;
    setCanReturn(true);
    setDialog('moved');
  }, []);

  /** This device's seat went elsewhere: remember it first, then drop the credential. */
  const handleMoved = React.useCallback((seat: MatchCredentials) => {
    if (!mayReplace(seat)) return;
    markSeatMovedAway(matchID);
    if (isStored(seat)) clearCredentials(matchID);
    setCredentials(null);
    showMoved();
  }, [matchID, setCredentials, showMoved]);

  /** Called for the saved seat after every room poll. */
  const inspect = React.useCallback(async (room: LobbyMatch, seat: MatchCredentials) => {
    const stored = loadCredentials(matchID);
    if (stored && (stored.playerID !== seat.playerID || stored.credential !== seat.credential)) {
      setCredentials(stored); // another tab took a newer seat
      return;
    }
    if (isSeatMovedAway(matchID)) {
      // Another tab of this browser found the seat gone.
      if (mayReplace(seat)) handleMoved(seat);
      return;
    }
    if (promotedFromSeat(room, seat)) {
      // Either seat may move again later: judge once per pair of versions.
      const versions = ['0', seat.playerID].map((id) =>
        seatVersionOfSlot(room.players.find((player) => player.id === Number(id))));
      const key = [seat.credential, ...versions].join(':');
      if (keptPromotion.current === key || checking.current) return;
      checking.current = seat.credential;
      try {
        const moved = await promotedSeatMoved(room, seat);
        if (moved) handleMoved(seat);
        else if (moved === false) keptPromotion.current = key;
      } finally {
        checking.current = null;
      }
      return;
    }
    const slot = room.players.find((player) => player.id === Number(seat.playerID));
    if (!slot || seatVersionOfSlot(slot) === (seat.seatVersion ?? 0)) return;
    const key = `${seat.credential}:${seatVersionOfSlot(slot)}`;
    if (checking.current === key || verified.current === key) return;
    checking.current = key;
    try {
      const result = await checkSeat(matchID, seat.playerID, seat.credential);
      if (!result.ok) return;
      if (result.value.current) verified.current = key;
      if (!result.value.current) {
        handleMoved(seat);
      } else if (isStored(seat) && result.value.seatVersion !== (seat.seatVersion ?? 0)) {
        const updated = { ...seat, seatVersion: result.value.seatVersion };
        saveCredentials(updated);
        setCredentials(updated);
      }
    } finally {
      checking.current = null;
    }
  }, [matchID, handleMoved, setCredentials]);

  const confirmMove = async () => {
    if (!pending || busy) return;
    setBusy(true);
    try {
      const moved = await moveSeat(matchID, pending.seat.playerID, pending.seat.seatVersion, true);
      if (moved.ok) adopt(moved.value);
      else if (moved.reason === 'changed') holdBack();
      else {
        holdBack();
        notify(FAILURE_COPY[moved.reason] ?? GENERIC_FAILURE, 'error');
      }
    } finally {
      setBusy(false);
    }
  };

  const returnToSeat = () => {
    clearSeatMovedAway(matchID);
    noAuto.current = false;
    attempted.current = true;
    setCanReturn(false);
    run(true).catch(() => {
      holdBack();
      notify(GENERIC_FAILURE, 'error');
    });
  };

  const dialogs = (
    <SeatMoveDialog
      kind={dialog}
      seat={pending?.seat}
      busy={busy}
      onConfirm={() => void confirmMove()}
      onCancel={holdBack}
      onAcknowledge={() => setDialog(null)}
    />
  );
  const returnNote = canReturn && !credentials && dialog === null ? (
    <Note tone="info" data-testid="seat-return-note">
      <span>你正在觀戰。 You are watching.</span>{' '}
      <StickerButton variant="ghost" size="sm" data-testid="seat-return" onClick={returnToSeat}>
        回到座位 · Return to seat
      </StickerButton>
    </Note>
  ) : null;

  return { dialogs, returnNote, inspect, showMoved, handleMoved };
}
