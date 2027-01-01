'use client';

import React from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Alert, Snackbar } from '@mui/material';
import { PaperCard, StickerButton } from '@/components/design';
import Field from '@/components/lobby/Field';
import LobbyNav from '@/components/lobby/LobbyNav';
import MatchRow from '@/components/lobby/MatchRow';
import Note from '@/components/lobby/Note';
import Segmented from '@/components/lobby/Segmented';
import { loadCredentials, saveCredentials } from '@/lib/matchCredentials';
import { useLobbyUpdates } from '@/lib/useLobbyUpdates';
import { useSnackbar } from '@/lib/useSnackbar';
import { memberEntry } from '@/lib/memberCallback';
import { PLAYER_NAME_STORAGE_KEY, isValidPlayerName } from '@/lib/playerName';
import GameIntentTracker from '@/components/GameIntentTracker';
import { SESSION_UNAVAILABLE_COPY } from '@/components/members/GameMemberContext';
import OngoingGames, { type OngoingGame } from '@/components/members/OngoingGames';
import type { MemberNotice } from '@/components/lobby/LobbyNav';
import {
  createRoom,
  CreatedRoomJoinError,
  forgetPendingJoin,
  getLobbyErrorMessage,
  hasPendingJoin,
  isMatchNotFoundError,
  joinPublicMatch,
  LobbyError,
  listPublicMatches,
  type VisibleMatch,
} from './actions';

const PENDING_CREATE = 'open-star-ter-village.create-intent';
const PLAYER_COUNT_OPTIONS = [2, 3, 4] as const;

function CardHeading({
  icon,
  iconBackground,
  zh,
  en,
}: {
  icon: string;
  iconBackground: string;
  zh: string;
  en: string;
}) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
      <div
        aria-hidden
        style={{
          width: 36,
          height: 36,
          borderRadius: 12,
          background: iconBackground,
          color: 'white',
          display: 'grid',
          placeItems: 'center',
          border: '2px solid var(--ink)',
          boxShadow: '0 2px 0 var(--ink)',
          fontSize: 20,
          fontWeight: 800,
          flexShrink: 0,
        }}
      >
        {icon}
      </div>
      <h2 style={{ display: 'flex', flexDirection: 'column', gap: 2, fontSize: 16, fontWeight: 800 }}>
        {zh} <span className="en-cap">{en}</span>
      </h2>
    </div>
  );
}


