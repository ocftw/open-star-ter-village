import { SESSION_UNAVAILABLE_COPY, useGameMember } from '@/components/members/GameMemberContext';
import { Client, BoardProps } from 'boardgame.io/react';
import { SocketIO, Local } from 'boardgame.io/multiplayer'
import game from '@/game';
import React from 'react';
import { useRouter } from 'next/navigation';
import { Game } from 'boardgame.io';
import { GameState, ProjectSlotState } from '@/game';
import { GameContext } from './GameContextHelpers';
import { GAME_NAME, GAME_SERVER_URL, lobbyClient } from '@/lib/lobbyClient';
import {
  getLobbyErrorMessage, getMatch, getPromotedCredentials, hasHostStarted, hasPendingJoin, hasPlayerName, joinRoom, recoverSeat,
  SeatRecoveryError,
} from '@/app/lobby/actions';
import { usePolling } from '@/lib/usePolling';
import { declineRematch, fetchEndGameUnsaved } from '@/lib/matchPersistence';
import { loadCredentials, saveCredentials, type MatchCredentials } from '@/lib/matchCredentials';
import { useAppDispatch, useAppSelector } from '@/lib/hooks';
import {
  UserActionMoves,
  getAssignedJobName,
  getCurrentAction,
  resetAction,
  setCurrentAction,
  setAssignedJobName,
} from '@/lib/reducers/actionStepSlice';
import { getSelectedJobSlots } from '@/lib/reducers/jobSlotSlice';
import { getSelectedProjectSlots } from '@/lib/reducers/projectSlotSlice';
import { getContributions } from '@/lib/reducers/contributionSlice';
import { getTotalContributionValue } from '@/game/core/ContributionAction';
import { JobSlotsSelector } from '@/game/store/slice/jobSlots';
import { isLiveSlashWildJobCard, isSlashWildJobCard, requiresAssignedJobName } from '@/game/core/slashWildJob';
import { RuleSelector } from '@/game/store/slice/rule';
import { ProfessionPicker, getEligibleTargetJobNames } from './board/professionPicker';
import { Modal, PLAYER_COLORS, StickerButton, Toast } from '@/components/design';
import { ScoreBoardSelector } from '@/game/store/slice/scoreBoard';
import { getPlayerName } from './playerNameMap';
import ExitDialog from './board/ExitDialog';
import GameHeader from './board/GameHeader';
import TutorialDialog from './board/TutorialDialog';
import HandPanel from './board/HandPanel';
import JobMarket from './board/JobMarket';
import ContextAction from './board/ContextAction';
import { StartProjectContext, useStartProject } from './board/useStartProject';
import { RefillFlowProvider } from './board/RefillFlow';
import DiscardPanel from './board/DiscardPanel';
import WaitingForPlayerAlert from './board/WaitingForPlayerAlert';
import GameOverNote from './board/GameOverNote';
import { isFourFreedomsDiscardPending } from './board/fourFreedomsDiscard';
import { getActionAreaView } from './board/actionAreaView';
import ProjectArea, { JoinHint } from './board/ProjectArea';
import { getJoinTargets } from './board/joinTargets';
import MobileActionDock from './board/MobileActionDock';
import { ScorePanel } from './board/SidePanels';
import { useScoreGain } from './useScoreGain';
import { useModalOpen } from './design/Modal';
import { ScoreGainAnnouncer, ScoreGainToast } from './board/ScoreGainPopup';
import type { ScoreFeed } from './board/scoreGain';
import TurnStrip from './board/TurnStrip';
import type { CompletedProject } from './board/completedProjects';
import { createCompletedProjectsClient } from './board/completedProjectsClient';
import GameHistory, { useGameHistory } from './board/GameHistory';
import { useIsMobile } from '@/lib/useIsMobile';
import ProjectCatalogLink from './ProjectCatalogLink';
import RoundStartOverlay from './board/RoundStartOverlay';
import { useRoundStartOverlay } from './board/useRoundStartOverlay';
import { isContributionAction, useContributionFeedback } from './board/useContributionFeedback';
import { MovePendingIndicator, useMovePending } from './board/useMovePending';

/**
 * Desktop height budget: the upper grid gets whatever the viewport leaves after
 * the sticky header and the bottom row's real border-box height, so the hand
 * and market stay on screen while only the projects scroller scrolls. Published
 * as --board-upper-h and re-measured on resize, font load and content changes.
 */
