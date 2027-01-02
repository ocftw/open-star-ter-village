import { FilteredMetadata, PlayerID } from "boardgame.io";
import { fallbackNickname } from "@/game/core/summarizeResult";

/** Stub display names for seats without lobby metadata (local development sessions). */
export const stubPlayerNameMap: Record<PlayerID, string> = {
  0: 'Alice',
  1: 'Bob',
  2: 'Charlie',
  3: 'Dave',
  4: 'Eve',
  5: 'Frank',
};

/**
 * Resolve a seat's display name. Multiplayer matches use the name entered in
 * the lobby (boardgame.io match metadata); local sessions fall back to the
 * static stub map.
 */
export const getPlayerName = (
  matchData: FilteredMetadata | undefined,
  id: PlayerID,
): string => {
  const player = matchData?.[Number(id)];
  // boardgame.io's join route does not check the type of `name`: anything but a string is no name.
  const name = (player as { name?: unknown } | undefined)?.name;
  const savedName = (player as { data?: { displayName?: unknown } } | undefined)?.data?.displayName;
  // A local session has no lobby data at any seat; only there do the stub names apply.
  const isLobbyMatch = matchData?.some((seat) => 'name' in seat || 'data' in seat);
  return (typeof name === 'string' ? name.trim() : '') ||
    (typeof savedName === 'string' ? savedName.trim() : '') ||
    (!isLobbyMatch && stubPlayerNameMap[id]) || fallbackNickname(id);
};
