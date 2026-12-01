---
status: current-status
last_verified: 2026-12-01
---

# Individuals paging and saved-view performance

## Behavior and release

- Individuals table requests **50 rows**, with server-side filtering, sorting,
  counting and offset paging. Every allowlisted order ends with `id ASC`;
  null/blank sort values stay last in both directions.
- `GET /api/people` adds `sortBy`, `sortDirection`, and `projection=list`.
  The legacy `nameOrder` remains supported; an explicit `sortBy` wins.
  `projection=list` is a deliberate field allowlist, capped at 500 rows even
  if a caller asks for more. Omitted projection preserves existing people-read
  consumers. The response still satisfies `Person` (detail-only fields are
  optional); the precise projection is documented in the OpenAPI parameter.
- Sorting keys preserve existing saved-view keys: priority star, name, deceased
  status, home region, capacity tier, priority tier, last contacted, lifetime
  giving, last gift, open asks, active organization count, connection,
  newsletter, enthusiasm and owner. Database collation now determines text
  order rather than browser-specific `localeCompare`; names retain the existing
  case-insensitive SQL display-name fallback. ID breaks every tie.
- Contact/giving SELECT, WHERE and ORDER BY reuse the existing SQL expressions.
  Region and user labels share environment-neutral formatters with the UI.
  Owner ordering uses the ordinary picker visibility rule, falling back to IDs
  for unavailable owners, as the table does. Reference-label queries run only
  for their selected sort; no matching people are downloaded to sort.
- Inline editing needs only the four list enum fields. Detail links fetch the
  existing person-detail endpoint; merge loads full records only while open.
  A merge is blocked unless every selected detail loads successfully; failures
  show explicit retry/cancel controls rather than merging a partial selection.
  Page changes keep selected IDs; sorting starts at page 1 and retains selection.
  Filter/view changes retain their previous selection-clearing behavior.
  A stale persisted page is clamped using the server total.
- CSV continues to stream **all matching rows**, not just the current page.
  Its filtering and masking share the list boundary; list projection does not
  trim export fields. Kanban retains its existing 500-row bound and truncation
  notice, without applying table sort or connection/enthusiasm filters.
- The active-affiliation presence filter no longer references retired
  `people_entity_roles.funder_id`; funders use the current organization relation.
  No donor, giving, lifecycle or financial meaning changed.

**No schema change, migration, production SQL, credentials or account
provisioning is required.** Merge the code through the normal review process.
An eventual release is human-managed. Nothing was published for this work.

## Saved-view investigation and fix

The existing endpoint performs one indexed, visibility-scoped SELECT:
requested list key AND (team visibility OR caller owns it). It already has
list-key/visibility and creator indexes. Returning-user authentication resolves
the CRM user from the Clerk identity in the database; only adoption/provisioning
needs identity-provider calls. Authentication and all CRUD permission checks
are unchanged.

Contrary to the initial zero-freshness hypothesis, the shared QueryClient already
gave this hook **60 seconds** of freshness. Immediate remounts could therefore
already reuse views. The isolated SELECT/request was too small to justify a new
index or server cache.

The shared hook now explicitly uses **five minutes stale time**, ten minutes
garbage-collection time, and a query key containing list key, Clerk user ID and
Clerk session ID. It is disabled until a signed-in session is resolved, and
create/update/delete still invalidate and await the active query immediately.
All four list consumers receive this reuse. Finite staleness plus ordinary
mount/focus/reconnect refetching remains in place; a mounted idle page does not
poll. Changes from other users/tabs can appear on the next stale refetch rather
than immediately. This caches results, not authorization decisions.

Pinned preference keys now include the user. An old device-level pinned ID is
migrated only after the authorized response confirms visibility. Existing saved
view state blobs, column/filter defaults and sort keys are unchanged. A failed
request does not clear a valid pin; switching users/sessions cannot reuse another
session's private response.

## Benchmark method and limitations

Environment: isolated Replit Linux x86_64 development container, Node
v24.22.3, pnpm 10.26.1, local PostgreSQL dedicated `heliumdb_test` database.
HTTP is loopback to an ephemeral Express server with the **real people and
saved-view routers**. Authentication middleware alone is mocked with synthetic
identities; no Clerk users are provisioned. No development constituent rows or
production data are used or logged.

Fixture: 3,214 synthetic people with fixed-size synthetic notes and two saved
views. A separate 123-person fixture exercises non-null sort values and
relations. The benchmark predicates exclude that second fixture. Each request
gets one warm-up and five sequential measured samples. Bytes are uncompressed
UTF-8 JSON body bytes, not gzip transfer bytes. Totals remain 3,214 in both
people variants. Fixtures are cleaned up after the test.

The initial pre-edit baseline actually executed the original route. The final
run compares the retained full-detail route (`legacy`) and the new list
projection on the same database in the same process. The old browser sorted
the legacy result locally; browser sort/render time is **not** included.
The giving/contact cases measure whole-dataset SQL sort work even though only
50 rows are returned. Sparse synthetic relations are not representative of a
production communication or gift history.

### Initial pre-edit run

| Request | Median HTTP ms | Bytes | Rows |
|---|---:|---:|---:|
| Old Individuals full-list request | 144.19 | 4,613,758 | 3,214 |
| Old detail projection at limit 50 | 14.18 | 71,833 | 50 |
| Saved views | 1.43 | 506 | 2 |

