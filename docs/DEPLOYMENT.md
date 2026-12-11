# RoundWatch production deployment runbook

RoundWatch is currently deployed on Render at `https://roundwatch-api.onrender.com`. This runbook separates the already-proven production baseline from the procedure for deploying a new version. It does not authorize a paid MainNet action.

## Research mode release

Research mode is the default when `ROUNDWATCH_OPERATING_MODE` is absent.
Explicit `research` selects the same behavior. The API blocks new watch creation
and x402 settlement, and `GET /demo` serves a free simulation. Existing status,
exact recovery, polling, and reconciliation remain available. Only the exact
value `paid` enables payment operations. Any other configured value, including
an empty value, stops startup. Read `GET /health` on the deployed revision to
confirm research mode. The proof and paid preflight below record historical
evidence and document controlled paid operation.

For Linux CI verification, keep the backend review branch separate from `main`
and open a draft PR only after approval. Verify Render PR previews are off or
use `[skip preview]` in the initial PR title. Put `[skip netlify]` in the newest
backend commit message and in that PR title to suppress Netlify branch builds
and Deploy Previews while retaining GitHub Actions verification.

After release approval and CI, record the current Render deploy, take a
SQLite-consistent backup, and verify exact recovery for representative existing
obligations. Turn Render auto-deploy off before merging to the linked branch.
Keep Netlify auto-publishing on hold and restrict or skip public previews until
the API mode is verified. In `roundwatch-api`, set
`ROUNDWATCH_OPERATING_MODE=research` with **Save only**, then use **Deploys →
Manual Deploy → Deploy a specific commit** for the approved candidate.
Keep `ROUNDWATCH_NETWORK=mainnet`, the existing
`/data/roundwatch.sqlite`, and the `/ready` health check. A disk-backed redeploy
can briefly interrupt traffic. Wait for the selected deploy to become live.
Confirm `/health` reports research, `/ready` is healthy, and unsigned
`POST /v1/watch` returns `503 watch_creation_disabled` without a payment
challenge. Check the free demo, existing-watch status, exact recovery, and MCP
and discovery metadata before publishing any change to the availability claim.

On rollback, select a verified research-capable deploy to keep purchase intake
closed. For the first research release, keep the website publication on hold
and fix forward if no known-safe research artifact exists. A rollback to a
pre-research image reopens the paid implementation and requires separate
authorization. Render's dashboard rollback uses the target deploy's environment
and keeps the current disk. Recheck the running mode and auto-deploy settings
after any rollback. Returning to paid operation
with the research-capable image requires explicit approval and a standard deploy
with `ROUNDWATCH_OPERATING_MODE=paid`.

## Proven production baseline

As of **2026-09-16**:

- Render serves the API over HTTPS;
- `ROUNDWATCH_NETWORK=mainnet` selects Algorand MainNet and Circle USDC ASA `31566704`;
- SQLite is stored at `/data/roundwatch.sqlite` on a persistent disk;
- `GET /health` is the liveness signal and returns `{ "status": "ok", "purpose": "liveness", "network": "mainnet" }`;
- `GET /ready` is the durable-service readiness signal;
- unpaid `POST /v1/watch` advertises the correct MainNet x402 requirements;
- one explicitly authorized `0.001 USDC` service purchase settled on MainNet;
- its durable watch later matched a separate exact MainNet invoice transfer;
- Bazaar and challenge attribution were observed; and
- correctness-hardening merge commit `69afd9dc070a7f9c12206b038f117cc1f2b3fdb3` auto-deployed successfully, with the pre-existing matched watch unchanged afterward.

No second paid E2E was run after the correctness patch. Routine deployment verification should remain free.

## Container and process model

The root `Dockerfile` uses Node 24.14.0 and pnpm 12.3.4, installs the frozen workspace lockfile, and starts `apps/server` through `tsx`. The container exposes port 4021 and uses `/ready`, not liveness-only `/health`, for its internal health check.

Render must use **`/ready` as the service Health Check Path** as well. The repository does not contain a Render Blueprint/`render.yaml`, so this setting is managed in the Render Dashboard rather than source control. Configure `roundwatch-api → Settings → Health Check Path` to `/ready`. Keep `/health` as a lightweight process-liveness endpoint only.

