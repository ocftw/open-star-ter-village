import { randomUUID } from 'node:crypto';
import type { AdapterUser } from 'next-auth/adapters';
import { Client } from 'pg';
import { memberAdapter } from './adapter';
import { memberDatabase } from './database';
import { memberProviders } from './providers';

jest.mock('next-auth/providers/google', () => ({
  __esModule: true, default: (options: object) => ({ id: 'google', type: 'oidc', ...options }),
}));
jest.mock('next-auth/providers/github', () => ({
  __esModule: true, default: (options: object) => ({ id: 'github', type: 'oauth', ...options }),
}));

const databaseURL = process.env.TEST_DATABASE_URL;
const testDb = databaseURL ? test : test.skip;

/**
 * A database of its own: database.test.ts holds the migration advisory lock
 * (scoped per database) on purpose, which would otherwise block this
 * suite's migration when Jest runs them in parallel workers.
 */
async function isolatedDatabaseURL(base: string): Promise<string> {
  const url = new URL(base);
  const name = `${url.pathname.slice(1)}_adapter`;
  const admin = new Client({ connectionString: base });
  await admin.connect();
  try {
    const { rowCount } = await admin.query('select 1 from pg_database where datname = $1', [name]);
    if (!rowCount) await admin.query(`create database "${name.replaceAll('"', '""')}"`).catch((error: { code?: string }) => {
      if (error.code !== '42P04') throw error;
    });
  } finally {
    await admin.end();
  }
  url.pathname = `/${name}`;
  return url.toString();
}

testDb('signs in first and returning Google and GitHub accounts separately with an equal email', async () => {
  const isolatedURL = await isolatedDatabaseURL(databaseURL!);
  jest.replaceProperty(process, 'env', { ...process.env, DATABASE_URL: isolatedURL, MATCH_PERSISTENCE: 'member' });
  const db = await memberDatabase();
  const adapter = memberAdapter(db);
  const userIds: string[] = [];
  const [google, github] = memberProviders({
    NODE_ENV: 'test', AUTH_GOOGLE_ID: 'double', AUTH_GOOGLE_SECRET: 'double',
    AUTH_GITHUB_ID: 'double', AUTH_GITHUB_SECRET: 'double',
  }) as unknown as Array<{
    id: string;
    type: 'oidc' | 'oauth';
    profile: (profile: object) => AdapterUser & { contactEmail: string };
    account: (tokens: object) => object;
  }>;
  const email = `${randomUUID()}@example.test`;
  const sharedProfile = { email, name: 'Private Profile Name' };
  const providerProfiles = [
    { provider: google, raw: { ...sharedProfile, sub: randomUUID(), picture: 'private-google-image', email_verified: true } },
    { provider: github, raw: { ...sharedProfile, id: randomUUID(), avatar_url: 'private-github-image' } },
  ];

  try {
    for (const { provider, raw } of providerProfiles) {
      const profile = provider.profile(raw);
      const account = { provider: provider.id, providerAccountId: profile.id, type: provider.type };
      expect(await adapter.getUserByAccount!(account)).toBeNull();
      expect(await adapter.getUserByEmail!(email)).toBeNull();
      const first = await adapter.createUser!({ ...profile, emailVerified: null });
      userIds.push(first.id);
      await adapter.linkAccount!({
        ...provider.account({ access_token: 'private-access-token', id_token: 'private-id-token' }),
        ...account, userId: first.id,
      });

      const returning = await adapter.getUserByAccount!(account);
      expect(returning).toMatchObject({ id: first.id, name: null, image: null, email: null, contact_email: email });
      const sessionToken = randomUUID();
      const expires = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
      await adapter.createSession!({ sessionToken, userId: first.id, expires });
      expect(await adapter.getSessionAndUser!(sessionToken)).toMatchObject({ session: { expires }, user: { id: first.id } });
      await adapter.deleteSession!(sessionToken);
      expect(await adapter.getSessionAndUser!(sessionToken)).toBeNull();
    }
    expect(new Set(userIds).size).toBe(2);
    const { rows } = await db.query(`select provider, access_token, id_token from accounts
      where "userId" = any($1::text[]) order by provider`, [userIds]);
    expect(rows).toEqual([
      { provider: 'github', access_token: null, id_token: null },
      { provider: 'google', access_token: null, id_token: null },
    ]);
  } finally {
    try {
      await db.query('delete from users where id = any($1::text[])', [userIds]);
    } finally {
      await db.end();
      jest.restoreAllMocks();
    }
  }
});
