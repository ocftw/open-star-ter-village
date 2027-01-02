import { renderToStaticMarkup } from 'react-dom/server';
import LobbyNav from './LobbyNav';

const signOut = async () => undefined;

test('the member menu links to My matches above Account', () => {
  const html = renderToStaticMarkup(<LobbyNav member={{ available: true, nickname: 'Dana', signOut }} />);
  expect(html).toContain('href="/me/matches"');
  expect(html).toContain('對戰紀錄 · My matches');
  expect(html.indexOf('/me/matches')).toBeLessThan(html.indexOf('href="/account"'));
});

test('a signed-out header has no My matches link', () => {
  const html = renderToStaticMarkup(<LobbyNav member={{ available: true, signOut }} />);
  expect(html).not.toContain('/me/matches');
});