The hosting platform terminates HTTPS and supplies `PORT`. One application process runs the API, settlement reconciler, watch poller, and local SQLite connection. Do not scale this image horizontally without first designing shared durable state and worker coordination.

## Required MainNet environment

This source emits canonical x402 network IDs: MainNet `algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73k` and TestNet `algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe`. The GoPlausible metadata snapshot observed on 2026-10-30 advertised these IDs alongside legacy full-hash aliases. Metadata and offline challenge tests do not prove hosted verification or settlement. The earlier live proof used legacy IDs.

Do not rewrite historical SQLite network fields or MainNet checkpoint networks as part of this transition. Reconciliation recognizes the two explicit canonical/legacy pairs and retains persisted network spellings; all other immutable settlement checks remain in force. Existing checkpoints must use the free recovery path, with no new watch purchase. Ship the shared `apps/algorand-networks.ts` module with the server (the Dockerfile includes it). Existing dependency-security gates still apply.

```env
ROUNDWATCH_NETWORK=mainnet
ROUNDWATCH_OPERATING_MODE=research
AVM_ADDRESS=EQPLN32HPLPGBCNPOZUL6BL34CTNQGT3VAAMNAJWSIZGQ5CUNXOHB634XY
FACILITATOR_URL=https://facilitator.goplausible.xyz
ROUNDWATCH_PUBLIC_BASE_URL=https://roundwatch-api.onrender.com
ALGORAND_INDEXER_URL=https://mainnet-idx.algonode.cloud
ROUNDWATCH_DB_PATH=/data/roundwatch.sqlite
ROUNDWATCH_POLL_INTERVAL_MS=5000
ROUNDWATCH_RECONCILE_INTERVAL_MS=5000
ROUNDWATCH_WATCH_TTL_MS=1800000
ROUNDWATCH_MAX_OPEN_WATCHES=50
ROUNDWATCH_MAX_OPEN_WATCHES_PER_PAYER=5
ROUNDWATCH_WORK_UNIT_BUDGET=500
ROUNDWATCH_INDEXER_REQUESTS_PER_SECOND=4
ROUNDWATCH_INDEXER_BURST=4
ROUNDWATCH_INDEXER_CONCURRENCY=2
ROUNDWATCH_SCAN_ROUND_WINDOW=100
ROUNDWATCH_SCAN_PAGE_CACHE_ENTRIES=16
ROUNDWATCH_SCAN_PAGE_CACHE_BYTES=8388608
ROUNDWATCH_SCAN_QUERY_VARIANT=C
ROUNDWATCH_TESTNET_EXIT_AFTER_SETTLE=0
PORT=<platform-provided port or 4021>
```

`ALGORAND_INDEXER_URL`, worker intervals, watch TTL, capacity/work limits, dispatcher rate/burst/concurrency, finite scan round window, historical cache entry/payload-byte limits, scan strategy, readiness disk-headroom floor, fault switch, and port have code defaults, but production should keep intended values explicit and reviewable. Dispatcher/window/cache values are operational tuning, not public SLAs.

Never set `AVM_MNEMONIC`, a private key, a recovery phrase, or a wallet export on the server. The resource server receives the signed x402 payload and needs only its public receiver address.

## Startup guards

MainNet startup fails closed when:

- `AVM_ADDRESS` is absent or not a checksum-valid Algorand address;
- `ROUNDWATCH_NETWORK` is neither `mainnet` nor `testnet`;
- `ROUNDWATCH_OPERATING_MODE` is present and neither `research` nor `paid`;
- `ROUNDWATCH_DB_PATH` is absent or relative;
- the facilitator or Indexer URL is not absolute HTTPS;
- `ROUNDWATCH_PUBLIC_BASE_URL` is absent, non-HTTPS, loopback, or contains credentials, a query, or a fragment;
- the configured MainNet Indexer URL visibly names TestNet; or
- the watch TTL, round window, dispatcher settings, or either capacity limit is not finite and positive; or
- the TestNet-only exit-after-settlement fault switch is enabled.

The default network is TestNet. Production must set MainNet explicitly; hostnames do not select a network.

## Persistent disk

Mount a persistent disk at `/data` and set:

```text
ROUNDWATCH_DB_PATH=/data/roundwatch.sqlite
```

SQLite WAL mode is enabled. Keep `roundwatch.sqlite`, `roundwatch.sqlite-wal`, and `roundwatch.sqlite-shm` on the same filesystem. Replacing, detaching, rolling back, or mounting an empty disk can lose paid obligations or scan progress.

