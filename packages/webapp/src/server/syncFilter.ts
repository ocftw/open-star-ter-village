import type { Game, LogEntry, State } from 'boardgame.io';
import { getFilterPlayerView } from 'boardgame.io/internal';
import { SLASH_WILD_JOB_ID_PREFIX } from '@/game/core/slashWildJob';

type Filter = ReturnType<typeof getFilterPlayerView>;
type Viewer = Parameters<Filter>[0];

function carriesSlashWildId(value: unknown): boolean {
  if (typeof value === 'string') return value.startsWith(SLASH_WILD_JOB_ID_PREFIX);
  if (value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(carriesSlashWildId);
  // An argument may also be a map keyed by card ID.
  return Object.entries(value).some(([key, child]) =>
    key.startsWith(SLASH_WILD_JOB_ID_PREFIX) || carriesSlashWildId(child));
}

/**
 * A wild card has already left the market by the time its move is sent, and
 * boardgame.io's move-level redact callback cannot inspect args. Check each
 * recipient's log, including replayed moves and IDs inside compound arguments.
 */
function redactSlashLog(log: LogEntry[], playerID: Viewer): LogEntry[] {
  return log?.map((entry) => {
    const { action } = entry;
    const { payload } = action;
    if (playerID != null && +playerID === +payload.playerID) return entry;
    if (!carriesSlashWildId(payload.args)) return entry;
    return { ...entry, action: { ...action, payload: { ...payload, args: null } } };
  });
}

/** boardgame.io's private applyPlayerView is also used by its update filter. */
export function applyStockPlayerView(game: Game, playerID: Viewer, state: State): State {
  const view = getFilterPlayerView(game)(playerID, { type: 'update', args: ['', state] });
  if (view.type !== 'update') throw new Error('Expected an update frame');
  return view.args[1];
}

/**
 * boardgame.io 0.50.2 copies sync.initialState unchanged and moves deltalog
 * out of the state into a separate update/patch argument. Filter those fields
 * on the fresh per-recipient frames returned by the stock filter.
 */
export function getSafeFilterPlayerView(game: Game): Filter {
  const stock = getFilterPlayerView(game);
  return (playerID, payload) => {
    const filtered = stock(playerID, payload);
    switch (filtered.type) {
      case 'sync': {
        const info = filtered.args[1];
        if (info.initialState != null) {
          info.initialState = applyStockPlayerView(game, playerID, info.initialState);
        }
        info.log = redactSlashLog(info.log, playerID);
        break;
      }
      case 'update':
        filtered.args[2] = redactSlashLog(filtered.args[2], playerID);
        break;
      case 'patch':
        filtered.args[4] = redactSlashLog(filtered.args[4], playerID);
        break;
    }
    return filtered;
  };
}
