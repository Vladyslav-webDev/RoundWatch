# RoundWatch operations runbook

RoundWatch is a single-instance service whose existing obligations and scan
progress are stored in SQLite. The database is part of the service's payment
evidence. Research mode preserves watch processing and settlement reconciliation
for existing records.

## Production readiness

Use the endpoints for different purposes:

- `GET /health` is the liveness signal. Its `mode` field is `research` when
  research mode is enabled.
- `GET /ready` checks durable storage and background workers. It uses a cached real
  SQLite write/rollback probe, fresh functional Indexer evidence for both the
  scan and reconciliation routes, non-stalled poller and reconciler cycles,
  and the configured minimum free space on the database filesystem. Empty,
  no-op, exhausted, and isolated-terminal customer turns do not establish
  provider recovery. A systemic failure closes readiness even if another
  watch succeeds in the same cycle.

On startup, provider health is unknown until a fresh read-only probe succeeds.
The workers share one probe, attempted at most once per 15 seconds, with at
most five Indexer requests through the normal dispatcher. It checks the
Indexer tip, a representative configured asset scan, the checkpoint block,
transaction lookup, and transaction-ID search. Probes never claim customer
work or change watch rows;
provider evidence expires after 45 seconds by default (or three configured
worker intervals, if longer). A failing functional route keeps readiness red
even when `/health` answers. An expected 404 for a synthetic transaction ID
shows lookup route availability but cannot prove every historical lookup
semantic; investigate persistent readiness failures against the actual route.

After every deployment, require `/ready` to return HTTP 200. Paid mode uses
readiness as one of its watch admission checks. Research mode responds with
HTTP 503 and `watch_creation_disabled` for new watches regardless of readiness.

Render's **Health Check Path must be `/ready`**. Keep `/health` available for
lightweight liveness diagnostics, but do not configure Render routing/deploy
health to use it. This repository has no Render Blueprint/`render.yaml`, so
the platform health-check path is an operator-managed Dashboard setting.

Routine production smoke tests use liveness, readiness, and read-only checks of
already-known watch IDs. When verifying an approved research-mode rollout, also
check `GET /demo` for HTTP 200 and `simulated: true`, and send an unsigned request
to the watch creation endpoint to confirm `503`, `watch_creation_disabled`, and
the absence of x402 payment headers. No payment or wallet is needed for these
checks. See the [deployment runbook](DEPLOYMENT.md).

## SQLite location and WAL files

MainNet requires an explicit absolute `ROUNDWATCH_DB_PATH`. The current Render
deployment uses `/data/roundwatch.sqlite` on persistent storage.

SQLite runs in WAL mode. While the service is running, the database can have
three relevant files:

- `roundwatch.sqlite`
- `roundwatch.sqlite-wal`
- `roundwatch.sqlite-shm`

Do not make a "backup" by copying only the main `.sqlite` file from a live
service. Use a SQLite-consistent online backup/snapshot mechanism, or stop the
service cleanly and preserve the complete database state. A backup process that
silently drops live WAL contents is not acceptable for paid obligations.

## Backup policy

For the challenge-release deployment:

1. take a consistent backup before any storage migration or destructive
   maintenance;
2. keep backup material outside the live persistent volume;
3. record the backup creation time and the deployed Git commit;
4. validate the backup before relying on it;
5. never place wallet mnemonics, private keys, or client `.env` files in the
   backup set.

A backup is considered validated only after a restore drill opens the copied
database successfully and SQLite reports no integrity errors.

## Restore drill

Perform restore drills on a copy, never on the live production database.

1. stop any process that could write to the restore target;
2. restore the consistent SQLite snapshot into an isolated path;
3. run SQLite integrity validation, including `PRAGMA integrity_check;`;
4. start RoundWatch against the isolated copy in research mode;
5. verify that representative active and terminal watches can be read;
6. verify that reconciliation and polling start without schema or state errors;
7. only then treat the backup procedure as tested.

Restoring a stale backup can lose obligations created after the snapshot and can
rewind scan progress. Rewound scan progress is conservative because it causes
re-scanning, but missing post-backup paid obligations cannot be reconstructed
from SQLite alone. Treat restore timing and customer reconciliation as an
incident, not as an ordinary restart.

## Disk and database growth

The service does not currently implement automatic row deletion. Monitor the
persistent volume for free space and database growth. Runtime readiness fails
closed when filesystem free space drops below `ROUNDWATCH_MIN_FREE_DISK_BYTES`
(default 64 MiB), but that floor is only admission protection, not a substitute
for platform alerts. A full disk can prevent durable writes even while the HTTP
process remains alive.

The current challenge-release retention policy is therefore explicit but
conservative: terminal watch records are retained until deliberate operator
maintenance. There is no public deletion API. Watch metadata must not be used as
a secret store, and invoice notes must not contain confidential or personal
data.

A finite commercial retention/deletion policy is a product requirement before
RoundWatch is presented as a general-purpose long-lived service.

## Deployment checks

After a deploy:

1. confirm the expected Git commit is running;
2. verify `GET /health` returns HTTP 200 and shows `mode: research` on a
   research-mode deploy;
3. verify `GET /ready` returns HTTP 200;
4. in research mode, confirm `GET /demo` returns HTTP 200 with `simulated: true`
   and unsigned `POST /v1/watch` returns `503 watch_creation_disabled` without
   payment headers. On an explicitly approved paid-mode deploy, confirm that
   an unsigned create request returns HTTP 402;
5. read an existing known watch and confirm `Cache-Control: no-store`;
6. review logs for storage, reconciliation, Indexer, or startup warnings.

If `/health` is 200 but `/ready` is 503, do not direct new paid traffic to the
instance.

## Incident rules

- Do not manually force a watch into `active`, `matched`, or `expired`.
- Do not delete a checkpoint or database row simply to make a retry succeed.
- Do not replay or synthesize MainNet payments to manufacture health evidence.
- Preserve logs, the deployed commit, the database snapshot, and the affected
  watch IDs before destructive maintenance.
- Treat repeated `settlement_unknown`, Indexer validation failures, disk-full
  errors, or integrity failures as incidents requiring investigation.
