import { cookies } from 'next/headers';
import NextAuth, { AuthError, type NextAuthConfig, type Session } from 'next-auth';
import type { Pool } from 'pg';
import { memberAdapter, rethrowSessionLookupFailure } from './adapter';
import { memberCallback } from '@/lib/memberCallback';
import { memberDatabase, memberFeaturesEnabled } from './database';
import { memberProviders } from './providers';

export const SESSION_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;
export const SESSION_COOKIE_NAME = 'authjs.session-token';
export const SECURE_SESSION_COOKIE_NAME = `__Secure-${SESSION_COOKIE_NAME}`;

/**
 * A label for logs that never carries the message, email or tokens. Auth.js
 * class names are minified in production builds; its `type` is stable.
 */
export function memberErrorType(error: unknown): string {
  if (error instanceof AuthError) return error.type;
  return error instanceof Error ? error.name : 'Unknown';
}

/** The Auth.js configuration for the member database (exported for tests). */
export function memberAuthConfig(db: Pool): NextAuthConfig {
  return {
    adapter: memberAdapter(db),
    providers: memberProviders(),
    session: { strategy: 'database', maxAge: SESSION_MAX_AGE_SECONDS },
    pages: { signIn: '/sign-in', error: '/sign-in' },
    callbacks: {
      session({ session, user }) {
        const nickname = 'nickname' in user && typeof user.nickname === 'string' ? user.nickname : null;
        return { expires: session.expires, user: { id: user.id, nickname } };
      },
    },
    events: {
      async signIn({ user }) {
        await db.query('update users set last_seen_at = now() where id = $1', [user.id]);
      },
    },
    logger: {
      error: (error) => console.error('Member authentication failed', { type: memberErrorType(error) }),
      warn: () => console.warn('Member authentication configuration warning'),
      debug: () => {},
    },
  };
}

export const { handlers, auth, signIn, signOut } = NextAuth(async () => memberAuthConfig(await memberDatabase()));

declare module 'next-auth' {
  interface Session {
    user: { id: string; nickname: string | null };
  }
}

export async function currentMember(): Promise<Session['user'] | undefined> {
  if (!memberFeaturesEnabled() || !process.env.AUTH_SECRET) return undefined;
  const requestCookies = cookies();
  if (!requestCookies.get(SESSION_COOKIE_NAME)?.value && !requestCookies.get(SECURE_SESSION_COOKIE_NAME)?.value) {
    return undefined;
  }
  // A failed lookup throws (callers show the unavailable notice); it is never "signed out".
  return (await rethrowSessionLookupFailure(() => auth()))?.user;
}

export async function leaveMemberSession() {
  'use server';
  if (memberFeaturesEnabled() && process.env.AUTH_SECRET) await signOut({ redirectTo: '/lobby' });
}

/** Signs out and returns to the page the header was on (anything unsafe falls back to `/lobby`). */
export async function leaveMemberSessionTo(destination: string) {
  'use server';
  if (memberFeaturesEnabled() && process.env.AUTH_SECRET) await signOut({ redirectTo: memberCallback(destination) });
}
