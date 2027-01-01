/**
 * @jest-environment jsdom
 */
import React from 'react';
import { act, render, renderHook, screen } from '@testing-library/react';
import { useScoreGain } from './useScoreGain';
import { ScoreGainAnnouncer, ScoreGainPopup, ScoreGainToast } from './board/ScoreGainPopup';
import type { ScoreFeed } from './board/scoreGain';

type P = { resetKey: string; feed: ScoreFeed; playerID: string | null; held?: boolean };
const feed = (epoch: number, ...gains: number[]): ScoreFeed => ({ epoch, updates: gains.map((n) => ({ 0: n })) });
const props = (score: ScoreFeed, over: Partial<P> = {}): P => ({ resetKey: 'm:0', feed: score, playerID: '0', ...over });
const setup = (initial: P) => renderHook((p: P) => useScoreGain(p), { initialProps: initial });
const expire = () => act(() => { jest.advanceTimersByTime(1200); });

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

describe('useScoreGain', () => {
  it('is silent on mount, even with earlier updates, and on identical feeds', () => {
    const { result, rerender } = setup(props(feed(1, 7)));
    expect(result.current).toBeNull();
    rerender(props(feed(1, 7)));
    expect(result.current).toBeNull();
  });

  it.each([1, 2, 12])('shows +%i then expires after 1200ms', (n) => {
    const { result, rerender } = setup(props(feed(1)));
    rerender(props(feed(1, n)));
    expect(result.current?.amount).toBe(n);
    act(() => { jest.advanceTimersByTime(1199); });
    expect(result.current).not.toBeNull();
    act(() => { jest.advanceTimersByTime(1); });
    expect(result.current).toBeNull();
  });

  it('queues two updates that arrive before one render, in order', () => {
    const { result, rerender } = setup(props(feed(1)));
    rerender(props(feed(1, 1, 2)));
    expect(result.current?.amount).toBe(1);
    expire();
    expect(result.current?.amount).toBe(2);
    expire();
    expect(result.current).toBeNull();
  });

  it('clears the active gain and the queue on a sync and stays silent', () => {
    const { result, rerender } = setup(props(feed(1)));
    rerender(props(feed(1, 1, 2)));
    rerender(props(feed(2)));
    expect(result.current).toBeNull();
    expire();
    expect(result.current).toBeNull();
    rerender(props(feed(2, 3)));
    expect(result.current?.amount).toBe(3);
  });

  it('shows a live gain that arrives in the same render as the sync', () => {
    const { result, rerender } = setup(props(feed(1, 1)));
    rerender(props(feed(2, 3), { resetKey: 'm:0:online' }));
    expect(result.current?.amount).toBe(3);
  });

  it('clears on a disconnect or viewer change without replaying old updates', () => {
    const { result, rerender } = setup(props(feed(1)));
    rerender(props(feed(1, 1, 2)));
    rerender(props(feed(1, 1, 2), { resetKey: 'm:0:offline' }));
    expect(result.current).toBeNull();
    rerender(props(feed(1, 1, 2)));
    expect(result.current).toBeNull();
  });

  it("shows other players' gains, one at a time and the viewer's own first", () => {
    const view = (...updates: ScoreFeed['updates']) => props({ epoch: 1, updates }, { playerID: '1' });
    const { result, rerender } = setup(view());
    rerender(view({ 0: 1, 1: 2, 2: 3 }, { 0: 4 }));
    const seen = [];
    while (result.current) {
      seen.push([result.current.playerID, result.current.amount]);
      expire();
    }
    expect(seen).toEqual([['1', 2], ['0', 1], ['2', 3], ['0', 4]]);
  });

  it('keeps gains waiting while the board is covered, then shows each in full', () => {
    const { result, rerender } = setup(props(feed(1)));
    rerender(props(feed(1, 1, 2), { held: true }));
    act(() => { jest.advanceTimersByTime(10_000); });
    expect(result.current).toBeNull();
    rerender(props(feed(1, 1, 2)));
    expect(result.current?.amount).toBe(1);
    expire();
    expect(result.current?.amount).toBe(2);
  });

  it("never returns the previous viewer's gain once the switch has committed", () => {
    const { result, rerender } = setup(props(feed(1)));
    rerender(props(feed(1, 1)));
    rerender(props(feed(1, 1), { resetKey: 'm:observer', playerID: null }));
    expect(result.current).toBeNull();
  });

  it('is silent for observers', () => {
    const observer = setup(props(feed(1), { playerID: null }));
    observer.rerender(props(feed(1, 2), { playerID: null }));
    expect(observer.result.current).toBeNull();
  });

  it('clears timers on unmount', () => {
    const { rerender, unmount } = setup(props(feed(1)));
    rerender(props(feed(1, 1)));
    unmount();
    expect(jest.getTimerCount()).toBe(0);
  });
});

describe('ScoreGain components', () => {
  const gain = { id: 1, playerID: '0', amount: 2 };
  it('popup is aria-hidden text 影響力+N', () => {
    render(<ScoreGainPopup gain={gain} placement="desktop" />);
    const el = screen.getByTestId('score-gain-popup');
    expect(el.textContent).toBe('影響力+2');
    expect(el.getAttribute('aria-hidden')).toBe('true');
  });
  it('toast renders nothing without a gain', () => {
    const { container } = render(<ScoreGainToast gain={null} />);
    expect(container.firstChild).toBeNull();
  });
  it('announcer is one polite live region', () => {
    render(<ScoreGainAnnouncer gain={gain} />);
    const region = screen.getByRole('status');
    expect(region.getAttribute('aria-live')).toBe('polite');
    expect(region.textContent).toBe('影響力+2');
  });
  it("names the scorer in the toast and the announcement of another player's gain", () => {
    render(<><ScoreGainToast gain={gain} name="小明" /><ScoreGainAnnouncer gain={gain} name="小明" /></>);
    expect(screen.getByTestId('score-gain-popup').textContent).toBe('小明 影響力+2');
    expect(screen.getByRole('status').textContent).toBe('小明 影響力+2');
  });
});