Before a storage change:

1. identify the exact production database and disk;
2. stop writes or otherwise obtain a consistent SQLite backup;
3. retain a recoverable copy outside the live volume;
4. restore into an isolated path and validate it before production use;
5. restore into the intended persistent path only after the drill succeeds; and
6. verify existing watch IDs and `/ready` before resuming normal operation.

Do not copy only `roundwatch.sqlite` from a live WAL-mode service and call it a backup. See [Operations](OPERATIONS.md) for the backup/restore and incident procedure.

## Paid mode routes

Production exposes:

```text
GET  /health
GET  /ready
POST /v1/watch
GET  /v1/watch/:id
GET  /demo
```

Production `/v1/watch` is priced at `0.10 USDC` (`100000` atomic units), advertises MainNet Circle USDC ASA `31566704`, and includes Bazaar discovery metadata with challenge tag `x402-global-challenge`. The predecessor `0.02 USDC` contract was externally confirmed after the 2026-09-20 Economics v1 deployment; after this repricing, the `100000`-atomic contract must be re-confirmed with the free unsigned HTTP `402` preflight before any paid price canary.

The challenge-release policy gives each accepted watch a chain-time eligibility deadline 30 minutes from durable creation and an immutable 500-turn durable background work budget, with at most 50 unfinished obligations globally and 5 per verified service payer. A watched invoice is eligible only when `confirmed-round > activationRound` and `round-time < expiresAt`; same-round and exact-deadline payments are excluded. Wall time alone does not expire it; validated chain coverage through a fixed closing checkpoint does. Work-budget exhaustion terminates as `indeterminate`, never as a fabricated `expired`. Capacity exhaustion returns HTTP `429` before x402 settlement. These values are operational safeguards, not a commercial SLA.

TestNet is a separate configuration and uses `/spike/watch`. Do not use a TestNet route or asset as a production smoke-test substitute.

## Deploying a new version safely

### 1. Verify the candidate locally or in CI

Confirm the exact commit and run:

```bash
pnpm install --frozen-lockfile
pnpm typecheck
pnpm -C apps/server test
pnpm -C apps/client test
docker build -t roundwatch-candidate .
```

Also require the repository CI checks: read-only workflow permissions, immutable third-party action/container pins, full-history Gitleaks, tracked `.env` rejection, production dependency audit, typechecks, server tests, client safety tests, and container build. Dependabot separately monitors npm/pnpm and GitHub Actions updates.

None of these commands needs a wallet or makes a payment.

### 2. Review production configuration

Before deployment, verify:

- the network is explicitly `mainnet`;
- the receiver, facilitator, public base URL, Indexer, ASA implied by network config, and service price match the approved production values;
- the watch TTL is `1800000`, durable work budget is `500`, global capacity is `50`, and per-payer capacity is `5`;
- `/data` is still mounted and the database path has not changed;
- `ROUNDWATCH_MIN_FREE_DISK_BYTES` is set to the reviewed floor (currently 67108864 bytes);
- the deployment remains single-instance; and
- no mnemonic/private key has been added to the service environment.

If the release changes persisted fields or storage behavior, take a consistent backup and document the migration/rollback plan before rollout.

### 3. Deploy without replacing the disk

Deploy the reviewed image or commit through Render's normal deployment path. Preserve the existing service, region, persistent disk mount, environment variables, and single-instance topology unless a separately reviewed infrastructure change requires otherwise.

Observe startup logs for the selected network, USDC ASA, Indexer URL, and SQLite path. Investigate startup failures; do not bypass the guards.

Schema migrations are idempotent. Legacy rows retain evidence version 0: missing validity ranges, purchase terms, deadlines, closing checkpoints, and coverage are not fabricated. Historical matched rows remain unchanged; ambiguous legacy rows remain unresolved. Preserve a consistent database backup before deployment and verify the known matched watch afterward.

### 4. Run free post-deploy smoke checks

Liveness:

```bash
curl -i https://roundwatch-api.onrender.com/health
```

Expected body:

```json
{
  "status": "ok",
  "purpose": "liveness",
  "network": "mainnet"
}
```

Readiness:

```bash
curl -i https://roundwatch-api.onrender.com/ready
```

