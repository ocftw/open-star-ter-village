/** @jest-environment jsdom */
import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import MobileActionDock from './MobileActionDock';

it('has two labelled slots wired to the callbacks and toggles the sheet', () => {
  const toggle = jest.fn();
  const end = jest.fn();
  const { rerender } = render(<MobileActionDock open={false} onToggleAction={toggle} onEndTurn={end} sheet={<p>panel</p>} />);
  const action = screen.getByRole('button', { name: '行動' });
  expect(action.getAttribute('aria-expanded')).toBe('false');
  expect(screen.getByTestId('mobile-action-sheet').hasAttribute('hidden')).toBe(true);
  fireEvent.click(action);
  fireEvent.click(screen.getByRole('button', { name: '結束我的回合' }));
  expect(toggle).toHaveBeenCalledTimes(1);
  expect(end).toHaveBeenCalledTimes(1);
  rerender(<MobileActionDock open onToggleAction={toggle} onEndTurn={end} sheet={<p>panel</p>} />);
  expect(action.getAttribute('aria-expanded')).toBe('true');
  expect(screen.getByTestId('mobile-action-sheet').hasAttribute('hidden')).toBe(false);
  expect(action.getAttribute('aria-controls')).toBe(screen.getByTestId('mobile-action-sheet').id);
});

it('keeps the sheet mounted while closed and disables both slots when the viewer cannot act', () => {
  render(<MobileActionDock open={false} disabled onToggleAction={jest.fn()} onEndTurn={jest.fn()} sheet={<p>panel</p>} />);
  expect(screen.getByText('panel')).toBeTruthy();
  expect((screen.getByRole('button', { name: '行動' }) as HTMLButtonElement).disabled).toBe(true);
  expect((screen.getByRole('button', { name: '結束我的回合' }) as HTMLButtonElement).disabled).toBe(true);
});

it('keeps the right label 結束我的回合 and swaps only the left label to 收起行動', () => {
  const end = jest.fn();
  const { rerender } = render(<MobileActionDock open={false} onToggleAction={jest.fn()} onEndTurn={end} />);
  expect(screen.getByTestId('dock-action').textContent).toBe('行動');
  rerender(<MobileActionDock open onToggleAction={jest.fn()} onEndTurn={end} />);
  expect(screen.getByTestId('dock-action').textContent).toBe('收起行動');
  expect(screen.getByTestId('dock-end-turn').textContent).toBe('結束我的回合');
  fireEvent.click(screen.getByTestId('dock-end-turn'));
  expect(end).toHaveBeenCalledTimes(1);
});

it('disables 收起行動 while the START flow pins the sheet open and leaves 結束我的回合 enabled', () => {
  const toggle = jest.fn();
  render(
    <MobileActionDock open actionLocked onToggleAction={toggle} onEndTurn={jest.fn()} sheet={<p>panel</p>} />,
  );
  const action = screen.getByTestId('dock-action') as HTMLButtonElement;
  expect(action.textContent).toBe('收起行動');
  expect(action.disabled).toBe(true);
  expect(action.getAttribute('aria-expanded')).toBe('true');
  expect(screen.getByTestId('mobile-action-sheet').hasAttribute('hidden')).toBe(false);
  fireEvent.click(action);
  expect(toggle).not.toHaveBeenCalled();
  expect((screen.getByRole('button', { name: '結束我的回合' }) as HTMLButtonElement).disabled).toBe(false);
});
