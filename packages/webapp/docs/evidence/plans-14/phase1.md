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
  it. The audit found no production gap, so `memberStore.ts` and
  `matchesSql.ts` are unchanged.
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
- **Member only.** `createMatch` reads the verified host from the
  `hostIdentity` AsyncLocalStorage that the host-token middleware sets. A guest
  host writes nothing and issues no SQL.

## Acceptance evidence

All tests below ran against a real PostgreSQL 17, with `TEST_DATABASE_URL` set.

| ID | Test file | Test name |
| --- | --- | --- |
| BGIO-P1 | this document | Decision record above |
| BGIO-P2 | `src/server/persistence/bgioPhase1.integration.test.ts` | `BGIO-P2: MemberPostgresStore is a boardgame.io StorageAPI.Async adapter` |
| BGIO-P2 | `src/server/persistence/bgioPhase1.integration.test.ts` | `BGIO-P2: a stale metadata-only write is rejected and leaves the row unchanged` |
| BGIO-P2 | `src/server/persistence/bgioPhase1.integration.test.ts` | `BGIO-P2: a stale setState is rejected and leaves the row unchanged` |
| BGIO-P2 | `src/server/persistence/bgioPhase1.integration.test.ts` | `BGIO-P2: a retry writing the latest state after skipped versions is accepted` |
| BGIO-P2 | `src/server/persistence/bgioPhase1.integration.test.ts` | `BGIO-P2: N moves over HTTP and socket apply once each, with no lease or owner query and no match_leases table` |
| BGIO-P2 | `src/server/persistence/postgres.integration.test.ts` (#530) | `rejects stale writes, accepts skipped versions, and issues no lease or owner query (DB-C4)` |
| BGIO-P2 | `src/server/persistence/postgres.integration.test.ts` (#530) | `migrates idempotently to the accepted schema, with no match_leases table (DB-A3, DB-C1)` |
| BGIO-P2 | `src/server/persistence/memberStore.test.ts` (#530) | `MemberPostgresStore: _stateID guard (DB-C4)`: `rejects a state older than the stored one and never retries it`, `accepts a latest-state write that skips versions`, `issues only the row lock and the update in the write transaction (no lease or owner query)`, `folds a setState and its setMetadata into one write` |
| BGIO-P3 | `src/server/persistence/bgioPhase1.integration.test.ts` | `BGIO-P3: a guest createMatch, joins and moves over the HTTP lobby change no table in the public schema` |
| BGIO-P3 | `src/server/persistence/bgioPhase1.integration.test.ts` | `BGIO-P3: a member createMatch over the HTTP lobby creates exactly one matches row and changes no other table` |
| BGIO-P3 | `src/server/persistence/postgres.integration.test.ts` (#530) | `unwrapped bgio-postgres stores a guest match; the wrapper stores nothing anywhere (DB-C1)` |
| BGIO-P3 | `src/server/persistence/postgres.integration.test.ts` (#530) | `restores a member match after a restart with the original credentials; guests have no row (DB-A2)` |
| BGIO-P3 | `src/server/persistence/memberStore.test.ts` (#530) | `MemberPostgresStore: member-only persistence (DB-C1, DB-A2)`: `writes no row and issues no SQL for a guest-hosted match`, `stores the full state of a member-hosted match in the matches row` |

The BGIO-P3 table counts cover every base table in `public` after all
migrations: `matches`, `osv_schema_migrations`, and the #531 member tables
`users`, `accounts`, `sessions`, and `verification_token`.

Mutation check (local, not committed): making `assertWritable` a no-op fails
both stale-write tests. Persisting guest matches fails the guest BGIO-P3 test.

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