export default function Lobby({
  memberAvailable, memberNotice = 'unavailable', nickname, signOut, destination = '/lobby', pendingRoom,
  sessionUnavailable = false, ongoingGames,
}: {
  memberAvailable: boolean;
  memberNotice?: MemberNotice;
  nickname?: string;
  signOut: () => Promise<void>;
  destination?: string;
  pendingRoom?: string;
  /** The sign-in cookie's session could not be read (database asleep): create and join wait. */
  sessionUnavailable?: boolean;
  /** The signed-in member's saved seats; `null` when they could not be read, undefined when signed out. */
  ongoingGames?: OngoingGame[] | null;
}) {
  const router = useRouter();
  const [playerName, setPlayerName] = React.useState(nickname ?? '');
  const [numPlayers, setNumPlayers] = React.useState<number>(4);
  const [matches, setMatches] = React.useState<VisibleMatch[]>([]);
  const [mySeatMatchIDs, setMySeatMatchIDs] = React.useState<Record<string, boolean>>({});
  const [loadError, setLoadError] = React.useState(false);
  const [isLoading, setIsLoading] = React.useState(true);
  const [isCreating, setIsCreating] = React.useState(false);
  const [createError, setCreateError] = React.useState('');
  const [showNameError, setShowNameError] = React.useState(false);
  const createdMatch = React.useRef<string>();
  const createPending = React.useRef(false);
  const [isRefreshing, setIsRefreshing] = React.useState(false);
  const [joiningMatchID, setJoiningMatchID] = React.useState<string | null>(null);
  const fetchSequence = React.useRef(0);
  const hasSuccessfulFetch = React.useRef(false);
  const { snackbar, showSnackbar, closeSnackbar } = useSnackbar();

  const trimmedPlayerName = playerName.trim();
  const playerNameIsValid = isValidPlayerName(playerName);

  const fetchMatches = React.useCallback(async (silent = false): Promise<boolean> => {
    const requestSequence = ++fetchSequence.current;
    try {
      const nextMatches = await listPublicMatches();
      if (requestSequence !== fetchSequence.current) return false;
      hasSuccessfulFetch.current = true;
      setMatches(nextMatches);
      // Rooms this browser still holds a seat credential for get 回到桌子
      // instead of Join (#421). Validity is re-checked by the room page —
      // never inferred from display names.
      setMySeatMatchIDs(
        Object.fromEntries(
          nextMatches
            .filter(({ match }) => loadCredentials(match.matchID) !== null)
            .map(({ match }) => [match.matchID, true]),
        ),
      );
      setLoadError(false);
      return true;
    } catch (error) {
      // Keep reporting the initial load failure even if a newer SSE retry has
      // already started. Once any request succeeds, ignore failures from older
      // requests so they cannot obscure the current room list.
      if (!hasSuccessfulFetch.current || (requestSequence === fetchSequence.current && !silent)) {
        setLoadError(true);
        showSnackbar(getLobbyErrorMessage(error, 'Unable to load matches.'), 'error');
      }
      return false;
    } finally {
      if (requestSequence === fetchSequence.current) setIsLoading(false);
    }
  }, [showSnackbar]);

  React.useEffect(() => {
    const storedPlayerName = localStorage.getItem(PLAYER_NAME_STORAGE_KEY);
    if (!nickname && storedPlayerName) setPlayerName(storedPlayerName);
    if (destination === '/lobby?intent=create') {
      const count = Number(sessionStorage.getItem(PENDING_CREATE));
      if (count === 2 || count === 3 || count === 4) setNumPlayers(count);
      const savedName = sessionStorage.getItem(`${PENDING_CREATE}.name`);
      if (savedName) setPlayerName(savedName);
    }
  }, [destination, nickname]);

  React.useEffect(() => {
    if (!pendingRoom || isLoading) return;
    document.getElementById(`join-${pendingRoom}`)?.focus();
  }, [isLoading, pendingRoom]);

  React.useEffect(() => {
    void fetchMatches();
  }, [fetchMatches]);

  useLobbyUpdates(React.useCallback(() => fetchMatches(true), [fetchMatches]));

  const handlePlayerNameChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const nextValue = event.target.value;
    setPlayerName(nextValue);
    localStorage.setItem(PLAYER_NAME_STORAGE_KEY, nextValue);
  };

  const handleRefreshMatches = async () => {
    setIsRefreshing(true);

    try {
      await fetchMatches();
    } finally {
      setIsRefreshing(false);
    }
  };

  const handleCreateMatch = async () => {
    if (sessionUnavailable) return;
    const retrying = nickname && createdMatch.current && hasPendingJoin(createdMatch.current, '0');
    if (!retrying && !playerNameIsValid) {
      setShowNameError(true);
      return;
    }
    if (createPending.current) return;
    createPending.current = true;
    setIsCreating(true);
    setCreateError('');

    try {
      const credentials = await createRoom(trimmedPlayerName, numPlayers, Boolean(nickname), createdMatch.current);
      saveCredentials(credentials);
      sessionStorage.removeItem(PENDING_CREATE);
      sessionStorage.removeItem(`${PENDING_CREATE}.name`);
      router.push(`/game/${credentials.matchID}`);
    } catch (error) {
      if (error instanceof CreatedRoomJoinError) createdMatch.current = error.matchID;
      else if (isMatchNotFoundError(error)) createdMatch.current = undefined;
      setCreateError(getLobbyErrorMessage(error, '無法建立房間，請再試一次 · Could not create the room. Try again.'));
      createPending.current = false;
      setIsCreating(false);
    }
  };

  // A host-seat join that committed but lost its response leaves the room
  // half-made: a guest has no replay ID, so retrying it only gets 409s (and a
  // member's replay can be refused too). Let the player drop that room and
  // start a fresh one. The abandoned room is left as it is; its seat holder
  // never connects to it.
  const handleAbandonCreate = () => {
    if (createdMatch.current) forgetPendingJoin(createdMatch.current, '0');
    createdMatch.current = undefined;
    setCreateError('');
  };

  const handleJoinMatch = async (matchID: string) => {
    if (sessionUnavailable) {
      showSnackbar(SESSION_UNAVAILABLE_COPY, 'error');
      return;
    }
    if (!playerNameIsValid && !(nickname && hasPendingJoin(matchID))) {
      setShowNameError(true);
      document.getElementById('lobby-player-name')?.focus();
      return;
    }

    const existing = loadCredentials(matchID);
    if (existing) {
      router.push(`/game/${matchID}`);
      return;
    }

    setJoiningMatchID(matchID);

    try {
      saveCredentials(await joinPublicMatch(matchID, trimmedPlayerName, Boolean(nickname)));
      router.push(`/game/${matchID}`);
    } catch (error) {
      if (error instanceof LobbyError && error.code === 'MATCH_FULL') {
        showSnackbar('This match is already full.', 'info');
        await fetchMatches();
        return;
      }

      showSnackbar(getLobbyErrorMessage(error, 'Unable to join that match.'), 'error');
      await fetchMatches();
    } finally {
      setJoiningMatchID(null);
    }
  };

  return (
    <main style={{ minHeight: '100vh' }}>
      <GameIntentTracker />
      <LobbyNav member={{ available: memberAvailable, notice: memberNotice, nickname, signOut, signInHref: memberEntry('/sign-in', destination) }} />
      <div className="page-pad">
        <h1 style={{ display: 'flex', flexDirection: 'column', gap: 2, fontSize: 22, fontWeight: 800, marginBottom: 28 }}>
          開始一場遊戲 <span className="en-cap">Start a session</span>
        </h1>

        {ongoingGames !== undefined && <OngoingGames games={ongoingGames ?? undefined} />}

        <div className="grid-2col">
          {/* Create room */}
          <PaperCard padding={28} data-testid="create-room-card">
            <CardHeading icon="＋" iconBackground="var(--orange)" zh="開新房間" en="Create room" />
            <p style={{ fontSize: 13, color: 'var(--ink-soft)', lineHeight: 1.5, marginTop: 10 }}>
              當村長，邀請朋友加入，人到齊後開始遊戲。
              <br />
              <span className="en-cap">Host a match for 2 to 4 players.</span>
            </p>

            <div style={{ marginTop: 20, display: 'flex', flexDirection: 'column', gap: 14 }}>
              {sessionUnavailable && (
                <Note tone="error" data-testid="session-unavailable">
                  {SESSION_UNAVAILABLE_COPY}
                </Note>
              )}
              {memberAvailable && !nickname && (
                <Note>
                  登入後，伺服器重啟也能接續這場遊戲。 Sign in to keep this game safe if the server restarts.
                  {' '}<Link
                    href={memberEntry('/sign-in', '/lobby?intent=create')}
                    onClick={() => {
                      sessionStorage.setItem(PENDING_CREATE, String(numPlayers));
                      sessionStorage.setItem(`${PENDING_CREATE}.name`, playerName);
                    }}
                  >登入後開房 · Sign in to create</Link>
                </Note>
              )}
              <Field
                label="玩家名稱 · Player name"
                placeholder="你的暱稱"
                value={playerName}
                onChange={handlePlayerNameChange}
                id="lobby-player-name"
                disabled={isCreating}
                error={(showNameError || playerName.length > 0) && !playerNameIsValid}
                helper={(showNameError || playerName.length > 0) && !playerNameIsValid
                  ? '請輸入 1 到 20 個字的玩家名稱 · Enter a player name between 1 and 20 characters.'
                  : '1 到 20 個字 · Use 1 to 20 visible characters.'}
              />
              <Segmented
                label="玩家人數 · Players"
                options={PLAYER_COUNT_OPTIONS}
                value={numPlayers as (typeof PLAYER_COUNT_OPTIONS)[number]}
                onChange={(count) => setNumPlayers(count)}
                disabled={isCreating || Boolean(createdMatch.current)}
              />
            </div>
            {createError && <p role="alert" className="member-error">{createError}</p>}
            <StickerButton
              onClick={() => void handleCreateMatch()}
              disabled={isCreating || sessionUnavailable}
              style={{ marginTop: 22, width: '100%' }}
            >
              {isCreating ? '建立中… · Creating' : createError ? '重試建立房間 · Retry create' : '建立房間 · Create'}
            </StickerButton>
            {createError && createdMatch.current && !isCreating && (
              <StickerButton
                variant="ghost"
                size="sm"
                data-testid="create-fresh-room"
                onClick={handleAbandonCreate}
                style={{ marginTop: 10, width: '100%' }}
              >
                改開新房間 · Start a new room instead
              </StickerButton>
            )}
          </PaperCard>

          {/* Open lobbies */}
          <PaperCard padding={28} data-testid="open-lobbies-card">
            <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12 }}>
              <CardHeading icon="→" iconBackground="var(--teal)" zh="加入房間" en="Open lobbies" />
              <StickerButton
                variant="ghost"
                size="sm"
                onClick={() => void handleRefreshMatches()}
                disabled={isRefreshing || isCreating}
              >
                {isRefreshing ? '更新中…' : '重新整理 · Refresh'}
              </StickerButton>
            </div>
            <p style={{ fontSize: 13, color: 'var(--ink-soft)', lineHeight: 1.5, marginTop: 10 }}>
              從清單裡選一個公開房間加入。
              <br />
              <span className="en-cap">Pick a public room from the list.</span>
            </p>

            <div className="dotted" style={{ margin: '18px 0' }} />

            {pendingRoom && !isLoading && !matches.some(({ match }) => match.matchID === pendingRoom) && (
              <Note tone="info">原本的房間已不在清單上 · The room you selected is no longer listed.</Note>
            )}
            {isLoading ? (
              <div style={{ fontSize: 13, color: 'var(--ink-mute)' }}>載入中… Loading matches…</div>
            ) : loadError ? (
              <Note tone="error">Unable to load matches. Check your connection and try refreshing.</Note>
            ) : matches.length === 0 ? (
              <Note tone="info">
                目前沒有等待中的公開房間，開一間吧！ No public matches are waiting right now — create
                one to get started.
              </Note>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8, maxHeight: 320, overflow: 'auto' }}>
                {matches.map(({ match, seatsFilled, totalSeats, status }) => (
                  <MatchRow
                    key={match.matchID}
                    match={match}
                    seatsFilled={seatsFilled}
                    totalSeats={totalSeats}
                    status={status}
                    hasSeat={Boolean(mySeatMatchIDs[match.matchID])}
                    retrying={Boolean(nickname && hasPendingJoin(match.matchID))}
                    joining={joiningMatchID === match.matchID}
                    busy={joiningMatchID !== null || isCreating}
                    signInHref={memberAvailable && !nickname
                      ? memberEntry('/sign-in', `/lobby?intent=join&room=${encodeURIComponent(match.matchID)}`)
                      : undefined}
                    onJoin={() => void handleJoinMatch(match.matchID)}
                    onOpen={() => router.push(`/game/${match.matchID}`)}
                  />
                ))}
              </div>
            )}
          </PaperCard>
        </div>
      </div>

      <Snackbar
        open={snackbar.open}
        autoHideDuration={5000}
        onClose={closeSnackbar}
      >
        <Alert severity={snackbar.severity} onClose={closeSnackbar}>
          {snackbar.message}
        </Alert>
      </Snackbar>
    </main>
  );
}
