'use client';

import { createContext, useContext, type ReactNode } from 'react';

interface GameMember {
  available: boolean;
  nickname?: string;
}

const GameMemberContext = createContext<GameMember>({ available: false });

export function GameMemberProvider({ value, children }: { value: GameMember; children: ReactNode }) {
  return <GameMemberContext.Provider value={value}>{children}</GameMemberContext.Provider>;
}

export function useGameMember() {
  return useContext(GameMemberContext);
}