function useUpperTrackHeight(
  shellRef: React.RefObject<HTMLDivElement>,
  bottomRowRef: React.RefObject<HTMLDivElement>,
  isMobile: boolean,
) {
  React.useLayoutEffect(() => {
    const shell = shellRef.current;
    const bottom = bottomRowRef.current;
    if (isMobile || !shell || !bottom) return;
    const header = shell.querySelector('[data-testid="app-header"]');
    const measure = () => {
      const headerHeight = header?.getBoundingClientRect().height ?? 72;
      const upper = window.innerHeight - headerHeight - bottom.getBoundingClientRect().height;
      shell.style.setProperty('--board-header-h', `${headerHeight}px`);
      shell.style.setProperty('--board-upper-h', `${Math.max(240, Math.floor(upper))}px`);
    };
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure);
    observer?.observe(bottom);
    Array.from(bottom.children).forEach((child) => observer?.observe(child));
    if (header) observer?.observe(header);
    window.addEventListener('resize', measure);
    void document.fonts?.ready.then(measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [shellRef, bottomRowRef, isMobile]);
}

const Board = ({ gameContext: boardProps, completedProjects, scoreFeed }: {
  gameContext: GameContext;
  completedProjects: CompletedProject[];
  scoreFeed: ScoreFeed;
}) => {
  const { gameContext, movePending } = useMovePending(boardProps);
  const { G, playerID, ctx, matchData } = gameContext;
  const dispatch = useAppDispatch();
  const currentAction = useAppSelector(getCurrentAction);
  const gameover = ctx.gameover as { winners: string[] } | undefined;
  const roundStart = useRoundStartOverlay(gameContext.matchID, G.table.round, !!gameover, G.table.eventSlot !== null);
  const roundStartOverlay = (
    <RoundStartOverlay event={G.table.eventSlot} round={G.table.round} open={roundStart.open} onClose={roundStart.close} />
  );

  const [showGameOver, setShowGameOver] = React.useState(true);
  // 四大自由: the last player owes a 2-card discard. They get the discard panel instead of
  // the action bar; everyone else, observers included, sees who the round is waiting on.
  // After game over everyone gets the game-over note instead.
  const discardPending = isFourFreedomsDiscardPending(G, ctx);
  const actionAreaView = getActionAreaView(playerID, ctx.currentPlayer, {
    discardPending,
    gameOver: !!gameover,
  });
  const showDiscardPanel = actionAreaView === 'discard';

  const idle = actionAreaView === 'context' && currentAction === null && !gameover;
  // The game-over note replaces ContextAction and its 取消 button, so drop any
  // half-built action rather than leave its cards selectable.
  const hasEnded = gameover !== undefined;
  React.useEffect(() => {
    if (hasEnded) dispatch(resetAction());
  }, [hasEnded, dispatch]);
  const isMobile = useIsMobile();
  // A round's settlement arrives together with the next round's event dialog, or the game-over one.
  const roundStartUndecided = !roundStart.ready && G.table.round > 0 && G.table.eventSlot !== null;
  const modalOpen = useModalOpen();
  const boardCovered = modalOpen || roundStart.open || roundStartUndecided || (!!gameover && showGameOver);
  // Every player's accepted gains, for seated viewers only.
  const scoreGain = useScoreGain({
    resetKey: `${gameContext.matchID}:${playerID ?? 'observer'}:${gameContext.isConnected === false ? 'offline' : 'online'}`,
    feed: scoreFeed,
    playerID,
    held: boardCovered,
  });
  const otherScorer = scoreGain && scoreGain.playerID !== playerID ? getPlayerName(matchData, scoreGain.playerID) : undefined;
  const startActive = actionAreaView === 'context' && currentAction === UserActionMoves.CreateProject;
  const start = useStartProject(gameContext, startActive);
  const startMountRef = React.useRef<HTMLDivElement>(null);
  const history = useGameHistory(gameContext);
  const projectsRef = React.useRef<HTMLDivElement>(null);
  const [contributionMount, setContributionMount] = React.useState<HTMLDivElement | null>(null);
  const contributions = useAppSelector(getContributions);
  const contributionActive = actionAreaView === 'context' && isContributionAction(currentAction);
  const contributionTotal = contributionActive ? getTotalContributionValue(contributions) : 0;
  const contributionMax = contributionActive ? RuleSelector.getMaxContributionValue(G.rules, currentAction) : null;
  const hasPendingContribution = contributionTotal > 0;
  const { record: recordContribution, feedback: contributionFeedback } = useContributionFeedback(gameContext);
  const [capNotice, setCapNotice] = React.useState<number | null>(null);
  const capSequence = React.useRef(0);
  const closeCapNotice = () => setCapNotice(null);
  React.useLayoutEffect(() => setCapNotice(null), [
    currentAction, ctx.turn, ctx.currentPlayer, playerID, gameContext.matchID,
  ]);
  React.useLayoutEffect(() => {
    if (!hasPendingContribution) setCapNotice(null);
  }, [hasPendingContribution]);

  React.useLayoutEffect(() => {
    const projects = projectsRef.current;
    if (!projects || !contributionMount || isMobile) return;
    const measure = () => {
      const height = contributionMount.offsetHeight;
      projects.style.setProperty('--contribution-bar-space', height ? `${height + 16}px` : '0px');
    };
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure);
    observer?.observe(contributionMount);
    return () => {
      observer?.disconnect();
      projects.style.removeProperty('--contribution-bar-space');
    };
  }, [contributionMount, isMobile, hasPendingContribution]);
  const shellRef = React.useRef<HTMLDivElement>(null);
  const bottomRowRef = React.useRef<HTMLDivElement>(null);
  const mobileBoardRef = React.useRef<HTMLDivElement>(null);
  useUpperTrackHeight(shellRef, bottomRowRef, isMobile);
  React.useLayoutEffect(() => {
    if (!isMobile) return;
    const board = mobileBoardRef.current;
    const top = board?.querySelector<HTMLElement>('.m-top');
    if (!board || !top) return;
    const sync = () => board.style.setProperty('--m-top-h', `${top.offsetHeight}px`);
    sync();
    const ro = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(sync);
    ro?.observe(top);
    return () => ro?.disconnect();
  }, [isMobile]);

  // 斜槓青年 target-position picker: during Recruit, only when the selected
  // job card is the player's live wild card (legacy games: a mismatched card while
  // the entitlement is unspent), the selected project's eligible rows become targets.
  const jobSelectionMap = useAppSelector(getSelectedJobSlots);
  const projectSelectionMap = useAppSelector(getSelectedProjectSlots);
  const assignedJobName = useAppSelector(getAssignedJobName);
  const selectedJobId = Object.keys(jobSelectionMap).find((id) => jobSelectionMap[id]);
  const selectedJobCard = selectedJobId
    ? JobSlotsSelector.getJobCardById(G.table.jobSlots, selectedJobId)
    : undefined;
  const professionPickerFor = (slot: ProjectSlotState): ProfessionPicker | undefined => {
    if (currentAction !== UserActionMoves.Recruit) return undefined;
    if (playerID === null || !selectedJobCard || !slot.card) return undefined;
    if (!projectSelectionMap[slot.id]) return undefined;
    const needsProfession = isSlashWildJobCard(selectedJobCard)
      ? playerID === ctx.currentPlayer && isLiveSlashWildJobCard(G, ctx.currentPlayer, selectedJobCard)
      : requiresAssignedJobName(G.rules, playerID, selectedJobCard, Object.keys(slot.card.requirements));
    if (!needsProfession) return undefined;
    return {
      eligibleJobNames: getEligibleTargetJobNames(slot, playerID!),
      selectedJobName: assignedJobName,
      onPick: (jobName) => dispatch(setAssignedJobName(assignedJobName === jobName ? null : jobName)),
    };
  };

  // Join hints: only while this player is recruiting on their own turn.
  const joinTargets = currentAction === UserActionMoves.Recruit && playerID !== null && playerID === ctx.currentPlayer
    ? getJoinTargets(G, playerID, selectedJobId ?? null)
    : null;
  const joinHintFor = (slot: ProjectSlotState): JoinHint | undefined => {
    if (!joinTargets) return undefined;
    const rows = joinTargets[slot.id] ?? [];
    const projectSelected = !!projectSelectionMap[slot.id];
    if (!selectedJobId) {
      const anySelected = Object.values(projectSelectionMap).some(Boolean);
      return !anySelected && rows.length > 0 ? { visualState: 'generalHint' } : undefined;
    }
    if (rows.length === 0) return projectSelected ? undefined : { unavailable: true };
    return { hintJobNames: rows };
  };

  const hand = playerID !== null && <HandPanel gameContext={gameContext} layout={isMobile ? 'strip' : 'rail'} />;
  const jobMarket = <JobMarket gameContext={gameContext} idle={idle} discardActive={showDiscardPanel} mobile={isMobile} />;
  const [dockOpen, setDockOpen] = React.useState(false);
  // Held above the layout swap so rotating a device keeps the header's dialog open.
  const [headerDialog, setHeaderDialog] = React.useState<'rules' | 'leave' | null>(null);
  const headerActions = {
    onOpenRules: () => setHeaderDialog('rules'),
    onLeave: () => setHeaderDialog('leave'),
  };
  // Modal returns focus to the button that opened it; after a swap that button is gone, so use the new one.
  React.useEffect(() => {
    if (!headerDialog) return;
    return () => {
      if (document.activeElement === document.body) {
        document.querySelector<HTMLElement>(`[data-testid="header-${headerDialog}"]`)?.focus();
      }
    };
  }, [headerDialog]);
  React.useEffect(() => setDockOpen(false), [gameContext.matchID, ctx.turn, ctx.currentPlayer, playerID]);
  // Choosing a board action hands the screen back to the cards; 行動 reopens the container (#521).
  React.useEffect(() => {
    if (currentAction && currentAction !== UserActionMoves.CreateProject && currentAction !== UserActionMoves.EndActionTurn) {
      setDockOpen(false);
    }
  }, [currentAction]);

  // Shared between the desktop right column and the mobile stack.
  const actionArea =
    actionAreaView === 'discard' ? (
      <DiscardPanel gameContext={gameContext} />
    ) : actionAreaView === 'context' ? (
      <ContextAction
        gameContext={gameContext}
        startMountRef={isMobile ? undefined : startMountRef}
        startHand={isMobile ? hand : undefined}
        startMarket={isMobile ? jobMarket : undefined}
        contributionMount={contributionMount}
        presentation={isMobile ? 'mobile-sheet' : 'desktop'}
        onContributionSubmit={recordContribution}
        onContributionCancel={closeCapNotice}
      />
    ) : actionAreaView === 'gameover' ? (
      <GameOverNote onShowResults={() => setShowGameOver(true)} />
    ) : (
      <WaitingForPlayerAlert
        playerName={getPlayerName(matchData, ctx.currentPlayer)}
        pendingDiscard={discardPending}
      />
    );

  const contributionNotice = (
    <Toast
      className="contribution-cap-toast"
      open={hasPendingContribution && capNotice !== null}
      resetKey={capNotice ?? undefined}
      tone="alert"
      duration={2000}
      onClose={closeCapNotice}
    >
      <span data-testid="contribution-cap-notice">已達到貢獻值上限</span>
    </Toast>
  );
  const projectsSection = (
    <div className="contribution-stage" data-testid="contribution-stage">
      <ProjectArea
        gameContext={gameContext}
        projectsRef={projectsRef}
        professionPickerFor={professionPickerFor}
        joinHintFor={joinHintFor}
        veiled={startActive}
        contributionMax={contributionMax}
        onContributionCap={() => setCapNotice(++capSequence.current)}
        contributionFeedback={contributionFeedback}
      />
      <div ref={setContributionMount} className="contribution-mount">
        {isMobile && contributionNotice}
      </div>
      {!isMobile && contributionNotice}
    </div>
  );

  const canAct = actionAreaView === 'context';
  const sheetOpen = canAct && dockOpen;
  const endTurn = () => {
    dispatch(setCurrentAction(UserActionMoves.EndActionTurn));
    setDockOpen(true);
  };
  const layout = isMobile ? (
    <div
      ref={mobileBoardRef}
      data-game-board
      data-round-start-ready={roundStart.ready}
      className="m-board"
    >
      <div className="m-top">
        <GameHeader gameContext={gameContext} compact {...headerActions} />
        <TurnStrip gameContext={gameContext} projectsRef={projectsRef} horizontal />
        <ScoreGainToast gain={scoreGain} name={otherScorer} />
      </div>
      <main className="m-scroll" data-testid="mobile-scroll">
        {!canAct && actionArea}
        {projectsSection}
        {!startActive && jobMarket}
        {!startActive && hand}
      </main>
      <MobileActionDock
        open={sheetOpen}
        disabled={!canAct}
        onToggleAction={() => {
          setDockOpen((open) => !open);
        }}
        // Folding (toggle or Escape) is presentation only; START picks survive.
        onClose={() => setDockOpen(false)}
        onEndTurn={endTurn}
        sheet={canAct ? actionArea : null}
      />

      <MovePendingIndicator visible={movePending} />
      <GameOverDialog gameContext={gameContext} open={!!gameover && showGameOver} onClose={() => setShowGameOver(false)} />
      {roundStartOverlay}
    </div>
  ) : (
    <div
      data-game-board
      data-round-start-ready={roundStart.ready}
      ref={shellRef}
      className="board-desktop"
      style={{
        minHeight: '100dvh',
        display: 'flex',
        flexDirection: 'column',
        background: 'var(--paper)',
        backgroundImage: 'radial-gradient(circle at 1px 1px, rgba(42,36,34,0.06) 1px, transparent 0)',
        backgroundSize: '22px 22px',
      }}
    >
      <GameHeader gameContext={gameContext} {...headerActions} />

      <div
        className="board-upper"
        style={{
          display: 'grid',
          gridTemplateColumns: '250px minmax(0, 1fr) 76px 231px',
          position: 'relative',
          gap: 16,
          padding: 16,
          alignItems: 'start',
        }}
      >
        {/* LEFT — ranking and history */}
        <div className="board-col board-col--left">
          <ScorePanel gameContext={gameContext} gain={scoreGain} />
          <GameHistory entries={history} matchData={matchData} />
        </div>

        {/* CENTER — notices + projects */}
        <div className="board-col board-col--center">
          {actionAreaView !== 'context' && actionArea}
          <div ref={startMountRef} className="start-project-mount" />
          {projectsSection}
        </div>

        <TurnStrip gameContext={gameContext} projectsRef={projectsRef} completedProjects={completedProjects} />

        {/* RIGHT — action panel */}
        <div className="board-col board-col--right">
          {actionAreaView === 'context' && actionArea}
        </div>
        {roundStartOverlay}
      </div>

      {/* BOTTOM — hand (players only) beside the job market */}
      <div
        ref={bottomRowRef}
        data-testid="board-bottom-row"
        className={`board-bottom-row${playerID === null ? ' board-bottom-row--observer' : ''}`}
      >
        {hand}
        <div className="board-bottom-row__market">{jobMarket}</div>
      </div>

      <MovePendingIndicator visible={movePending} />
      <GameOverDialog gameContext={gameContext} open={!!gameover && showGameOver} onClose={() => setShowGameOver(false)} />
    </div>
  );
  return (
    <RefillFlowProvider gameContext={gameContext}>
      <ScoreGainAnnouncer gain={scoreGain} name={otherScorer} />
      <StartProjectContext.Provider value={start}>{layout}</StartProjectContext.Provider>
      <TutorialDialog open={headerDialog === 'rules'} onClose={() => setHeaderDialog(null)} variant={isMobile ? 'mobile' : 'desktop'} />
      {/* Mounted lazily: ExitDialog uses the app router, which only exists
          once the user can actually open it. */}
      {headerDialog === 'leave' && <ExitDialog open onClose={() => setHeaderDialog(null)} matchID={gameContext.matchID} />}
    </RefillFlowProvider>
  );
};