Expected result is HTTP 200 with `status: "ready"`, `storage: true`, `poller: true`, `reconciler: true`, `backgroundWorkers: true`, and `diskHeadroom: true`. `storage` represents a cached real SQLite write/rollback probe. Worker readiness starts unproven after restart and requires fresh functional Indexer evidence. A shared, rate-bounded read-only probe can establish recovery without a customer watch; idle or no-op cycles cannot. A systemic error, stale evidence, or stalled cycle makes readiness red. HTTP 200 from `/health` is not sufficient to accept paid traffic.

Unpaid x402 preflight for an explicitly selected paid deployment:

```bash
curl -i -X POST https://roundwatch-api.onrender.com/v1/watch \
  -H "content-type: application/json" \
  --data '{"idempotencyKey":"smoke-readonly-20260916","expectedSender":"3YFZ47IAKPB4H6B7U6MXI35HCAB5E6DA47UANIHOON53J7I5SMXUSYQXQQ","expectedReceiver":"EQPLN32HPLPGBCNPOZUL6BL34CTNQGT3VAAMNAJWSIZGQ5CUNXOHB634XY","atomicAmount":"1"}'
```

Do not attach a payment signature. The expected production result is HTTP `402` with requirements for the exact HTTPS resource URL, Algorand MainNet CAIP-2, `exact` scheme, ASA `31566704`, amount `100000`, approved service receiver, and `x402-global-challenge` tag. The challenge description/discovery metadata must also state the strict watched-payment boundaries: confirmed round strictly greater than `activationRound`, and block `round-time` strictly earlier than `expiresAt`. A response advertising a different amount is a production-contract regression and should block release acceptance.

Also decode the `payment-required` header and inspect the Bazaar discovery example. Both `expectedSender` and `expectedReceiver` must be checksum-valid Algorand addresses. The current receiver example is `AEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEA5RCDXMI`. Discovery examples are not payment authority, but malformed examples can break autonomous clients before they ever reach settlement.

Persistence check:

```bash
curl -i https://roundwatch-api.onrender.com/v1/watch/7c606f02-0257-4dfd-b59c-a13b61f480f0
```

Confirm the known watch remains `matched` with transaction `VZKWYELPR4HHXPXM476NRLNU4JUKAEUUD4HGHFNAHDRD5IBFB2MA` at round `65096073`. This is a free read and verifies the expected persistent database is mounted.

Finally, inspect logs for reconciliation mismatches, missing scan baselines, repeated Indexer failures, or database errors.

## Paid MainNet verification policy

Do not make a payment for routine deployment verification. The production path already has dated paid evidence, while health, unpaid 402 inspection, and existing-watch retrieval cover normal smoke testing without spending funds.

A new paid MainNet run requires explicit human authorization for that exact run. Before authorizing it, record why existing evidence and free checks are insufficient, review the maximum spend and network fees, and use the dedicated minimum-funded payer.

The repository runner enforces `--confirm-mainnet` only for the spending modes `start` and `pay`. `recover` is deliberately non-spending: it does not load a signer and can only recover an already-existing durable watch. The runner restricts the production URL and expected receiver, validates fresh payment requirements immediately before signing, and validates its durable checkpoint. The flag is a final acknowledgement, not a replacement for human review.

If an authorized run occurs, record the service transaction, watch ID, later invoice transaction, confirmed rounds, and independent Indexer verification. Never paste or log the mnemonic.

## Settlement recovery operations

The reconciler automatically handles a process stop between on-chain settlement and SQLite activation. It looks up the deterministic prepared transaction ID and activates only when receiver, ASA, amount, network, and payer checks pass. It uses the confirmed settlement round as the safe scan baseline.

Operational response:

- if a transaction is not found, allow normal reconciliation retries and check Indexer health;
- if a definitive mismatch is logged, preserve the database and logs for investigation; do not force the row active;
- if a watch lacks a scan baseline, the poller intentionally refuses to scan it; and
- do not delete an idempotency row to retry a purchase without first determining whether settlement occurred.

## Rollback

Application rollback must preserve the current persistent disk. Verify that the target version can read the existing schema and retains the settlement-reconciliation fields before deploying it. After rollback, repeat all free smoke checks, including `/ready` and retrieval of the known matched watch.

Do not restore an older database snapshot merely to match older code without accounting for every watch and scan cursor created since that snapshot.
