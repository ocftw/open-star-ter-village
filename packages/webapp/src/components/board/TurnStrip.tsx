import React from 'react';
import { GameContext } from '@/components/GameContextHelpers';
import { DoubleChevron, IconButton } from '@/components/design';
import TurnQueue from './TurnQueue';
import EventButton from './EventButton';
import CompletedProjects from './CompletedProjects';
import { PlayersSelector } from '@/game/store/slice/players';
import { RuleSelector } from '@/game/store/slice/rule';
import { getPlayerName } from '@/components/playerNameMap';
import type { CompletedProject } from './completedProjects';

// Scroll offsets and layout bounds can round to different CSS pixels.
const SCROLL_TOLERANCE = 2;

/**
 * Mobile AP meter: always the current turn player's public balance (seated
 * waiting viewers and observers included). Dots are decorative; the exact
 * balance lives in the accessible label.
 */
function ActionPointMeter({ gameContext }: { gameContext: GameContext }) {
  const { G, ctx, matchData } = gameContext;
  const apPlayerID = ctx?.currentPlayer;
  const known = apPlayerID !== undefined && !!G.players?.[apPlayerID]?.token;
  const actionTokens = known ? PlayersSelector.getNumActionTokens(G.players, apPlayerID) : 0;
  const name = known ? getPlayerName(matchData, apPlayerID) : '';
  const [announcement, setAnnouncement] = React.useState('');
  const previous = React.useRef<{ player?: string; tokens: number }>({ player: apPlayerID, tokens: actionTokens });
  React.useEffect(() => {
    const before = previous.current;
    previous.current = { player: apPlayerID, tokens: actionTokens };
    // Announce every accepted change shown in the strip, including a turn handoff
    // that lands on a new player's public balance. The live region sits beside
    // the labelled meter so it is not flattened into role="img".
    if (before.player !== apPlayerID || before.tokens !== actionTokens) {
      setAnnouncement(known ? `${name} 剩餘 ${actionTokens} AP` : '');
    }
  }, [apPlayerID, actionTokens, name, known]);
  if (!known) return null;
  const total = Math.max(actionTokens, RuleSelector.getPlayerMaxActionTokens(G.rules));
  return (
    <div
      className="turn-ap"
      data-testid="turn-ap"
      data-ap={actionTokens}
      data-ap-player={apPlayerID}
    >
      <span className="turn-ap__meter" role="img" aria-label={`${name} 剩餘 ${actionTokens} AP`}>
        <span className="turn-ap__label" aria-hidden="true">AP</span>
        <span className="turn-ap__dots" aria-hidden="true">
          {Array.from({ length: total }, (_, i) => (
            <span key={i} className="turn-ap__dot" data-remaining={i < actionTokens} />
          ))}
        </span>
      </span>
      <span className="turn-ap__sr" role="status" data-testid="turn-ap-status">{announcement}</span>
    </div>
  );
}

export default function TurnStrip({ gameContext, projectsRef, completedProjects = [], horizontal = false }: {
  gameContext: GameContext;
  projectsRef: React.RefObject<HTMLDivElement>;
  completedProjects?: CompletedProject[];
  horizontal?: boolean;
}) {
  const stripRef = React.useRef<HTMLDivElement>(null);
  const [overflow, setOverflow] = React.useState(false);
  const [atEnd, setAtEnd] = React.useState(false);

  React.useEffect(() => {
    if (horizontal) return;
    const projects = projectsRef.current;
    const strip = stripRef.current;
    if (!projects || !strip) return;
    const header = strip.closest('[data-game-board]')?.querySelector('[data-testid="app-header"]');
    const measure = () => {
      const headerHeight = header?.getBoundingClientRect().height ?? 72;
      strip.style.setProperty('--turn-strip-top', `${headerHeight + 16}px`);
      projects.style.setProperty('--turn-strip-top', `${headerHeight + 16}px`);
      // Notices stacked above the scroller in the same column also eat viewport height.
      const column = projects.parentElement;
      const above = column ? Math.max(0, projects.offsetTop - column.offsetTop) : 0;
      projects.style.setProperty('--project-area-above', `${above}px`);
      const end = projects.scrollHeight - projects.clientHeight;
      setOverflow(end > SCROLL_TOLERANCE);
      setAtEnd(projects.scrollTop >= end - SCROLL_TOLERANCE);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(projects);
    // Content growth inside a height-capped box does not resize the box itself.
    Array.from(projects.children).forEach((child) => observer.observe(child));
    Array.from(projects.parentElement?.children ?? []).forEach((sibling) => sibling !== projects && observer.observe(sibling));
    if (header) observer.observe(header);
    window.addEventListener('resize', measure);
    projects.addEventListener('scroll', measure, { passive: true });
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', measure);
      projects.removeEventListener('scroll', measure);
    };
  }, [horizontal, projectsRef]);

  const scrollProjects = () => {
    const projects = projectsRef.current;
    if (!projects) return;
    const end = projects.scrollHeight - projects.clientHeight;
    projects.scrollTo({
      top: projects.scrollTop >= end - SCROLL_TOLERANCE
        ? 0
        : Math.min(projects.scrollTop + projects.clientHeight * 0.8, end),
      behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth',
    });
  };

  return (
    <div ref={stripRef} className={`turn-strip${horizontal ? ' turn-strip-horizontal' : ''}`} data-testid="turn-strip">
      {horizontal ? (
        <>
          <TurnQueue gameContext={gameContext} horizontal />
          <div className="turn-strip__trailing">
            <ActionPointMeter gameContext={gameContext} />
            <EventButton event={gameContext.G.table.eventSlot} />
          </div>
        </>
      ) : (
        <>
          <EventButton event={gameContext.G.table.eventSlot} />
          <CompletedProjects entries={completedProjects} matchData={gameContext.matchData} />
          <TurnQueue gameContext={gameContext} />
        </>
      )}
      {!horizontal && overflow && (
        <IconButton
          label={atEnd ? '專案區回到頂端' : '專案區往下捲'}
          className={`turn-project-scroll${atEnd ? ' turn-project-scroll-up' : ''}`}
          onClick={scrollProjects}
        >
          <DoubleChevron direction="down" />
        </IconButton>
      )}
    </div>
  );
}