// Offline dev games run on Local(), where boardgame.io still reports
// isMultiplayer; observers following the next room (#373) need the lobby server.
const LocalGameContext = React.createContext(false);

// playAgain publishes nextMatchID before its caller has taken a seat, and the
// opener can leave again; the next room only counts as open for observers
// (#373) once its host seat is held — an empty room reads as abandoned. A
// started room with a vacated seat was terminated (#420); a deleted one is gone.
async function isNextRoomOpen(matchID: string): Promise<boolean> {
  try {
    const match = await getMatch(matchID);
    const hostSeated = match.players.some(player => player.id === 0 && hasPlayerName(player));
    const terminated = !match.gameover && hasHostStarted(match) && match.players.some(player => !hasPlayerName(player));
    return hostSeated && !terminated;
  } catch {
    return false;
  }
}

export function GameOverDialog({
  gameContext,
  open,
  onClose,
}: {
  gameContext: GameContext;
  open: boolean;
  onClose: () => void;
}) {
  const { G, ctx, matchData, matchID, isMultiplayer, playerID } = gameContext;
  const gameover = ctx.gameover as { winners: string[] } | undefined;
  const router = useRouter();

  // 再玩一次 (#419): playAgain keeps everyone who clicks in the same next
  // match. Credentials come from the per-match localStorage entry (the board
  // props do not expose them), read client-side only.
  const [savedCredentials, setSavedCredentials] = React.useState<MatchCredentials | null>(null);
  const [isRematching, setIsRematching] = React.useState(false);
  const [rematchError, setRematchError] = React.useState<string | null>(null);
  const [nextMatchID, setNextMatchID] = React.useState<string | null>(null);
  const [dismissedInvitation, setDismissedInvitation] = React.useState<string | null>(null);
  const hasFinished = gameover !== undefined;
  // Observers (#373) cannot playAgain without a seat. 繼續觀戰 arms a move
  // into the next room as a spectator as soon as a player opens it; once it
  // is open the button becomes 加入觀戰. Seats are picked in that room.
  const isLocalGame = React.useContext(LocalGameContext);
  const isObserver = isMultiplayer && !isLocalGame && playerID === null;
  // Kept per tab in sessionStorage so a remount or refresh stays armed.
  const keepWatchingKey = `open-star-ter-village.keep-watching.${matchID}`;
  const [keepWatching, setKeepWatching] = React.useState(false);
  React.useEffect(() => {
    setSavedCredentials(isMultiplayer && hasFinished ? loadCredentials(matchID) : null);
    setNextMatchID(null);
    setDismissedInvitation(null);
    setRematchError(null);
  }, [isMultiplayer, matchID, hasFinished]);
  React.useEffect(() => {
    setKeepWatching(sessionStorage.getItem(keepWatchingKey) === 'true');
  }, [keepWatchingKey]);

  // playAgain persists this on the completed match, so peers recover the
  // invitation after refresh/reconnect even if they closed the result dialog.
  usePolling(async () => {
    const metadata = await getMatch(matchID);
    let invitation = metadata.nextMatchID ?? null;
    if (invitation && isObserver && !(await isNextRoomOpen(invitation))) invitation = null;
    if (invitation !== nextMatchID) setNextMatchID(invitation);
  }, 3_000, isMultiplayer && hasFinished && (savedCredentials !== null || isObserver));
  const invitationVisible = nextMatchID !== null && dismissedInvitation !== nextMatchID;

  // #445: a member-hosted table whose final state could not be saved (after
  // the end-game write and its retry) shows a warning to every seat and
  // observer. The server keeps retrying; the warning clears once it lands.
  // Polled from the game server, outside G, so it never affects gameplay.
  const [endGameUnsaved, setEndGameUnsaved] = React.useState(false);
  React.useEffect(() => setEndGameUnsaved(false), [matchID]);
  usePolling(async () => {
    setEndGameUnsaved(await fetchEndGameUnsaved(matchID));
  }, 3_000, isMultiplayer && !isLocalGame && hasFinished);
  React.useEffect(() => {
    if (!isObserver || !keepWatching || !nextMatchID) return;
    sessionStorage.removeItem(keepWatchingKey);
    router.push(`/game/${nextMatchID}`);
  }, [isObserver, keepWatching, keepWatchingKey, nextMatchID, router]);
  const handleClose = () => {
    setDismissedInvitation(nextMatchID);
    onClose();
  };

  const { nickname, sessionUnavailable } = useGameMember();

  const handlePlayAgain = async () => {
    if (!savedCredentials) return;
    // Rejoining as a guest would drop a signed-in player's member link.
    if (sessionUnavailable) {
      setRematchError(SESSION_UNAVAILABLE_COPY);
      return;
    }
    setIsRematching(true);
    setRematchError(null);
    try {
      const { nextMatchID } = await lobbyClient.playAgain(GAME_NAME, matchID, {
        playerID: savedCredentials.playerID,
        credentials: savedCredentials.credential,
      });
      const playerName = savedCredentials.playerName ?? getPlayerName(matchData, savedCredentials.playerID);
      const existingCredentials = loadCredentials(nextMatchID);
      const nextMatch = await getMatch(nextMatchID);
      const promoted = existingCredentials && await getPromotedCredentials(nextMatch, existingCredentials);
      const existingSeat = existingCredentials && nextMatch.players.find(
        player => String(player.id) === existingCredentials.playerID && player.name === playerName,
      );
      if (promoted) {
        saveCredentials(promoted);
      } else if (!existingSeat) {
        // Rejoin the same seat (#445 DB-P4); the server keeps seat 0 for the original host.
        const rematchProof = savedCredentials.playerID === '0' ? savedCredentials.credential : undefined;
        let joined: MatchCredentials | undefined;
        // A retry after a lost response: the join may have committed at a
        // different seat than it asked for (after a host decline the next
        // joiner takes the host seat), which a plain join replay refuses.
        // Recover that seat first; only a definitive "no join" (the pending
        // request is dropped) falls through to a fresh join, any other
        // failure keeps the request and surfaces the error.
        if (nickname && hasPendingJoin(nextMatchID, savedCredentials.playerID)) {
          try {
            joined = await recoverSeat(nextMatchID, savedCredentials.playerID);
          } catch (error) {
            if (!(error instanceof SeatRecoveryError && error.reason === 'no-join')) throw error;
          }
        }
        joined ??= await (nickname
          ? joinRoom(nextMatchID, playerName, savedCredentials.playerID, rematchProof, true)
          : joinRoom(nextMatchID, playerName, savedCredentials.playerID, rematchProof));
        saveCredentials(joined);
      }
      router.push(`/game/${nextMatchID}`);
    } catch (error) {
      setRematchError(getLobbyErrorMessage(error, '無法開新的一局，請稍後再試。 · Could not start the next game.'));
      setIsRematching(false);
    }
  };

  const handleObserverWatch = async () => {
    if (nextMatchID) {
      // The room may have closed since the last poll.
      if (await isNextRoomOpen(nextMatchID)) router.push(`/game/${nextMatchID}`);
      else setNextMatchID(null);
    } else {
      if (keepWatching) sessionStorage.removeItem(keepWatchingKey);
      else sessionStorage.setItem(keepWatchingKey, 'true');
      setKeepWatching(!keepWatching);
    }
  };
  const waitingForNextRoom = keepWatching && !nextMatchID;

  return (
    <Modal open={open || invitationVisible} onClose={handleClose} ariaLabel="遊戲結束" width="min(440px, 100%)">
      {gameover && (
        <div>
          {endGameUnsaved && (
            <div
              role="alert"
              data-testid="endgame-persist-warning"
              style={{
                display: 'flex',
                gap: 10,
                alignItems: 'flex-start',
                background: 'var(--orange-soft)',
                border: '2px solid var(--orange)',
                borderRadius: 12,
                padding: '10px 12px',
                marginBottom: 14,
                overflowWrap: 'anywhere',
              }}
            >
              <span aria-hidden="true" style={{ color: 'var(--orange-deep)', fontWeight: 900 }}>⚠</span>
              <div style={{ minWidth: 0 }}>
                <strong style={{ display: 'block', color: 'var(--orange-deep)', fontSize: 14 }}>
                  對局結果未能儲存。遊戲已結束，但這次紀錄可能無法在伺服器重啟後恢復。
                </strong>
                <div style={{ marginTop: 2, fontSize: 12, color: 'var(--ink-soft)' }}>
                  The end-game result could not be saved. The game has ended, but this record may not survive a server restart.
                </div>
              </div>
            </div>
          )}
          {invitationVisible && (
            <div role="status" data-testid="rematch-invitation" style={{ background: 'var(--teal-soft)', borderRadius: 12, padding: 12, marginBottom: 14 }}>
              <strong>{isObserver ? '下一局房間已開好，可以加入觀戰了！' : '下一局已開好，一起再玩一局吧！'}</strong>
              <div className="en-cap">{isObserver ? 'The next room is open — you can watch it' : 'The next game is ready — join your group'}</div>
            </div>
          )}
          <div style={{ textAlign: 'center' }}>
              <div style={{ fontSize: 40 }}>🏆</div>
              <h2 style={{ fontWeight: 900, fontSize: 22, color: 'var(--ink)' }}>遊戲結束</h2>
              <div className="en-cap" style={{ marginTop: 2 }}>
                Game over
              </div>
              <div style={{ marginTop: 8, fontWeight: 700, color: 'var(--ink-soft)' }}>
                {gameover.winners.length > 1
                  ? `平手：${gameover.winners.map((id) => getPlayerName(matchData, id)).join('、')}`
                  : `${getPlayerName(matchData, gameover.winners[0])} 獲勝！`}
              </div>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 18 }}>
              {Object.entries(ScoreBoardSelector.getAllPlayerPoints(G.table.scoreBoard))
                .sort(([, a], [, b]) => b - a)
                .map(([id, points]) => {
                  const winner = gameover.winners.includes(id);
                  return (
                    <div
                      key={id}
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
                        {getPlayerName(matchData, id)[0]}
                      </span>
                      <span style={{ fontWeight: 700, flex: 1 }}>{getPlayerName(matchData, id)}</span>
                      <strong style={{ fontFamily: 'var(--font-en)' }}>{points} VP</strong>
                    </div>
                  );
                })}
            </div>
            {rematchError && (
              <div
                role="alert"
                style={{ marginTop: 14, fontSize: 12, fontWeight: 700, color: 'var(--orange-deep)' }}
              >
                ⚠ {rematchError}
              </div>
            )}
            <div style={{ display: 'flex', gap: 10, marginTop: 18 }}>
              {savedCredentials && (
                <StickerButton
                  onClick={() => void handlePlayAgain()}
                  disabled={isRematching}
                  style={{ flex: 1 }}
                  data-testid="play-again"
                >
                  {isRematching ? '加入中…' : nextMatchID ? '加入下一局' : '再玩一次'} <span className="tag-en" style={{ color: 'rgba(255,255,255,0.85)' }}>{nextMatchID ? 'Join next game' : 'Play again'}</span>
                </StickerButton>
              )}
              {isObserver && (
                <StickerButton
                  onClick={() => void handleObserverWatch()}
                  aria-pressed={nextMatchID ? undefined : keepWatching}
                  className={waitingForNextRoom ? 'armed' : undefined}
                  style={{ flex: 1 }}
                  data-testid="observer-watch"
                >
                  {nextMatchID ? (
                    <>加入觀戰 <span className="tag-en" style={{ color: 'rgba(255,255,255,0.85)' }}>Watch next</span></>
                  ) : (
                    <>繼續觀戰 <span className="tag-en" style={{ color: 'rgba(255,255,255,0.85)' }}>Watch on</span></>
                  )}
                </StickerButton>
              )}
              <StickerButton
                variant="ghost"
                onClick={() => {
                  // Leaving for the lobby drops 繼續觀戰 so Back cannot pull the observer onward.
                  sessionStorage.removeItem(keepWatchingKey);
                  // The host leaving declines the rematch: the first player to
                  // join the next room becomes its host (#445 DB-P4).
                  if (savedCredentials?.playerID === '0' && !isLocalGame) {
                    void declineRematch(matchID, savedCredentials.playerID, savedCredentials.credential).catch(() => undefined);
                  }
                  router.push('/lobby');
                }}
                disabled={isRematching}
                style={{ flex: 1 }}
              >
                回大廳 <span className="tag-en">Lobby</span>
              </StickerButton>
            </div>
            {waitingForNextRoom && (
              <div
                role="status"
                data-testid="observer-waiting"
                style={{ marginTop: 10, textAlign: 'center', fontSize: 13, fontWeight: 700, color: 'var(--ink-soft)' }}
              >
                ⏳ 等待玩家開啟下一局房間
                <div className="en-cap">Waiting for a player to open the next room</div>
              </div>
            )}
            <StickerButton variant="ghost" size="sm" onClick={handleClose} style={{ width: '100%', marginTop: 10 }}>
              關閉，查看最終盤面 · Close and inspect the board
            </StickerButton>
            <ProjectCatalogLink
              placement="game_over"
              className="btn-sticker ghost sm"
              style={{ display: 'block', width: '100%', marginTop: 10, textAlign: 'center' }}
            >
              探索專案卡 · Explore project cards
            </ProjectCatalogLink>
          </div>
        )}
    </Modal>
  );
}

