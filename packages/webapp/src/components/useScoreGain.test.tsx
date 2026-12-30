/**
 * @jest-environment jsdom
 */
import React from 'react';
import { act, render, renderHook, screen } from '@testing-library/react';
import { useScoreGain } from './useScoreGain';
import { ScoreGainAnnouncer, ScoreGainPopup, ScoreGainToast } from './board/ScoreGainPopup';

type P = { resetKey: string; score: number | undefined };
const setup = (initial: P) =>
  renderHook((p: P) => useScoreGain(p), { initialProps: initial });

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

describe('useScoreGain', () => {
  it('is silent on mount with a nonzero total and on identical snapshots', () => {
    const { result, rerender } = setup({ resetKey: 'm:0', score: 7 });
    expect(result.current).toBeNull();
    rerender({ resetKey: 'm:0', score: 7 });
    expect(result.current).toBeNull();
  });

  it.each([1, 2, 12])('shows +%i then expires after 1200ms', (n) => {
    const { result, rerender } = setup({ resetKey: 'm:0', score: 0 });
    rerender({ resetKey: 'm:0', score: n });
    expect(result.current?.amount).toBe(n);
    act(() => { jest.advanceTimersByTime(1199); });
    expect(result.current).not.toBeNull();
    act(() => { jest.advanceTimersByTime(1); });
    expect(result.current).toBeNull();
  });

  it('queues sequential gains and ignores zero/decrease, using the updated baseline', () => {
    const { result, rerender } = setup({ resetKey: 'm:0', score: 5 });
    rerender({ resetKey: 'm:0', score: 3 });
    expect(result.current).toBeNull();
    rerender({ resetKey: 'm:0', score: 4 });
    rerender({ resetKey: 'm:0', score: 6 });
    expect(result.current?.amount).toBe(1);
    act(() => { jest.advanceTimersByTime(1200); });
    expect(result.current?.amount).toBe(2);
    act(() => { jest.advanceTimersByTime(1200); });
    expect(result.current).toBeNull();
  });

  it('clears active gain and queue on match/viewer/reconnect reset and stays silent', () => {
    const { result, rerender } = setup({ resetKey: 'm:0', score: 0 });
    rerender({ resetKey: 'm:0', score: 1 });
    rerender({ resetKey: 'm:0', score: 2 });
    rerender({ resetKey: 'm:0:offline', score: undefined });
    expect(result.current).toBeNull();
    rerender({ resetKey: 'm:0', score: 9 });
    expect(result.current).toBeNull();
    act(() => { jest.advanceTimersByTime(5000); });
    expect(result.current).toBeNull();
  });

  it('is silent for observers', () => {
    const { result, rerender } = setup({ resetKey: 'm:observer', score: undefined });
    rerender({ resetKey: 'm:observer', score: undefined });
    expect(result.current).toBeNull();
  });

  it('clears timers on unmount', () => {
    const { rerender, unmount } = setup({ resetKey: 'm:0', score: 0 });
    rerender({ resetKey: 'm:0', score: 1 });
    unmount();
    expect(jest.getTimerCount()).toBe(0);
  });
});

describe('ScoreGain components', () => {
  const gain = { id: 1, amount: 2 };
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
});
