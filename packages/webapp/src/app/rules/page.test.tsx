/** @jest-environment jsdom */
import React from 'react';
import { render, screen } from '@testing-library/react';
import Home from '@/app/page';
import RulesPage from './page';

jest.mock('@/server/members/auth', () => ({ leaveMemberSessionTo: jest.fn() }));
jest.mock('@/server/members/headerMember', () => ({
  resolveHeaderMember: jest.fn(async (destination: string) => ({
    available: true, notice: 'unavailable', signInHref: `/sign-in?callbackUrl=${encodeURIComponent(destination)}`,
  })),
}));

describe('rules guide', () => {
  it('links to the guide from the home page and header', async () => {
    render(await Home());

    expect(screen.getByRole('link', { name: /如何遊玩/ }).getAttribute('href')).toBe('/rules');
    expect(screen.getByRole('link', { name: /規則 Rules/ }).getAttribute('href')).toBe('/rules');
  });

  it('explains the online game flow and scoring', async () => {
    render(await RulesPage());

    expect(screen.getByRole('heading', { name: '一起玩開源星手村' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: '每輪怎麼進行' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: '遊戲結束時' })).toBeTruthy();
    expect(screen.getByRole('link', { name: '開始遊戲 · Play online' }).getAttribute('href')).toBe('/lobby');
  });

  it('offers sign-in that returns to the same page', async () => {
    render(await Home());
    expect(screen.getByRole('link', { name: '登入 · Sign in' }).getAttribute('href')).toBe('/sign-in?callbackUrl=%2F');
  });

  it('shows the same sign-in entry on the rules page', async () => {
    render(await RulesPage());
    expect(screen.getByRole('link', { name: '登入 · Sign in' }).getAttribute('href')).toBe('/sign-in?callbackUrl=%2Frules');
  });
});
