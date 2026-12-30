const matchID = /^[a-zA-Z0-9_-]{1,64}$/;

export function memberCallback(value: unknown): string {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') ||
      /[\\\x00-\x20]/.test(value)) return '/lobby';

  const url = new URL(value, 'https://member.invalid');
  if (url.hash) return '/lobby';
  // Home and Rules are kept only as exact paths: no query, no hash.
  if ((url.pathname === '/' || url.pathname === '/rules') && !url.search && !value.includes('?')) return url.pathname;
  if (/^\/game\/[a-zA-Z0-9_-]{1,64}$/.test(url.pathname)) return url.pathname;
  if (url.pathname !== '/lobby') return '/lobby';

  const intent = url.searchParams.get('intent');
  const room = url.searchParams.get('room');
  if (intent === 'create') return '/lobby?intent=create';
  if (intent === 'join' && room && matchID.test(room)) return `/lobby?intent=join&room=${room}`;
  return '/lobby';
}

/**
 * `waking`: the member database was waking up; `signed-in`: the browser already
 * has a member session; `retry`: anything else that stopped sign-in.
 */
export type SignInError = 'retry' | 'waking' | 'signed-in';

export function memberEntry(path: '/sign-in' | '/onboarding', destination: string, error?: SignInError): string {
  const params = new URLSearchParams();
  if (destination !== '/lobby') params.set('callbackUrl', destination);
  if (error) params.set('error', error);
  return params.size ? `${path}?${params}` : path;
}
