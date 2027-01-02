'use client';

import React from 'react';
import type { Game } from 'boardgame.io';
import GameView from '@/components/GameView';
import DevToolsWidget from '@/components/dev/DevToolsWidget';
import {
  getPlayerID,
  type DevPerspective,
  type DevTransport,
} from '@/components/dev/devConfig';
import game, { type GameState } from '@/game';
import { setup, type GameSetupData } from '@/game/core/setup';
import { GAME_NAME, lobbyClient } from '@/lib/lobbyClient';

const NUM_DEV_PLAYERS = 3;

function createMatchID(): string {
  return `dev-${window.crypto.randomUUID()}`;
}

function updateDevURL(perspective: DevPerspective, transport: DevTransport): void {
  const url = new URL(window.location.href);
  url.searchParams.set('user', perspective);
  url.searchParams.set('mode', transport);
  window.history.replaceState(window.history.state, '', url);
}

export default function DevGameHost({
  initialMatchID,
  initialPerspective,
  initialTransport,
  demo,
  seed,
}: {
  initialMatchID: string;
  initialPerspective: DevPerspective;
  initialTransport: DevTransport;
  demo?: string;
  seed?: string;
}) {
  const [perspective, setPerspective] = React.useState(initialPerspective);
  const [transport, setTransport] = React.useState(initialTransport);
  const [matchID, setMatchID] = React.useState(initialMatchID);

  React.useEffect(() => {
    updateDevURL(perspective, transport);
  }, [perspective, transport]);

  const localGameConfig = React.useMemo((): Game<GameState> => {
    const seededGame = seed ? { ...game, seed } : game;
    if (demo !== 'four-freedoms') {
      return seededGame;
    }

    const setupData: GameSetupData = { forcedFirstEvent: 'add_two_worker_slots' };
    return {
      ...seededGame,
      setup: (ctx: Parameters<typeof setup>[0]) => setup(ctx, setupData),
    };
  }, [demo, seed]);

  // A connected game needs a match on the server: `sync` no longer opens one.
  // It is made unlisted, for three guests, and only then is the board mounted.
  const [createdMatchID, setCreatedMatchID] = React.useState<string | null>(null);
  const [createFailed, setCreateFailed] = React.useState(false);
  React.useEffect(() => {
    if (transport === 'offline') return;
    let cancelled = false;
    setCreatedMatchID(null);
    setCreateFailed(false);
    lobbyClient
      .createMatch(GAME_NAME, { numPlayers: NUM_DEV_PLAYERS, unlisted: true })
      .then(({ matchID: id }) => {
        if (!cancelled) setCreatedMatchID(id);
      })
      .catch(() => {
        if (!cancelled) setCreateFailed(true);
      });
    return () => {
      cancelled = true;
    };
    // A new matchID (switching transport) makes a new match.
  }, [transport, matchID]);

  const handlePerspectiveChange = (nextPerspective: DevPerspective) => {
    setPerspective(nextPerspective);
  };

  const handleTransportChange = (nextTransport: DevTransport) => {
    if (nextTransport === transport) {
      return;
    }

    setTransport(nextTransport);
    setMatchID(createMatchID());
  };

  if (transport !== 'offline' && !createdMatchID) {
    return (
      <main role={createFailed ? 'alert' : 'status'} style={{ padding: 24 }}>
        {createFailed ? 'Could not create a dev match on the game server.' : 'Creating a dev match…'}
      </main>
    );
  }

  return (
    <GameView
      boardKey={`${transport}-${perspective}`}
      isLocal={transport === 'offline'}
      matchID={transport === 'offline' ? matchID : createdMatchID!}
      playerID={getPlayerID(perspective)}
      numPlayers={NUM_DEV_PLAYERS}
      gameConfig={transport === 'offline' ? localGameConfig : undefined}
      widgets={
        <DevToolsWidget
          perspective={perspective}
          transport={transport}
          onPerspectiveChange={handlePerspectiveChange}
          onTransportChange={handleTransportChange}
          hasLocalSetupOverrides={Boolean(seed || demo)}
        />
      }
    />
  );
}
