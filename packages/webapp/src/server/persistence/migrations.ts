/**
 * Schema migrations, compiled into dist with the server so the runtime image
 * needs no extra files. Each runs once, in order, under an advisory lock;
 * running the set again is a no-op. Phase 2 (`match_leases`) is a later entry.
 */
export interface Migration {
  id: string;
  sql: string;
}

export const MIGRATIONS_TABLE = 'osv_schema_migrations';
/** Arbitrary constant key for pg_advisory_xact_lock; serializes migrators. */
export const MIGRATION_LOCK_KEY = 445_001;

export const MIGRATIONS: readonly Migration[] = [
  {
    id: '0001_matches',
    sql: `
create table matches (
  match_id      text primary key,
  game_name     text not null,
  game_version  text not null,
  host_user_id  text not null,
  state         jsonb not null,
  initial_state jsonb not null,
  metadata      jsonb not null,
  result        jsonb,
  state_id      integer not null,
  is_gameover   boolean not null default false,
  abandoned_at  timestamptz,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
) with (fillfactor = 70);
create index matches_active_idx on matches (game_name) where is_gameover = false;
create index matches_host_idx on matches (host_user_id, created_at);
`,
  },
  {
    id: '0002_member_accounts',
    sql: `
create table users (
  id                text primary key default gen_random_uuid()::text,
  name              text check (name is null),
  email             text check (email is null),
  "emailVerified"   timestamptz,
  image             text check (image is null),
  contact_email     text,
  nickname          text,
  marketing_opt_in  boolean not null default false,
  consent_version   text,
  opt_in_at         timestamptz,
  created_at        timestamptz not null default now(),
  last_seen_at      timestamptz not null default now()
);
create table accounts (
  id                  bigint generated always as identity primary key,
  "userId"            text not null unique references users(id) on delete cascade,
  provider            text not null,
  type                text not null,
  "providerAccountId" text not null,
  access_token        text,
  expires_at          integer,
  refresh_token       text,
  id_token            text,
  scope               text,
  session_state       text,
  token_type          text,
  unique (provider, "providerAccountId")
);
create table sessions (
  id             bigint generated always as identity primary key,
  "userId"       text not null references users(id) on delete cascade,
  expires        timestamptz not null,
  "sessionToken" text not null unique
);
create index sessions_user_idx on sessions ("userId");
create table verification_token (
  identifier text not null,
  token      text not null,
  expires    timestamptz not null,
  primary key (identifier, token)
);
`,
  },
  {
    // #452 MEM-A6: member seat links, plus the planned matches.host_user_id
    // foreign key. Older rows may carry synthetic host IDs without a users row
    // (development/test data), so the key is added NOT VALID: new and changed
    // host IDs are checked, no snapshot is deleted or rewritten. It is
    // validated here only when no orphan exists; otherwise it stays NOT VALID
    // and startup continues (README "Member seat links" has the manual step).
    id: '0003_match_seats',
    sql: `
create table match_seats (
  match_id  text not null references matches(match_id) on delete cascade,
  player_id text not null,
  user_id   text not null references users(id) on delete cascade,
  linked_at timestamptz not null default now(),
  join_request_hash text,
  primary key (match_id, player_id),
  unique (match_id, user_id)
);
create index match_seats_user_idx on match_seats (user_id);
-- An unoccupied seat can be claimed again. A rematch promotion instead
-- carries the same credential to seat 0, so move its binding with it.
create function sync_match_seats() returns trigger language plpgsql as $$
begin
  delete from match_seats s where s.match_id = new.match_id
    and (new.metadata->'players'->s.player_id->>'credentials')
      is distinct from (old.metadata->'players'->s.player_id->>'credentials')
    and not (
      coalesce(new.metadata->'players'->'0'->'data'->>'promotedFromSeat' = s.player_id, false)
      and (new.metadata->'players'->'0'->>'credentials')
        is not distinct from (old.metadata->'players'->s.player_id->>'credentials')
    );
  update match_seats set player_id = '0'
    where match_id = new.match_id
      and player_id = new.metadata->'players'->'0'->'data'->>'promotedFromSeat'
      and old.metadata->'players'->player_id->>'credentials' = new.metadata->'players'->'0'->>'credentials'
      and new.metadata->'players'->player_id->>'credentials' is distinct from
        old.metadata->'players'->player_id->>'credentials';
  return null;
end;
$$;
create trigger sync_match_seats after update of metadata on matches
  for each row when (old.metadata->'players' is distinct from new.metadata->'players')
  execute function sync_match_seats();

lock table matches, users in share row exclusive mode;
do $$
declare
  has_orphans boolean;
begin
  select exists (
    select 1 from matches m where not exists (select 1 from users u where u.id = m.host_user_id)
  ) into has_orphans;
  alter table matches add constraint matches_host_user_fk
    foreign key (host_user_id) references users(id) not valid;
  if has_orphans then
    raise warning 'matches_host_user_fk left NOT VALID: some host_user_id values have no users row';
  else
    alter table matches validate constraint matches_host_user_fk;
  end if;
end;
$$;
`,
  },
  {
    // Member join replay: the hash of the seat credential a link was made
    // for, so a replay after a restart or reload can check that the seat's
    // current credential is still that one (see rematch.ts). Older links stay
    // null and are never replayed; the seat-link route still recovers them.
    id: '0004_match_seat_credential_hash',
    sql: `alter table match_seats add column credential_hash text;`,
  },
];

/** Run inside a transaction so concurrent web and game server starts share the same lock. */
export async function applyMigrations(
  query: (sql: string, bind?: string[]) => Promise<unknown>,
  readApplied: (sql: string) => Promise<{ id: string }[]>,
): Promise<void> {
  await query(`select pg_advisory_xact_lock(${MIGRATION_LOCK_KEY})`);
  await query(
    `create table if not exists ${MIGRATIONS_TABLE} (id text primary key, applied_at timestamptz not null default now())`,
  );
  const applied = new Set((await readApplied(`select id from ${MIGRATIONS_TABLE}`)).map(({ id }) => id));
  for (const migration of MIGRATIONS) {
    if (applied.has(migration.id)) continue;
    await query(migration.sql);
    await query(`insert into ${MIGRATIONS_TABLE} (id) values ($1)`, [migration.id]);
  }
}
