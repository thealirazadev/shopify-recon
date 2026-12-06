# Testing: shopify-recon

## Strategy

- **The pure core carries the guarantees, so it gets exhaustive unit tests.** `money.ts`,
  `dates.ts`, `match.ts`, `rollup.ts`, `anomalies.ts`, and the CSV builder are pure functions;
  every branch and boundary in them is unit-tested. If a correctness claim in
  `docs/architecture.md` cannot be traced to a test, the claim is not done.
- **The sync engine gets integration tests against a stubbed GraphQL client.** Fixture files
  hold recorded-shape responses (payout pages, transaction pages, order pages, cost
  extensions). Tests run the real engine code with a real SQLite database file (fresh per
  test) and assert row-level outcomes: idempotency, crash recovery, cursor advancement,
  claim/supersede behavior. No test ever calls the real Admin API.
- **Loaders and actions get request-level tests** with `authenticate.admin` mocked to a fixed
  session: filters, pagination, shop scoping (foreign ids -> `NOT_FOUND`), action validation,
  conflict paths, and the error envelope shape.
- **Manual end-to-end happens on a dev store**: OAuth, embedded rendering, real sync against
  seeded orders, webhook delivery. This is the only layer not automated, because it requires
  Shopify infrastructure, and it has not been run yet.

### What exists today

- Unit: `money.test.ts`, `dates.test.ts`, `diff.test.ts`, `match.test.ts` (every state and
  reason, refund sign handling, refund disambiguation, determinism), `rollup.test.ts` (each
  total, variance sign, every `reconStatus` condition, foreign-currency lines),
  `anomalies.test.ts` (each rule firing and not firing, fee band edges, aging boundary), and
  `sync/throttle.test.ts` (pacing and the single `THROTTLED` retry).
- Integration: `sync/sync.test.ts` (idempotency, crash recovery, watermarks, claims and
  supersedes, and the reconciliation pass end to end from fixture pages to discrepancy rows,
  including auto-resolve, reopen, and survival of a manual resolution, against a real SQLite file
  and a stubbed executor) and `sync/poller.test.ts`. `lib/discrepancies.test.ts` covers the
  queue's decision table.
- `lib/csv.test.ts` covers the journal: the contract's example byte for byte, adjustment and
  variance sides, zero-decimal currencies, failed payouts, the injection guard, references, the
  export range, and an unbalanced set throwing.
- Not yet covered: route-level tests. The list below is the target coverage.

### What to cover

Unit:
- Money: exponent table (2/0/3), exact parse/format round-trips, over-long fraction throws,
  unknown currency throws, mixed-currency sum throws, negative amounts, BigInt bounds.
- Dates: `payoutDate` across timezones, DST spring/fall days, range boundaries at month edges.
- Match: every state and reason; amount sign handling for refunds; unknown types categorized
  as adjustment; determinism (same input, same output, any order).
- Rollup: each total, variance sign, every `reconStatus` condition, skip on unstamped payouts.
- Anomalies: each rule firing and not firing; fee band boundaries at exactly the edge and one
  minor unit outside; aging window boundary day.
- CSV: balanced row set, sign conventions, zero-decimal currencies, injection guard, unbalanced
  set throws.
- Throttle pacing core: sleep computation from cost feedback, retry-once on THROTTLED.

Integration (stubbed client + real SQLite):
- Full sync from empty: counts match fixtures; second run changes zero rows.
- Crash mid-payout-transactions: refetch from page one, convergence, no duplicates.
- Watermark and overlap behavior; non-terminal payout refresh flips status.
- Claim: concurrent trigger conflict; stale heartbeat supersede.
- Recon after sync: end-to-end from fixture data to discrepancy rows; auto-resolve; manual
  resolution survival.

Route level:
- Payout list filters and pagination; payout detail line filter; discrepancy resolve/reopen/
  annotate including double-submit; settings validation; export routes (headers, filename,
  `CONFLICT` on pending payouts); every JSON error matches the envelope.

## Exact commands

```bash
npm test                 # full Vitest suite
npm test -- --watch      # watch mode
npm test -- money        # single file by name filter
npm run typecheck        # tsc --noEmit
npm run lint             # eslint
```

First-time setup:

```bash
npm install
cp .env.example .env     # fill Shopify app credentials
npx prisma migrate dev
npm run dev              # shopify app dev (tunnels to the dev store)
```

## CI

`.github/workflows/ci.yml` runs on every push to `main` and every pull request against `main`, on
Node 22:

1. `npm ci`
2. `npm run prisma:generate`
3. `npm run lint`
4. `npm run typecheck`
5. `npm test` (`vitest run`)
6. `npm run build`

The suite needs no Shopify credentials; anything requiring a real store stays manual. There is
no coverage threshold.