type OwnProps = {
  isLocal: boolean;
  credentials?: string;
  numPlayers?: number;
  /** Optional game config override. Must be a stable reference — all instances sharing
   *  a matchID should pass the SAME object so boardgame.io's LocalMaster is shared. */
  gameConfig?: Game<GameState>;
}

type Props = OwnProps & React.ComponentProps<ReturnType<typeof Client>>;

const Boardgame: React.FC<Props> = ({ isLocal, gameConfig, numPlayers, ...props }) => {
  // Memoize so Client() is called once per mount, not every render.
  // Creating a new class from Client() on every render causes React to see a new component
  // type, unmounting and remounting — which resets the game state.
  const BoardgameComponent = React.useMemo(() => {
    const archive = createCompletedProjectsClient(isLocal ? Local() : SocketIO({ server: GAME_SERVER_URL }));
    const resolvedNumPlayers = isLocal ? (numPlayers ?? 4) : numPlayers;
    return Client({
      game: gameConfig ?? game,
      // The board receives playerView output, while the factory is typed from the server game config.
      board: (props: BoardProps<GameState>) => (
        <Board
          gameContext={props as GameContext}
          completedProjects={archive.entriesFor(props.matchID)}
          scoreFeed={archive.scoreFeedFor(props.matchID)}
        />
      ),
      multiplayer: archive.multiplayer,
      enhancer: archive.enhancer,
      numPlayers: resolvedNumPlayers,
      debug: false,
    });
  }, [isLocal, gameConfig, numPlayers]);

  return (
    <LocalGameContext.Provider value={isLocal}>
      <BoardgameComponent {...props} />
    </LocalGameContext.Provider>
  );
}

export default Boardgame;
