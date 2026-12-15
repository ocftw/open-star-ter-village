import { AsyncLocalStorage } from 'node:async_hooks';
import PostgresAdapter from '@auth/pg-adapter';
import type { Pool } from 'pg';

const sessionLookups = new AsyncLocalStorage<{ failure?: unknown }>();

/**
 * Auth.js's session action catches every adapter error while it reads a
 * database session (`getSessionAndUser`, and the `updateSession` /
 * `deleteSession` that follow it) and answers "no session". A sleeping
 * database would then sign a member out: /account redirects to sign-in and
 * the lobby makes a guest, memory-only room. Run a session read inside this
 * scope so such a failure is rethrown and callers show the unavailable notice.
 */
export async function rethrowSessionLookupFailure<T>(read: () => Promise<T>): Promise<T> {
  const scope: { failure?: unknown } = {};
  const result = await sessionLookups.run(scope, read);
  if (scope.failure !== undefined) throw scope.failure;
  return result;
}

function recordingFailure<F extends (...args: never[]) => unknown>(method: F): F {
  return (async (...args: Parameters<F>) => {
    try {
      return await method(...args);
    } catch (error) {
      const scope = sessionLookups.getStore();
      if (scope && scope.failure === undefined) scope.failure = error;
      throw error;
    }
  }) as F;
}

export function memberAdapter(db: Pool): ReturnType<typeof PostgresAdapter> {
  const base = PostgresAdapter(db);
  return {
    ...base,
    getSessionAndUser: recordingFailure(base.getSessionAndUser!),
    updateSession: recordingFailure(base.updateSession!),
    deleteSession: recordingFailure(base.deleteSession!),
    async createUser(user) {
      const contactEmail = 'contactEmail' in user && typeof user.contactEmail === 'string' ? user.contactEmail : null;
      const { rows } = await db.query(
        `insert into users (contact_email) values ($1) returning id, name, email, "emailVerified", image`,
        [contactEmail],
      );
      return rows[0];
    },
  };
}
