/** @jest-environment jsdom */
import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import JobTile from './JobTile';

const states = ['default', 'focused', 'generalHint'] as const;

// Playwright checks the rendered wild tile dimensions and text alignment.
describe.each([1280, 390])('JobTile at %ipx', (width) => {
  const originalWidth = window.innerWidth;

  beforeEach(() => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    window.dispatchEvent(new Event('resize'));
  });

  afterEach(() => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalWidth });
  });

  it.each([
    ['工程師', '/characters/engineer.png'],
    ['視覺設計', '/characters/designer.png'],
    ['公務員', '/characters/civil-servant.png'],
    ['法務合規', '/characters/legal.png'],
    ['文字編輯', '/characters/writer.png'],
    ['議題工作者', '/characters/issue-worker.png'],
    ['社群行銷', '/characters/marketing.png'],
  ])('shows the character avatar and name for %s', (name, image) => {
    render(<JobTile id="role" name={name} />);
    const card = screen.getByTestId('job-card-role');
    expect(within(card).getByText(name)).toBeTruthy();
    expect(within(card).getByRole('img', { name }).getAttribute('src')).toBe(image);
    expect(card.getAttribute('data-job-name')).toBe(name);
    expect(card.getAttribute('data-visual-state')).toBe('default');
    expect(card.hasAttribute('data-selected')).toBe(false);
  });

  // Matches dealt before the 2026 job rename still carry the old names.
  it.each([
    ['美術設計', '/characters/designer.png'],
    ['公務人員', '/characters/civil-servant.png'],
    ['法務專家', '/characters/legal.png'],
    ['文字工作者', '/characters/writer.png'],
    ['行銷公關', '/characters/marketing.png'],
  ])('keeps the avatar for the pre-rename name %s', (name, image) => {
    render(<JobTile id="legacy" name={name} />);
    const card = screen.getByTestId('job-card-legacy');
    expect(within(card).getByRole('img', { name }).getAttribute('src')).toBe(image);
  });

  it.each(states)('keeps the %s visual state and tap callback', (visualState) => {
    const onClick = jest.fn();
    render(<JobTile id="market-1" name="文字編輯" visualState={visualState} onClick={onClick} />);
    const card = screen.getByRole('button', { name: '文字編輯' });
    expect(card.getAttribute('data-testid')).toBe('job-card-market-1');
    expect(card.getAttribute('data-job-name')).toBe('文字編輯');
    expect(card.getAttribute('data-visual-state')).toBe(visualState);
    expect(card.hasAttribute('data-selected')).toBe(false);
    expect(within(card).getByRole('img', { name: '文字編輯' })).toBeTruthy();
    expect(card.querySelector('.job-tile-change')).toBeNull();
    fireEvent.click(card);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('maps selection to Focused and preserves the market e2e selectors', () => {
    const onClick = jest.fn();
    const { container, rerender } = render(
      <JobTile id="market-2" name="社群行銷" selected onClick={onClick} />,
    );
    const card = screen.getByTestId('job-card-market-2');
    expect(card.getAttribute('data-visual-state')).toBe('focused');
    expect(card.getAttribute('data-selected')).toBe('true');
    expect(card.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelector('[data-testid^="job-card-"][data-selected]')).toBe(card);
    fireEvent.click(card);
    expect(onClick).toHaveBeenCalledTimes(1);

    rerender(<JobTile id="market-2" name="社群行銷" selected={false} onClick={onClick} />);
    expect(card.getAttribute('data-visual-state')).toBe('default');
    expect(card.getAttribute('aria-pressed')).toBe('false');
    expect(container.querySelector('[data-testid^="job-card-"][data-selected]')).toBeNull();
  });

  it.each(states)('honors explicit %s while preserving selection', (visualState) => {
    render(<JobTile id="selected" name="工程師" selected visualState={visualState} />);
    const card = screen.getByTestId('job-card-selected');
    expect(card.getAttribute('data-visual-state')).toBe(visualState);
    expect(card.getAttribute('data-selected')).toBe('true');
  });

  it('leaves a non-interactive market tile out of the tab order', () => {
    render(<JobTile id="inactive" name="工程師" />);
    expect((screen.getByRole('button', { name: '工程師' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('change: unmuted tile (not a button) with a sibling red × that removes', () => {
    const onRemove = jest.fn();
    const onClick = jest.fn();
    const { container } = render(
      <JobTile id="r1" name="工程師" visualState="change" onRemove={onRemove} onClick={onClick} />,
    );
    const tile = screen.getByTestId('job-card-r1');
    expect(tile.tagName).toBe('DIV');
    expect(tile.getAttribute('data-visual-state')).toBe('change');
    expect(tile.querySelector('button')).toBeNull();
    expect(container.querySelector('[title="即將更換"]')).toBeNull();
    expect(container.textContent).not.toContain('↻');
    fireEvent.click(tile);
    expect(onRemove).not.toHaveBeenCalled();
    expect(onClick).not.toHaveBeenCalled();
    const remove = screen.getByRole('button', { name: '移除 工程師' });
    expect(remove.parentElement).toBe(tile.parentElement);
    expect(remove.querySelector('svg')).not.toBeNull();
    expect(remove.textContent).not.toContain('×');
    fireEvent.click(remove);
    expect(onRemove).toHaveBeenCalledTimes(1);
  });

  it('ghost: removed tile has no × and no controls', () => {
    const { container } = render(
      <JobTile id="r2" name="視覺設計" visualState="ghost" onRemove={jest.fn()} />,
    );
    const tile = screen.getByTestId('job-card-r2');
    expect(tile.getAttribute('data-visual-state')).toBe('ghost');
    expect(container.querySelector('button')).toBeNull();
    expect(within(tile).getByText('視覺設計')).toBeTruthy();
  });
});

describe('JobTile refill motion (#496)', () => {
  it('marks a deal entry on the wrapper and tile, never push-in', () => {
    const { container } = render(<JobTile id="n1" name="工程師" motion="deal" motionDelay={60} />);
    const wrap = container.querySelector('.job-tile-wrap') as HTMLElement;
    expect(wrap.getAttribute('data-motion')).toBe('deal');
    expect(screen.getByTestId('job-card-n1').getAttribute('data-motion')).toBe('deal');
    expect(wrap.style.getPropertyValue('--motion-delay')).toBe('60ms');
    expect(container.querySelector('.push-in, [data-motion="push-in"]')).toBeNull();
  });

  it('shrinks the old identity inertly: no × and no body control', () => {
    const { container } = render(<JobTile id="a" name="工程師" visualState="change" shrinking onRemove={() => undefined} />);
    expect(screen.queryByTestId('job-remove-a')).toBeNull();
    expect(container.querySelector('button')).toBeNull();
    expect(screen.getByTestId('job-card-a').getAttribute('data-shrinking')).toBe('true');
  });

  it('labels the ×, and the ghost as removed', () => {
    const { rerender } = render(<JobTile id="a" name="工程師" visualState="change" onRemove={() => undefined} />);
    expect(screen.getByRole('button', { name: '移除 工程師' })).toBeTruthy();
    rerender(<JobTile id="a" name="工程師" visualState="ghost" />);
    expect(screen.getByRole('group', { name: '工程師（已移除）' })).toBeTruthy();
  });
});

it('makes an explicitly disabled job inert even if passed a click handler', () => {
  const onClick = jest.fn();
  render(<JobTile id="blocked" name="工程師" visualState="disabled" onClick={onClick} />);
  const card = screen.getByTestId('job-card-blocked') as HTMLButtonElement;
  expect(card.disabled).toBe(true);
  card.focus();
  expect(document.activeElement).not.toBe(card);
  fireEvent.click(card);
  fireEvent.keyDown(card, { key: 'Enter' });
  expect(onClick).not.toHaveBeenCalled();
});

describe('JobTile 斜槓青年 wild tile', () => {
  it('renders the wild avatar, name and sub-label together on the face', () => {
    render(<JobTile id="slash-0-1" name="斜槓青年" />);
    const card = screen.getByTestId('job-card-slash-0-1');
    const face = within(card).getByTestId('job-face-slash-0-1');
    expect(card.getAttribute('data-wild')).toBe('true');
    expect(within(face).getByText('斜槓青年')).toBeTruthy();
    expect(within(face).getByText('可作為任一人力使用')).toBeTruthy();
    expect(within(face).getByText('斜')).toBeTruthy();
  });

  it('keeps the wild face and sub-label off ordinary tiles', () => {
    render(<JobTile id="job-1" name="工程師" />);
    const card = screen.getByTestId('job-card-job-1');
    expect(card.hasAttribute('data-wild')).toBe(false);
    expect(within(card).queryByTestId('job-face-job-1')).toBeNull();
    expect(screen.queryByText('可作為任一人力使用')).toBeNull();
  });
});
