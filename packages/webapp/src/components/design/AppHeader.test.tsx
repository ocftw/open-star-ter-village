/**
 * @jest-environment jsdom
 */
import React from 'react';
import { render, screen } from '@testing-library/react';
import LobbyNav from '@/components/lobby/LobbyNav';
import AppHeader from './AppHeader';
import GameHeader from '@/components/board/GameHeader';
import { GameContext } from '@/components/GameContextHelpers';
import events from '@/game/data/card/events.json';

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn() }),
}));

const gameContext = {
  G: {
    players: {
      '0': { token: { workers: 12, actions: 4 } },
      '1': { token: { workers: 12, actions: 4 } },
    },
    table: {
      scoreBoard: { '0': 2, '1': 0 },
      round: 2,
      eventSlot: { ...events.find((card) => card.name === '四大自由')!, id: 'event-2' },
    },
  },
  ctx: { currentPlayer: '0' },
  playerID: '0',
  matchData: undefined,
  matchID: 'room-1',
} as unknown as GameContext;

const shellOf = (ui: React.ReactElement) => {
  const { getByTestId, unmount } = render(ui);
  const el = getByTestId('app-header');
  const style = {
    minHeight: el.style.minHeight,
    padding: el.style.padding,
    background: el.style.background,
    borderBottom: el.style.borderBottom,
  };
  const logoLink = el.querySelector('a[aria-label="回首頁 Home"]');
  const result = { style, hasLogoLink: !!logoLink, el };
  return { ...result, unmount };
};

describe('shared application header shell', () => {
  it('lobby and desktop game headers share the same shell values', () => {
    const lobby = shellOf(<LobbyNav />);
    const lobbyStyle = lobby.style;
    const lobbyHasLogo = lobby.hasLogoLink;
    lobby.unmount();

    const game = shellOf(<GameHeader gameContext={gameContext} onOpenRules={jest.fn()} onLeave={jest.fn()} />);
    expect(game.style).toEqual(lobbyStyle);
    expect(lobbyHasLogo).toBe(true);
    expect(game.hasLogoLink).toBe(false);
  });

  it('game header keeps sticky positioning without changing resting visuals', () => {
    const lobby = shellOf(<LobbyNav />);
    const lobbyStyle = lobby.style;
    lobby.unmount();

    const game = shellOf(<GameHeader gameContext={gameContext} onOpenRules={jest.fn()} onLeave={jest.fn()} />);
    expect(game.el.style.position).toBe('sticky');
    // Resting visual treatment (colors, divider, height) matches the lobby.
    expect(game.style).toEqual(lobbyStyle);
  });

  it('shows Rules and Leave without the round pill or player chips (#553)', () => {
    render(<GameHeader gameContext={gameContext} onOpenRules={jest.fn()} onLeave={jest.fn()} />);
    expect(screen.queryByTestId('header-round')).toBeNull();
    expect(screen.queryByTestId('round-progress')).toBeNull();
    expect(screen.getByRole('button', { name: '規則 RULES' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '離開 LEAVE' })).toBeTruthy();
    expect(screen.getByTestId('app-header').querySelector('[data-testid^="player-status-"]')).toBeNull();
  });

  it('compact mobile variant: full wordmark, rules and leave, no pill or menu (#522, #547)', () => {
    const compact = shellOf(<GameHeader gameContext={gameContext} compact onOpenRules={jest.fn()} onLeave={jest.fn()} />);
    expect(compact.hasLogoLink).toBe(false);
    expect(compact.el.textContent).toContain('開源星手村');
    expect(screen.queryByTestId('header-round')).toBeNull();
    expect(screen.getByTestId('header-leave')).toBeTruthy();
    expect(screen.queryByTestId('header-menu')).toBeNull();
    expect(screen.queryByRole('menu')).toBeNull();
    expect(screen.queryByRole('link', { name: /RULES|規則/ })).toBeNull();
    expect(compact.style.minHeight).toBe('52px');
    expect(compact.style.background).toBe('var(--paper)');
    expect(compact.style.borderBottom).toBe('1.5px solid var(--paper-3)');
  });

  it('desktop surfaces keep the full wordmark', () => {
    const desktop = shellOf(<GameHeader gameContext={gameContext} onOpenRules={jest.fn()} onLeave={jest.fn()} />);
    expect(desktop.el.textContent).toContain('開源星手村');
  });

  it('a compact header outside the game keeps a 44px home link', () => {
    const { el } = shellOf(<AppHeader compact />);
    const brand = el.querySelector('a[aria-label="回首頁 Home"]') as HTMLElement;
    expect(brand.style.minHeight).toBe('44px');
    expect(brand.style.minWidth).toBe('44px');
  });
});
