import type { NextAuthConfig } from 'next-auth';
import GitHub from 'next-auth/providers/github';
import Google from 'next-auth/providers/google';
import { memberFeaturesEnabled } from './database';

export function isTestLoginEnabled(): boolean {
  return process.env.NODE_ENV !== 'production' && process.env.AUTH_TEST_LOGIN === '1';
}

/** Providers answer failed profile requests with an error body, so a missing ID must not become an account. */
function accountId(value: unknown): string {
  if (typeof value === 'string' && value !== '') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value);
  throw new Error('The OAuth profile has no account ID');
}

function privateProfile(id: unknown, contactEmail?: string | null) {
  return { id: accountId(id), name: null, email: null, image: null, contactEmail: contactEmail ?? null };
}

export function memberProviders(env = process.env): NextAuthConfig['providers'] {
  const providers: NextAuthConfig['providers'] = [];
  if (env.AUTH_GOOGLE_ID && env.AUTH_GOOGLE_SECRET) {
    providers.push(Google({
      clientId: env.AUTH_GOOGLE_ID,
      clientSecret: env.AUTH_GOOGLE_SECRET,
      profile: ({ sub, email, email_verified }) => privateProfile(sub, email_verified ? email : null),
      account: () => ({}),
    }));
  }
  if (env.AUTH_GITHUB_ID && env.AUTH_GITHUB_SECRET) {
    providers.push(GitHub({
      clientId: env.AUTH_GITHUB_ID,
      clientSecret: env.AUTH_GITHUB_SECRET,
      profile: ({ id, email }) => privateProfile(id, email),
      account: () => ({}),
    }));
  }
  return providers;
}

export function memberSignInOptions() {
  const authEnabled = memberFeaturesEnabled() && Boolean(process.env.AUTH_SECRET);
  return {
    authEnabled,
    providers: authEnabled ? memberProviders() : [],
    showTestLogin: authEnabled && isTestLoginEnabled(),
  };
}