HTTP sample milliseconds respectively:
`153.46,148.16,131.60,144.19,136.16`;
`14.11,19.02,13.90,25.36,14.18`;
`2.04,1.65,1.34,1.43,1.42`.
The old route ignored the then-unsupported projection/sort parameters on the
limit-50 diagnostic request, so that row is **not** a new-projection result.

### Final isolated before/after comparison

| Request | Median HTTP ms | Bytes | Rows | Median longest driver SQL span ms | Median JSON/send ms |
|---|---:|---:|---:|---:|---:|
| Legacy full list, limit 10,000 | 161.48 | 4,613,758 | 3,214 | 82.25 | 28.83 |
| Legacy detail projection, limit 50 | 15.31 | 71,833 | 50 | 12.14 | 0.59 |
| New list projection, priority tier descending | 11.05 | 35,733 | 50 | 8.25 | 0.40 |
| New list projection, lifetime giving descending | 20.82 | 35,733 | 50 | 18.67 | 0.44 |
| New list projection, last contacted descending | 24.71 | 35,733 | 50 | 21.86 | 0.39 |
| Saved views, cold request unchanged | 1.54 | 506 | 2 | 0.48 | 0.14 |

Compared with the same-run full-list request, the new priority-sort response
was 99.23% smaller and its median local HTTP time was 93.16% lower. Do not
apply that percentage to live latency.

HTTP samples by row:
`188.99,148.41,183.60,161.48,137.90`;
`16.69,15.31,16.38,14.74,14.89`;
`12.73,9.69,11.05,10.43,11.48`;
`19.07,17.95,20.96,27.08,20.82`;
`24.71,28.40,21.01,24.81,22.30`;
`2.27,1.46,1.54,1.45,1.59`.

Test-only instrumentation measures pool/driver query spans without recording SQL
or parameters and wraps `res.json` to time serialization plus synchronous send.
People requests issue two parallel queries (page and count); saved views issue
one. Median handler-before-JSON time was 111.76 ms legacy versus 9.16 ms for the
new priority sort. The corresponding driver spans were 82.25 and 8.25 ms:
the remainder includes validation, Drizzle row mapping, masking and scheduling,
not just projection. Driver spans include pool/driver overhead, not pure
PostgreSQL execution alone. Remaining HTTP time includes loopback transport,
fetch decoding and scheduling. Real authentication/network overhead is **not**
measured or inferred.

For saved views, cold-route differences (1.43 vs 1.54 ms) are noise, **not a
claimed improvement**. Hook tests advance the clock by 61 seconds: the old
one-minute policy would issue a second request; the new policy reuses the
response (zero extra rows/bytes/request). After five minutes a remount refetches.
CRUD invalidation also refetches while data is fresh.

**Authenticated live timing was unavailable and no production requests were
benchmarked.** The reported live 4.5-second/4.4 MB Individuals and 0.9–1.0-second
saved-view baselines are user-reported context, not comparable local results.
The signed-in UI was verified through component tests, not a signed-in browser
session; an unauthenticated preview can only establish that sign-in renders.

## Reproduce

From the repository root, with the normal development database configured:

```bash
pnpm --filter @workspace/api-server exec vitest run \
  src/__tests__/people-list-performance.integration.test.ts \
  --disableConsoleIntercept
pnpm --filter @workspace/wildflower-crm exec vitest run \
  src/pages/individuals.test.tsx src/hooks/use-saved-views.test.tsx
```

The API test setup provisions/targets the dedicated `_test` database and takes
the existing test lock. The benchmark refuses to seed a non-`_test` database.
Run benchmarks alone, not alongside the full suite or builds. It prints only
timings, counts and bytes. Do not supply a production database connection.

Coverage includes every sort in both directions across three pages with tied
values, totals, scalar/array/presence filters, anonymity, invalid sorts, caps,
out-of-range pages, full detail loading, all-matching CSV, saved-view read/write
visibility, restored sort/filter blobs, cross-page bulk selection, narrow inline
edits, Kanban bounds, stale-page correction, explicit errors, finite freshness,
mutation invalidation, pin migration and user/session switching.

## Final verification

- `pnpm check:codegen`: generated output matched.
- `pnpm check:full`: passed; the final frontend-only merge guard and test edits
  were additionally checked with `pnpm check:web`.
- `pnpm check:test-api`: 230 files passed, 2,072 tests passed, one skipped.
  A subsequent completion-validation run hit the documented intermittent
  parallel-test database deadlock in the existing QuickBooks multi-match test
  (`payment_units` insert). The original full run passed; that later run had
  229 files pass and one fail. No list/saved-view failure was reported. A clean
  completion-validation retry was requested without changing financial code.
- `pnpm check:test-web`: 58 files passed, 315 tests passed. The first run hit the
  new real-table component test's five-second timeout under parallel load; its
  explicit suite timeout was increased, then the full frontend suite passed.
- API and frontend production builds passed. Vite retained its existing
  large-chunk and component sourcemap warnings.
- Restarted managed API/web workflows. Health returned 200; unauthenticated
  people and saved-view requests returned 401. Preview screenshot showed the
  sign-in screen without application errors; no signed-in visual claim is made.
