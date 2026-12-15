/** @jest-environment jsdom */
import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import CompletedProjects from './CompletedProjects';
import type { CompletedProject } from './completedProjects';

const entry = (id: string, owner = '1'): CompletedProject => ({
  key: `m:1->2:${id}`,
  matchID: 'm',
  transition: '1->2',
  card: { id, name: `專案${id}`, type: 't', difficulty: 2, description: '', requirements: { 工程師: 2 } },
  owner,
});
const matchData = [{ id: 0, name: 'Ann' }, { id: 1, name: 'Bo' }];
const trigger = () => screen.getByRole('button', { name: '完成專案 / Project completed' });

it('labels the entry and shows only title and close when empty', () => {
  render(<CompletedProjects entries={[]} matchData={matchData} />);
  fireEvent.click(trigger());
  const dialog = screen.getByRole('dialog', { name: '完成專案' });
  expect(within(dialog).getByRole('heading', { name: '完成專案' })).toBeTruthy();
  expect(within(dialog).getAllByRole('button')).toHaveLength(1);
  expect(screen.queryByRole('list')).toBeNull();
});

it('shows received public cards and their owners in order', () => {
  const view = render(<CompletedProjects entries={[]} matchData={matchData} />);
  fireEvent.click(trigger());
  view.rerender(<CompletedProjects entries={[entry('c1'), entry('c2', '0')]} matchData={matchData} />);
  const items = screen.getAllByTestId('completed-project');
  expect(items.map((item) => item.getAttribute('data-card-id'))).toEqual(['c1', 'c2']);
  expect(items[0].textContent).toContain('Bo');
  expect(items[1].textContent).toContain('Ann');
});

it('includes the labelled scroll list in the focus trap and restores focus on close', () => {
  const entries = Array.from({ length: 12 }, (_, index) => entry(`c${index}`));
  render(<CompletedProjects entries={entries} matchData={matchData} />);
  trigger().focus();
  fireEvent.click(trigger());
  const list = screen.getByRole('list', { name: '完成專案' });
  const close = screen.getByRole('button', { name: '關閉' });
  expect(within(list).getAllByRole('listitem')).toHaveLength(12);
  expect(list.tabIndex).toBe(0);
  for (const element of [close, list]) {
    jest.spyOn(element, 'getClientRects').mockReturnValue({ length: 1 } as DOMRectList);
  }
  close.focus();
  fireEvent.keyDown(close, { key: 'Tab', shiftKey: true });
  expect(document.activeElement).toBe(list);
  fireEvent.keyDown(list, { key: 'Tab' });
  expect(document.activeElement).toBe(close);
  fireEvent.click(close);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(document.activeElement).toBe(trigger());
});
