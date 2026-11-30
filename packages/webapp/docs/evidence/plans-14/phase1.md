# plans #14 Phase 1: wrap bgio-postgres

Plan: [ben196888/plans#14](https://github.com/ben196888/plans/pull/14) v4,
approved head `ce406007`, merged as `f74485d0`. Parent: RFC
[#445](https://github.com/ocftw/open-star-ter-village/issues/445).

## BGIO-P1: decision record

- **Chosen path: wrap bgio-postgres.** Ben chose this on 2026-11-23 ("wrapper").
  The plan does not build its own adapter from scratch, and the InMemory export
  patch is not adopted.
- **The wrappers overlap.** The #530 writer,
  `MemberPostgresStore` in `src/server/persistence/memberStore.ts`, already
  extends bgio-postgres's `PostgresStore`. It is the plan's wrapper. This change
  keeps it and verifies it against the Phase 1 contract instead of replacing
  it. The first audit found no production gap. The review round then fixed
  two guard gaps in `memberStore.ts` and `matchesSql.ts` (equal-version
  `setState`, guest-host row deletion), described below.
- Phase 1 runs a single game-server instance with an async DB writer. It has no
  lease or ownership check and no `match_leases` table.

How the wrapper meets the contract:

- **Async.** `MemberPostgresStore` extends `PostgresStore`, which extends
  boardgame.io's `Async`, so `type()` returns `ASYNC`. Writes are awaited.
- **Conditional writes.** Every state write and every metadata write goes
  through `persist` → `writeRow`. That runs in one transaction:
  `select state_id … for update`, then `assertWritable(stored, next)`, then the
  update. A stored `state_id` ahead of the write throws `StaleStateError` and
  rolls back. An equal `state_id` (a metadata-only write) and any higher one
  (including skipped versions) are accepted. `assertWritable` is the only guard
  step, and it is `protected`, which leaves the BGIO-P4 seam for Phase 2.
- **Equal-version `setState` is a no-op, mirroring bgio-postgres.** bgio-postgres
  1.0.16 writes only when the stored `_stateID` is lower than the new one, and
  ignores an equal one. boardgame.io 0.50.2's `Master.onUpdate` calls
  `setState` with the same `_stateID` for an invalid, disallowed or game-over
  move, because the reducer returns the error state without incrementing it.
  So `setState` at the current `_stateID` changes nothing: no in-memory state,
  no appended log and no SQL. A lower one still throws `StaleStateError`.
  Metadata writes at the same `_stateID` go through `setMetadata` and are
  unaffected.
- **Guest-host row deletion uses the same guard.** When a rematch hands the
  match to a guest host, the row is deleted in a transaction that locks it,
  runs `assertWritable` against the `_stateID` the guest took over, and then
  issues `delete … where match_id = $1 and state_id <= $2`. A newer row is
  kept and the change is rejected with `StaleStateError`, the same path a
  stale metadata write takes. The diverged in-memory copy, including its host
  change, is dropped, so the next lookup reloads the row. The expected version
  is kept across transient-failure retries.
- **Member only.** `createMatch` reads the verified host from the
  `hostIdentity` AsyncLocalStorage that the host-token middleware sets. A guest
  host writes nothing and issues no SQL.

## Acceptance evidence

All tests below ran against a real PostgreSQL 17, with `TEST_DATABASE_URL` set.
This document cannot contain its own commit SHA. The tested product SHA, the
test totals and the real-database run results are recorded in the pull
request body.

| ID | Test file | Test name |
| --- | --- | --- |
| BGIO-P1 | this document | Decision record above |
| BGIO-P2 | `src/server/persistence/bgioPhase1.integration.test.ts` | `BGIO-P2: MemberPostgresStore is a boardgame.io StorageAPI.Async adapter` |
| BGIO-P2 | `src/server/persistence/bgioPhase1.integration.test.ts` | `BGIO-P2: a stale metadata-only write is rejected and leaves the row unchanged` |
| BGIO-P2 | `src/server/persistence/bgioPhase1.integration.test.ts` | `BGIO-P2: a stale setState is rejected and leaves the row unchanged` |
| BGIO-P2 | `src/server/persistence/bgioPhase1.integration.test.ts` | `BGIO-P2: a retry writing the latest state after skipped versions is accepted` |
| BGIO-P2 | `src/server/persistence/bgioPhase1.integration.test.ts` | `BGIO-P2: an equal-_stateID setState with a different payload and a deltalog leaves state, log and row unchanged` |
| BGIO-P2 | `src/server/persistence/bgioPhase1.integration.test.ts` | `BGIO-P2: a rematch guest-host change does not delete a newer row and is rejected as stale` |
| BGIO-P2 | `src/server/persistence/bgioPhase1.integration.test.ts` | `BGIO-P2: a rematch guest-host change deletes the row when it is not newer` |
| BGIO-P2 | `src/server/persistence/bgioPhase1.integration.test.ts` | `BGIO-P2: N moves over HTTP and socket commit versions 1..N once each, with no lease, owner or advisory lock and no match_leases table` |
| BGIO-P2 | `src/server/persistence/bgioPhase1.integration.test.ts` | `BGIO-P2: an invalid move over the socket leaves the stored row unchanged` |
| BGIO-P2 | `src/server/persistence/postgres.integration.test.ts` (#530) | `rejects stale writes, accepts skipped versions, and issues no lease or owner query (DB-C4)` |
| BGIO-P2 | `src/server/persistence/postgres.integration.test.ts` (#530) | `migrates idempotently to the accepted schema, with no match_leases table (DB-A3, DB-C1)` |
| BGIO-P2 | `src/server/persistence/memberStore.test.ts` (#530) | `MemberPostgresStore: _stateID guard (DB-C4)`: `rejects a state older than the stored one and never retries it`, `accepts a latest-state write that skips versions`, `issues only the row lock and the update in the write transaction (no lease or owner query)`, `folds a setState and its setMetadata into one write`, `ignores an equal-_stateID setState (invalid move replay): state, log and row unchanged, no SQL` |
| BGIO-P2 | `src/server/persistence/memberStore.test.ts` | `MemberPostgresStore: host changes and wipe (DB-P4, DB-A3)`: `does not delete a newer row on a guest takeover and rejects it as stale`, `keeps the takeover version across delete retries and keeps a row written after it` |
| BGIO-P3 | `src/server/persistence/bgioPhase1.integration.test.ts` | `BGIO-P3: a guest createMatch, joins and moves over the HTTP lobby change no table in the public schema` |
| BGIO-P3 | `src/server/persistence/bgioPhase1.integration.test.ts` | `BGIO-P3: a member createMatch over the HTTP lobby creates exactly one matches row and changes no other table` |
| BGIO-P3 | `src/server/persistence/postgres.integration.test.ts` (#530) | `unwrapped bgio-postgres stores a guest match; the wrapper stores nothing anywhere (DB-C1)` |
| BGIO-P3 | `src/server/persistence/postgres.integration.test.ts` (#530) | `restores a member match after a restart with the original credentials; guests have no row (DB-A2)` |
| BGIO-P3 | `src/server/persistence/memberStore.test.ts` (#530) | `MemberPostgresStore: member-only persistence (DB-C1, DB-A2)`: `writes no row and issues no SQL for a guest-hosted match`, `stores the full state of a member-hosted match in the matches row` |

The BGIO-P3 table counts cover every base table in `public` after all
migrations: `matches`, `osv_schema_migrations`, and the #531 member tables
`users`, `accounts`, `sessions`, and `verification_token`. The guest test also
captures every SQL statement after startup and asserts that the guest flow
issues no `insert`, `update`, `delete` or `merge` against any table. It stops
the server before checking, so deferred writes are included.

The N-moves test waits for each version on Bob, who is not optimistic for
Alice's moves. It records the `state_id` bound to every `update matches`
statement in the gameplay window and asserts the sequence is exactly 1..N.
Startup SQL, including the migration advisory lock, is cleared first, so the
check that gameplay transactions contain no advisory lock, lease or owner text
covers gameplay only. The server is stopped before the final checks.

Mutation check (local, not committed): making `assertWritable` a no-op fails
both stale-write tests. Persisting guest matches fails the guest BGIO-P3 test.
Removing the equal-version no-op fails three tests. Unguarding the guest-host
delete also fails three tests.

## Known limitations (deferred, not Phase 1 fixes)

These came from the Phase 1 review. They are recorded here and not fixed in
this change.

- **A metadata snapshot can lose its state version (review P2-2).** boardgame.io's
  `StorageAPI.setMetadata` has no caller-supplied expected version. A lobby
  metadata snapshot, such as a rematch join, that races a socket move is
  stamped with the current `_stateID`, so the equal-version check passes and
  newer metadata (for example `gameover`) can be overwritten. Fixing this needs
  an API-level change that carries the version of the metadata read into the
  write.
- **`wipe` can race a restore (review P2-4).** `wipe` removes the cache entry
  before PostgreSQL marks the row abandoned. A concurrent lookup can restore
  the still-visible row, and a later metadata write clears `abandoned_at`.
  Fixing it needs abandonment serialised with restore, plus a version-guarded
  abandon write.
- **A member create can report success without a row (review P2-5).** If the
  initial insert fails, the match is kept in memory as dirty and the lobby
  returns a match ID. Whether a durable member create must fail or retry
  belongs to the write-failure rule in
  [plans #7](https://github.com/ben196888/plans/pull/7).

## Deferred

- **BGIO-P4: Phase 2 leases (deferred, Ben 2026-11-23).** This adds an
  unexpired-owner check in `assertWritable`, inside the same write transaction,
  plus guest lease-only rows, through a later `match_leases` migration. Phase 1
  adds no lease or owner logic and no tests for it.
- **BGIO-P5: InMemory export patch (fallback, not chosen).** It applies only if
  Ben reverts to Sync/InMemory. There is no boardgame.io patch; `patches/` holds
  only the unrelated `next` patch.
- **BGIO-P6: save-before-broadcast `Master`.** Tracked under
  [plans #7](https://github.com/ben196888/plans/pull/7). The existing
  `PersistentMaster` from #530 (`src/server/persistence/persistentMaster.ts`)
  is untouched here. It is covered by #530's `persistentMaster.test.ts`
  (DB-C7, DB-C8).
