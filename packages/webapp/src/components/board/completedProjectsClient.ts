import type { State } from 'boardgame.io';
import type { Client } from 'boardgame.io/client';
import type { ClientGameState } from '@/game';
import { observeSnapshot, type CompletedProject, type CompletedProjectsSession } from './completedProjects';
import { EMPTY_SCORE_FEED, observeScores, type ScoreFeed, type ScoreSession } from './scoreGain';

type ClientOptions = Parameters<typeof Client>[0];
type TransportFactory = NonNullable<ClientOptions['multiplayer']>;
const EMPTY_ENTRIES: CompletedProject[] = [];

// The enhancer wraps only boardgame.io's store. Its server updates have passed playerView.
const publicState = (state: unknown) => state as State<ClientGameState> | null;

/** Observe accepted public states once per mounted client, independent of React renders. */
export function createCompletedProjectsClient(createTransport: TransportFactory) {
  let session: CompletedProjectsSession | null = null;
  let scores: ScoreSession | null = null;
  let awaitingSync = true;
  let incoming: { matchID: string; connected: boolean } | undefined;

  const multiplayer: TransportFactory = (options) => {
    const transport = createTransport({
      ...options,
      transportDataCallback(data) {
        const previousMessage = incoming;
        incoming = { matchID: data.args[0], connected: transport.isConnected };
        try {
          options.transportDataCallback(data);
        } finally {
          incoming = previousMessage;
        }
      },
    });
    const requestSync = transport.requestSync.bind(transport);
    transport.requestSync = () => {
      awaitingSync = true;
      requestSync();
    };
    return transport;
  };

  const enhancer: NonNullable<ClientOptions['enhancer']> = (createStore) => (reducer, preloadedState) => {
    const store = createStore(reducer, preloadedState);
    return {
      ...store,
      dispatch(action) {
        const previous = publicState(store.getState());
        const result = store.dispatch(action);
        if (action.type === 'RESET') {
          session = null;
          scores = null;
        }

        const sync = action.type === 'SYNC';
        const live = action.type === 'UPDATE' || action.type === 'PATCH';
        if (incoming && (sync || (live && incoming.connected && !awaitingSync))) {
          const state = publicState(store.getState());
          // Failed patches leave the client revision unchanged.
          if (!state || (action.type === 'PATCH' && state._stateID === previous?._stateID)) return result;
          if (sync) awaitingSync = false;
          session = observeSnapshot(session, {
            matchID: incoming.matchID,
            revision: state._stateID,
            turn: state.ctx.turn,
            gameover: state.ctx.gameover !== undefined,
            board: state.G.table.projectBoard,
            sync,
          });
          scores = observeScores(scores, { matchID: incoming.matchID, totals: state.G.table.scoreBoard, sync });
        }
        return result;
      },
    };
  };

  return {
    enhancer,
    multiplayer,
    entriesFor(matchID: string) {
      return session?.matchID === matchID ? session.entries : EMPTY_ENTRIES;
    },
    scoreFeedFor(matchID: string): ScoreFeed {
      return scores?.matchID === matchID ? scores.feed : EMPTY_SCORE_FEED;
    },
  };
}
