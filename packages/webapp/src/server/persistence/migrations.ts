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
  {
    // Game history survives a restart (`log`, written with `state`), and seat
    // credentials are stored as `sha256:<hex>` instead of plaintext. Existing
    // rows start with an empty log: none was ever saved.
    id: '0005_match_log_and_hashed_credentials',
    sql: `
alter table matches add column log jsonb not null default '[]'::jsonb;

-- The same value as seatCredentialHash() in TypeScript (match_seats.credential_hash):
-- a plaintext credential is hashed, a stored 'sha256:<hex>' yields its hex.
create function osv_seat_credential_key(t text) returns text language sql immutable as $$
  select case
    when t ~ '^sha256:[0-9a-f]{64}$' then substr(t, 8)
    else encode(sha256(convert_to('osv-seat-credential:' || t, 'UTF8')), 'hex')
  end
$$;
create function osv_seat_credential_stored(t text) returns text language sql immutable as $$
  select 'sha256:' || osv_seat_credential_key(t)
$$;

-- Same rules as before, but a credential that only changed from plaintext to
-- its hash is the same seat, not a new occupant.
create or replace function sync_match_seats() returns trigger language plpgsql as $$
begin
  delete from match_seats s where s.match_id = new.match_id
    and osv_seat_credential_key(new.metadata->'players'->s.player_id->>'credentials')
      is distinct from osv_seat_credential_key(old.metadata->'players'->s.player_id->>'credentials')
    and not (
      coalesce(new.metadata->'players'->'0'->'data'->>'promotedFromSeat' = s.player_id, false)
      and osv_seat_credential_key(new.metadata->'players'->'0'->>'credentials')
        is not distinct from osv_seat_credential_key(old.metadata->'players'->s.player_id->>'credentials')
    );
  update match_seats set player_id = '0'
    where match_id = new.match_id
      and player_id = new.metadata->'players'->'0'->'data'->>'promotedFromSeat'
      and osv_seat_credential_key(old.metadata->'players'->player_id->>'credentials')
        = osv_seat_credential_key(new.metadata->'players'->'0'->>'credentials')
      and osv_seat_credential_key(new.metadata->'players'->player_id->>'credentials') is distinct from
        osv_seat_credential_key(old.metadata->'players'->player_id->>'credentials');
  return null;
end;
$$;

update matches m set metadata = jsonb_set(m.metadata, '{players}', (
  select coalesce(jsonb_object_agg(e.key, case
    when jsonb_typeof(e.value->'credentials') = 'string'
      then jsonb_set(e.value, '{credentials}', to_jsonb(osv_seat_credential_stored(e.value->>'credentials')))
    else e.value end), '{}'::jsonb)
  from jsonb_each(m.metadata->'players') e
))
where jsonb_typeof(m.metadata->'players') = 'object';

update matches m set metadata = jsonb_set(m.metadata, '{osvRematch,joins}', (
  select coalesce(jsonb_agg(case
    when jsonb_typeof(j.value->'credential') = 'string'
      then jsonb_set(j.value, '{credential}', to_jsonb(osv_seat_credential_stored(j.value->>'credential')))
    else j.value end order by j.ord), '[]'::jsonb)
  from jsonb_array_elements(m.metadata->'osvRematch'->'joins') with ordinality j(value, ord)
))
where jsonb_typeof(m.metadata->'osvRematch'->'joins') = 'array';
`,
  },
  {
    // Match history: a finished match keeps the seat links of members who leave
    // after the end, so it stays in their record. Leaving mid-game still deletes
    // the link (the app deletes it in the write itself when the leave and the
    // final state land together, see MemberStore). Only deploy this once every
    // game server has the "no join after the end" check, and roll back with a
    // migration that restores the 0005 function (README "Match history").
    id: '0006_keep_finished_match_seats',
    sql: `
create or replace function sync_match_seats() returns trigger language plpgsql as $$
begin
  delete from match_seats s where s.match_id = new.match_id
    and not new.is_gameover
    and osv_seat_credential_key(new.metadata->'players'->s.player_id->>'credentials')
      is distinct from osv_seat_credential_key(old.metadata->'players'->s.player_id->>'credentials')
    and not (
      coalesce(new.metadata->'players'->'0'->'data'->>'promotedFromSeat' = s.player_id, false)
      and osv_seat_credential_key(new.metadata->'players'->'0'->>'credentials')
        is not distinct from osv_seat_credential_key(old.metadata->'players'->s.player_id->>'credentials')
    );
  update match_seats set player_id = '0'
    where match_id = new.match_id
      and player_id = new.metadata->'players'->'0'->'data'->>'promotedFromSeat'
      and osv_seat_credential_key(old.metadata->'players'->player_id->>'credentials')
        = osv_seat_credential_key(new.metadata->'players'->'0'->>'credentials')
      and osv_seat_credential_key(new.metadata->'players'->player_id->>'credentials') is distinct from
        osv_seat_credential_key(old.metadata->'players'->player_id->>'credentials');
  return null;
end;
$$;
`,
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
