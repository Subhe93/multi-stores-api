# Operating the API (M5 W1-C)

How to run `multi-stores-api` on one or several PM2 instances: environment, which worker runs where, what to watch, disk, backups and the ops status endpoint. Deployment steps for the M4 milestones live in [DEPLOY-M4.md](./DEPLOY-M4.md); this file is the day-2 reference. Keep both updated when an env var, a worker flag or a migration changes. What each store app does, its settings, routes, tables and per-app operational notes are in [apps/README.md](./apps/README.md) (one file per app).

## 1. Environment

Every variable, grouped. Defaults in brackets; `(prod)` = required in production.

### Core / network

| Variable | Default | Notes |
| --- | --- | --- |
| `DATABASE_URL` | – | Postgres (Prisma URL; the `schema` parameter is stripped for the LISTEN client and pg_dump). |
| `REDIS_URL` | – | Reserved; nothing in M4/M5 needs it. |
| `PORT` | `3001` | |
| `NODE_ENV` | `development` | `production` enables the strict checks below. |
| `PUBLIC_API_URL` | – (prod) | Absolute links in emails and Kustom callbacks. |
| `API_PUBLIC_ORIGINS` | – | Extra origins of this API accepted in absolute file URLs. |
| `STOREFRONT_URL`, `REVALIDATE_SECRET` | – | Storefront cache revalidation. |
| `CORS_ALLOWED_ORIGINS` | reflect all (warns) | Exact origins or one-level wildcards. |
| `TRUST_PROXY` | none | Hop count (`2` behind Cloudflare + nginx). Required for per-IP throttles and byte budgets. |
| `CUSTOM_DOMAIN_CNAME_TARGET`, `CUSTOM_DOMAIN_A_TARGET`, `CUSTOM_DOMAIN_DNS_TIMEOUT_MS`, `CUSTOM_DOMAIN_HTTP_VERIFY` | –, –, `5000`, `on` | Markets custom hostnames. The CNAME target shown to creators is the store's own platform hostname `<slug>.<STOREFRONT_URL host>` (the same record every custom domain uses); `CNAME_TARGET` overrides it platform-wide and `A_TARGET` is optional. Verify passes on a CNAME/A match OR when `https://<host>/api/platform-probe` answers with the platform marker and that host (needed behind Cloudflare, whose public records never point at the origin). |
| `REDIRECTS_PROXY_KEY` | – | Same value in the web app; lifts the redirect-route throttle. |
| `EXPO_ACCESS_TOKEN` | – (optional) | ShopsDoor Orders app (M191): new / paid order pushes to the store owner's phones go through the Expo Push API (`src/modules/devices/order-push.service.ts`, outbound HTTPS to `exp.host`). Needed only when "enhanced security for push notifications" is on in the Expo account. Log line per order: `OrderPushService: Order push (<type>) for order <id>: <n>/<m> accepted by Expo (not yet delivery), …` (never a token). "Accepted" is not delivery: about 15 minutes later one more line reports the push receipts, `Order push receipts for order <id>: <n>/<m> delivered to FCM/APNs, <k> unregistered device(s) removed, <j> without receipt[, errors: <ErrorClass> x<count>]`. `errors: MismatchSenderId` or `InvalidCredentials` there means the FCM / APNs credentials of the Expo project are wrong; `HTTP 401` on either line means "enhanced security" is on in Expo and `EXPO_ACCESS_TOKEN` is missing or wrong. The receipt check is a timer in memory: a restart within those 15 minutes skips it (no retry). Device rows are deleted on sign-out, when the user's sessions are revoked (password change / reset, suspension, 2FA reset or lock), on `DeviceNotRegistered`, and when the phone has not registered for 60 days (`PUSH_DEVICE_MAX_IDLE_DAYS`; the app registers again at every start). |
| `VIES_MODE`, `VIES_BASE_URL`, `VIES_TIMEOUT_MS`, `VIES_CACHE_TTL_HOURS`, `VIES_QUEUE_TIMEOUT_MS` | `live`, EC, `4000`, `24`, `2000` | B2B VAT checks. |
| `CUSTOM_LINE_STOCK_SINCE` | unset (off) | Cut-over from which imported (custom product) order lines take the provider's stock at sale and give it back on failure, release, refund or trash (src/modules/orders/custom-line-stock.ts). Format: one ISO-8601 instant with an explicit zone, e.g. `2026-11-20T03:10:00Z` (anything else counts as unset). Unset = off: imported lines neither take nor return stock (the old stock inflation is already stopped). Orders created before the instant never return stock for imported lines. Set it only after EVERY API instance runs the build that contains it, to a moment a few minutes ahead (UTC), then `pm2 reload <api> --update-env`. **Set once; never move or remove it**: a later or removed value stops the return of stock taken in between. Boot log, one line per instance: `CustomLineStock: on since <iso>`, `CustomLineStock: off (CUSTOM_LINE_STOCK_SINCE unset)` or, as a warning, `CustomLineStock: off (invalid CUSTOM_LINE_STOCK_SINCE)`. |
| `TRANSFER_REVERSAL_ON_REFUND` | unset (off) | Transfer reversal after a refund of a marketplace card order (src/modules/payments/transfer-reversal.service.ts). Always, whatever the value: after every refund sync the order timeline gets one `TRANSFER_REVERSAL_DUE` row per refunded total and every ACTIVE admin gets a notification with the amount to take back from each recipient (pro rata to the refunded share; the whole transfer for a full refund). Only the exact value `on` also executes: each paid transfer is reversed on Stripe for `floor(transfer x refunded / captured)` minus what Stripe says was already reversed, under a per-order lock, with an idempotency key per step; a transfer reversed in full gets payout status `reversed` and is never sent again; a Stripe error writes `TRANSFER_REVERSAL_FAILED`, notifies the admins and is retried by "Verify payment" on the order. A refund that fails afterwards never re-sends a transfer (the admins are told). **Leave it unset until it has been verified with TEST Connect accounts**: the code was written and tested on doubles only. Not exercised against Stripe: reversing a transfer created with `source_transaction`, a recipient (Express) balance going negative, the rounding of a reversal when the settlement currency differs from the order currency, the order in which `refund.*` and `charge.refunded` events arrive. Disputes are not covered. Partial reversals are visible on the timeline and in Stripe only (the payout ledger has no partial amount). |

### Storage (directories; include all of them in backups)

| Variable | Default | Holds |
| --- | --- | --- |
| `PRIVATE_STORAGE_DIR` | `<cwd>/storage` | Customer upload originals, designer assets/photos/print files, importer bundles and snapshots. Never served statically. |
| `INVOICE_STORAGE_DIR` | `<cwd>/storage/invoices` | Rendered invoice PDFs. |
| `<cwd>/uploads` | fixed | Public files (product media, customer previews). |
| `BACKUP_DIR` | `<cwd>/backups` | pg_dump files and uploads tarballs. |
| `S3_BACKUP_BUCKET` | – | Offsite copies of backups (section 5.1). When set (with `AWS_REGION`), every completed in-app backup is uploaded, even while `STORAGE_DRIVER=local`. |
| `S3_KMS_KEY_ID` | – | SSE-KMS key for backup (and private) objects; SSE-S3 without it. |
| `BACKUP_AWS_ACCESS_KEY_ID`, `BACKUP_AWS_SECRET_ACCESS_KEY`, `BACKUP_AWS_SESSION_TOKEN` | – | The `ms-backup-writer` key, used for the backup bucket only (the API key has no access to it, INFRA.md §5.2). Unset = SDK default chain. |
| `BACKUP_OFFSITE_UPLOAD` | on | `off` keeps the sink configured (watchdog, restore from S3) but skips the in-app upload. |
| `STORAGE_DRIVER` | `local` | `s3` moves public media, private files and invoice PDFs to the buckets below; the API streams `/uploads/*` from the media bucket with the same URLs and headers (plans/s3-storage/SPEC.md). |
| `AWS_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | – | Region of the buckets and the `ms-api-storage` key (SDK default chain; an IAM role works too). Required with `STORAGE_DRIVER=s3` or `S3_BACKUP_BUCKET`. Never logged. |
| `S3_MEDIA_BUCKET`, `S3_PRIVATE_BUCKET` | – | Required with `STORAGE_DRIVER=s3`. |
| `S3_ENDPOINT`, `S3_FORCE_PATH_STYLE` | – | Custom endpoint / path-style addressing (MinIO, tests). |
| `MEDIA_LOCAL_FALLBACK` | `true` | s3 driver: a media miss on S3 falls back to the local `uploads/` file (reads only) during the migration window. |
| `MEDIA_BASE_URL` | `PUBLIC_API_URL` | Absolute base for public media URLs in emails/feeds (future CDN origin). |
| `STORAGE_STRICT_STARTUP` | `true` | s3 driver: refuse to start when the media or private `HeadBucket` fails. The backup bucket only warns. |
| `IMPORTER_BUNDLE_DIR_ROOT` | – | Admin from-directory imports only. |

### Browser (invoice PDFs and designer renders)

| Variable | Default | Notes |
| --- | --- | --- |
| `CHROMIUM_PATH` | – | Executable for BOTH renderers. |
| `CHROMIUM_CHANNEL` | – | `msedge` / `chrome` for both renderers. |
| `INVOICE_PDF_CHROMIUM_PATH`, `INVOICE_PDF_BROWSER_CHANNEL` | – | Legacy, invoice only; win over `CHROMIUM_*`. |
| `DESIGNER_CHROMIUM_PATH`, `DESIGNER_BROWSER_CHANNEL` | – | Legacy, designer only; win over the invoice names and `CHROMIUM_*`. |
| `INVOICE_PDF_ENGINE`, `DESIGNER_RENDER_ENGINE` | `chromium` | `off` = no browser (503 `*_UNAVAILABLE`). |
| `DESIGNER_RENDER_CONCURRENCY` | `1` | 1 or 2 print lanes per instance (~250 MB RAM per lane on top of ~200 MB browser). |
| `INVOICE_EMAIL_PDF_BUDGET_MS` | `8000` | |

Resolution order: designer → `DESIGNER_*`, then `INVOICE_PDF_*`, then `CHROMIUM_*`; invoice → `INVOICE_PDF_*`, then `CHROMIUM_*`. With only the legacy names set nothing changes.

### Workers per instance

| Variable | Default | Worker |
| --- | --- | --- |
| `WORKERS` | unset | Single switch: `retention,backup,importer,designer`. Names listed are on, the rest off; empty or `none` = all off. Sets the four flags below only where they are unset (legacy flags win). |
| `RETENTION_SCHEDULER` | on | Hourly retention tick. |
| `BACKUP_SCHEDULER` | on | 60 s backup scheduler tick. |
| `IMPORTER_WORKER` | on | Importer run worker (5 s tick). |
| `DESIGNER_RENDER_QUEUE` (`DESIGNER_WORKER` alias) | on | Designer print worker (15 s tick). |
| `STORE_APPS_LISTEN` | on | Dedicated `LISTEN store_apps` connection per instance. |
| `OPS_INSTANCE_ID` | `<host>:pm<pm_id>` / `<host>:<pid>` | Name of this process in the job tick table. |

### Smart search (index worker and near results)

| Variable | Default | Notes |
| --- | --- | --- |
| `SEARCH_INDEX_WORKER` | on | Lexical index worker (60 s tick); also in `WORKERS` as `search`. `off` stops the vector worker of the instance too. |
| `SEARCH_SEMANTIC` | on | `off` = kill switch of near results on this instance: no embedder is ever started, no vector is built, every search answers as stage 1. The feature still needs the model files, the optional packages and the per-store `semantic` setting; without them it is off by itself. |
| `SEARCH_EMBED_MODEL_DIR` | `<cwd>/storage/models` | Base directory; the model is in `<dir>/me5s-q8-v1` (`npm run search:model`). A file `<dir>/.pause` stops the embedder within seconds and refuses new starts: `npm run search:pause` before a build or any heavy job on the machine, `npm run search:resume` after it (near results are simply absent meanwhile). |
| `SEARCH_EMBED_SOCKET` | `<tmp>/ms-embedder-<uid>.sock` | Local socket of the shared embedder process (one per machine, all API instances connect to it). |
| `SEARCH_EMBED_IDLE_MS` | `120000` | The embedder exits after this long without a request (its memory is returned). |
| `SEARCH_EMBED_MAX_RSS_MB` | `650` | The embedder exits when its RSS passes this (checked every second, also in the middle of a job). A watchdog, not a kernel limit; on Linux the process also sets its `oom_score_adj` to 1000, so it is the first victim if the machine runs out of memory. After such an exit it is not started again for 60 s, and three within 10 minutes switch near results off for 30 minutes on the instance. |
| `SEARCH_EMBED_MIN_FREE_MB` | `600` | The embedder is not started while the machine has less free memory. |
| `SEARCH_EMBED_THREADS`, `SEARCH_EMBED_ARENA`, `SEARCH_EMBED_NICE` | `1`, on, `10` | ONNX threads; memory arena (`off` trades speed for a lower peak); niceness of the process (`0` = normal priority). |
| `SEARCH_EMBED_LOG` | unset | File the embedder appends its start / load / exit lines to (it has no stdout). |
| `SEARCH_VECTOR_WINDOW_UTC` | `1-5` | Hours (UTC, `start-end`) in which a bulk vector build (more than 50 products) may run; `always` (or `off`) = any time. Small changes are embedded at any hour. |

Deploy steps and limits: `plans/smart-search/STAGE2-DEPLOY.md`.

### Quotas

| Variable | Default | Notes |
| --- | --- | --- |
| `CUSTOMER_UPLOAD_DAILY_BYTES_PER_IP` | 500 MB | 429 `CUSTOMER_UPLOAD_QUOTA`. Counter in Postgres (`UploadQuotaWindow`, UTC day, shared by all instances). |
| `CUSTOMER_UPLOAD_MIN_FREE_MB` | 1024 | 503 `CUSTOMER_UPLOAD_STORAGE_FULL`. |
| `CUSTOMER_UPLOAD_RETENTION_DAYS`, `CUSTOMER_UPLOAD_ORPHAN_DAYS` | forever, 30 | |
| `DESIGNER_UPLOAD_DAILY_BYTES_PER_IP`, `DESIGNER_UPLOAD_DAILY_BYTES_PER_STORE` | 500 MB, 5 GB | 429 `DESIGNER_UPLOAD_QUOTA` (scope ip/store). Same Postgres counters. |
| `DESIGNER_MAX_PHOTOS_PER_DESIGN` | 10 | Live DB count (scope design). |
| `DESIGNER_UPLOAD_MIN_FREE_MB` | = customer floor | 503 `DESIGNER_STORAGE_FULL`. |
| `IMPORT_MEDIA_QUOTA_BYTES` | 2 GB | Per store per rolling 24 h (DB-backed). |
| `DESIGNER_MAIL_LINK_MAX_DAYS` | 30 | |

The byte counters fall back to a per-process in-memory window for 30 s after a failed DB read/write (a warning is logged); an upload is never refused because the counter table is unreachable.

### Secrets (generate on the server, never paste into chat or logs)

| Variable | Notes |
| --- | --- |
| `JWT_SECRET`, `JWT_REFRESH_SECRET` (+ `*_EXPIRES_IN`) | |
| `ENCRYPTION_KEY` | 32 bytes base64; losing it loses stored Stripe/SMTP secrets. |
| `DESIGNER_URL_SECRET` (prod) | >= 32 chars, identical on every instance. |
| `REVALIDATE_SECRET`, `REDIRECTS_PROXY_KEY` | Shared with the web app. |

### Dev-only (must be ABSENT in production; the API logs an ERROR at boot when NODE_ENV=production and any is set)

`IMPORTER_ALLOW_PRIVATE_HOSTS`, `DESIGNER_RENDER_DUMP`, `DESIGNER_RENDER_REAL`, `UPDATE_GOLDEN`.

## 2. Scheduler / worker matrix (multi-instance PM2)

| Job | Tick | Safe on several instances? | Mechanism |
| --- | --- | --- | --- |
| Retention (`RETENTION_SCHEDULER`) | hourly | yes | `pg_try_advisory_xact_lock(hashtext('m4-retention'))` for the whole run; losers skip. |
| Backup (`BACKUP_SCHEDULER`) | 60 s | yes (M5) | The due slot is claimed under `pg_try_advisory_xact_lock(hashtext('backups'))` in a short transaction that re-reads `backup_last_run_at`; one dump per slot. A concurrent manual backup is still refused (409). |
| Importer (`IMPORTER_WORKER`) | 5 s | yes | Atomic status claim (`updateMany … count = 1`), heartbeats, stale requeue after 120 s. One instance is still the simplest. |
| Designer print queue (`DESIGNER_RENDER_QUEUE`) | 15 s | yes, RAM permitting | `FOR UPDATE SKIP LOCKED` claim; a paused instance (browser unavailable) stops claiming for 60 s and hands rows back. |
| Smart search vectors (`SEARCH_INDEX_WORKER`, `SEARCH_SEMANTIC`) | 60 s | yes | Store picked under `pg_try_advisory_xact_lock(hashtext('smart_search_vectors'))`; the pass runs under a 10 min lease with heartbeat on `StoreSearchVectorState`. One store per tick, 4 min time box, resumable. Job tick name `search-vectors`. Each change of a store's lexical index is followed by one walk over its published products (texts are compared by hash; only changed ones are embedded). Vectors of a store that switched the setting or the app off are deleted about 3 days later; a store with more than 20,000 published products is not embedded (`last_error = TOO_MANY_PRODUCTS`). |
| StoreApp cache | – | yes | `pg_notify('store_apps', storeId)` on every enable/disable/settings change; each instance's `LISTEN` drops its entry at once, else the 60 s TTL. |

Recommended layout for two instances: `WORKERS=retention,backup,importer,designer` on instance 1 and `WORKERS=retention,backup` on instance 2 until RAM for a second browser is measured. The reverse proxy may route to any instance; `GET /admin/ops/status` tells which one answered.

Every tick writes one structured line on the `JobTick` logger (`{"job","instance","at","outcome",…}`; `ran` at info, `error` at warn, `idle`/`skipped` at debug) and upserts `OpsJobTick(job, instance)` (idle ticks at most every 30 s).

## 3. Logs and metrics

- `pm2 logs api | grep JobTick` — scheduler timeline per instance.
- `grep -i "runs as root"` must be empty once the designer is enabled.
- `Upload quota .* failed` — the counter table was unreachable (in-memory fallback in use).
- `LISTEN store_apps` lines — the cross-instance cache channel connected / lost (TTL fallback meanwhile).
- `Scheduled backup` / `Retention` / `Designer print worker` / `importer tick` lines carry the outcome of each pass.
- `GET /api/admin/ops/status` (below) is the one-call health view; poll it from the monitoring at >= 15 s (its cache).

## 4. Disk projections for Namez

Per designer order line: print PNG about 14 MB (3000x4200) + proof; customer photo originals up to 25 MB each (default 10 per design), customer upload originals up to 50 MB. With the default retention (originals 365 days after READY / terminal, drafts 30 days, orphans 7 days, print files until purge) plan roughly:

| Volume | Per month | Kept (max) | Disk |
| --- | --- | --- | --- |
| 300 designer lines, 2 photos each | 300 x (14 + 2 x 8) MB = 9 GB | 12 months | ~110 GB |
| 1 000 personalization uploads (avg 4 MB) | 4 GB | 60 days | ~8 GB |
| Invoices (~150 KB) | 0.2 GB | forever | ~2.5 GB / year |
| Backups (pg_dump + uploads tarball) | nightly, 14 kept | 14 x (DB + storage) | storage x 14 unless the tarball excludes `storage/` |

Keep `CUSTOMER_UPLOAD_MIN_FREE_MB` / `DESIGNER_UPLOAD_MIN_FREE_MB` at >= 1024 and alert on `disk.*.free_bytes` from the status endpoint at 10 GB. The backups directory should be a different volume (or a mounted bucket) than `storage/`, otherwise one daily tarball of 100 GB fills the disk.

## 5. Backup and restore of `storage/`

Backups (admin panel or the scheduler) produce a `pg_dump -Fc` file and, with "include uploads", a tarball of `uploads/`, `PRIVATE_STORAGE_DIR` and `INVOICE_STORAGE_DIR` when they live under the working directory (otherwise back the directories up separately, e.g. `tar -C /var/lib/multi-stores -czf storage-$(date +%F).tgz storage invoices`). Rotation: `backup_retention` (default 14) SCHEDULED backups on disk.

Restore order: stop the API, `pg_restore` the dump (admin panel "restore" does this with a pre-restore safety backup), untar the storage directories to the same paths, start the API. File keys in the DB are relative to the storage root, so the root may move as long as `PRIVATE_STORAGE_DIR` follows.

Privacy note: backups contain customer photos, uploaded files and personal data. An erasure request (GDPR) is complete only after every backup holding the data has rotated out (14 days by default); document the retention window in the privacy policy and keep the backup directory with the same access controls as `storage/`. Customer IPs in `UploadQuotaWindow` are stored hashed and purged after two days.

### 5.1 Offsite copies in S3 (plans/s3-storage Phase 1)

Two independent paths put every backup into `S3_BACKUP_BUCKET` (region `AWS_REGION`, SSE-KMS with `S3_KMS_KEY_ID` or SSE-S3 without it). Both write with the `ms-backup-writer` key (INFRA.md §5.2: Put, tag, retention and List only, no Get): the cron sources it from `/etc/multi-stores/backup-aws.env`, the API reads it from `BACKUP_AWS_ACCESS_KEY_ID` / `BACKUP_AWS_SECRET_ACCESS_KEY` in `.env` (the `ms-api-storage` key has no access to the backup bucket). Every object is tagged `tier=daily|weekly|monthly` (Sunday = weekly, 1st of the month = monthly; manifests like their dump) and weekly/monthly objects get a per-object GOVERNANCE lock (56 d / 365 d) on top of the bucket default:

1. **Cron script** `scripts/ops/ms-backup-to-s3.sh`, nightly 03:30 as `multistores` (cron line and the full procedure in [scripts/ops/README.md](../scripts/ops/README.md)). `pg_dump -Fc` with the password in a 0600 `PGPASSFILE` (never on argv), tar.gz of `PRIVATE_STORAGE_DIR` + `INVOICE_STORAGE_DIR` (+ `uploads/` while `STORAGE_DRIVER` is not `s3`), `aws s3api put-object --checksum-sha256` (S3 refuses a body that does not hash to it) with sha256 metadata, size verification through `list-objects-v2` on the key, success marker `manifests/<yyyy-mm-dd>.json`, local copies pruned to the last 2 under `BACKUP_DIR/offsite/`. Log: `BACKUP_DIR/offsite.log`.
2. **In-app** (`src/modules/backups/offsite/`): after a manual or scheduled backup completes, the dump goes to `db/<yyyy-mm-dd>/<file>` and the archive to `files/<yyyy-mm-dd>/<file>`, verified the same way (`ChecksumSHA256` on the PutObject + `ListObjectsV2` size), plus a marker `manifests/<date>-app-<id>.json`. The row records `s3_key`, `s3_files_key`, `s3_etag`, `offsite_at` (or `offsite_error`; the local backup stays COMPLETED). The in-app archive now enters each configured directory with its own `-C`, so the private and invoice dirs are included wherever they live. A PRE_RESTORE backup is uploaded in the background so the restore does not wait. `pg_dump`/`pg_restore` get the password through `PGPASSWORD` in the child environment.

Retention: the app's `backup_retention` and the admin "delete" remove **local files and rows only**; the S3 lifecycle (14 daily / 8 weekly / 12 monthly, Object Lock; INFRA.md) owns the objects. A restore or download of a backup whose local file was rotated out fetches the object back into `BACKUP_DIR` (sha256 checked) before `pg_restore` / streaming — that read needs `s3:GetObject`, i.e. the `ms-backup-restore` policy (temporarily put its key into `BACKUP_AWS_*`); with the write-only key the panel answers `BACKUP_OFFSITE_FETCH_FAILED` (`BACKUP_OFFSITE_READ_DENIED` in the log) and the restore is done with `scripts/ops/ms-backup-restore-from-s3.sh` instead.

Watchdog: retention task `backups.offsite-watchdog` (hourly, `POST /admin/retention/run?task=backups.offsite-watchdog&dry_run=1` to probe) lists `manifests/` and, when the newest marker is older than 26 h or the bucket cannot be listed, mails the admin recipients (`PlatformConfig.support_email`, else ACTIVE admins) once per day with event `backup_offsite_missing` (template editable under notification templates). Without `S3_BACKUP_BUCKET` the task reports `disabled` and nothing is uploaded.

Restore test: monthly, into a named scratch database with `scripts/ops/ms-backup-restore-from-s3.sh --date <yyyy-mm-dd> --target-db ms_restore_<date> --create-db` (refuses the live database unless `--allow-live`); record the printed smoke line (row counts, last order, migrations). Disaster restore: admin panel restore (fetches from S3 when needed) or the script with `--allow-live` while the API is stopped, then extract the files archive to the configured dirs.

## 6. Ops status endpoint

`GET /api/admin/ops/status` (ADMIN JWT), read-only, cached 15 s per instance:

```json
{
  "generated_at": "…", "cached": false,
  "app": { "version": "0.0.1", "commit": "fa3ff64…", "node": "v22…" },
  "instance": { "id": "host:pm0", "hostname": "…", "pid": 1, "uptime_s": 1, "runs_as_root": false, "env": "production" },
  "workers": { "retention": true, "backup": true, "importer": true, "designer": true },
  "db": { "ok": true, "round_trip_ms": 1.2 },
  "disk": { "private_storage": { "dir": "…", "free_bytes": 1 }, "invoices": {…}, "uploads": {…}, "backups": {…} },
  "retention": { "last_run_at": "…", "last_run_instance": "…", "dry_run": false,
                 "tasks": { "customer-uploads": { "purged": 0, "skipped": 0, "errors": 0 }, "…": {} },
                 "instances": [ { "instance": "…", "ticked_at": "…", "outcome": "ran" } ] },
  "print_queue": { "counts": { "PENDING": 2, "RENDERING": 1, "READY": 40, "FAILED": 0 },
                   "oldest_pending_at": "…", "oldest_pending_age_s": 30,
                   "workers": [ { "instance": "…", "ticked_at": "…", "paused_until": null } ],
                   "paused_instances": [] },
  "importer": { "active_runs": [ { "id": "…", "store_id": "…", "status": "RUNNING", "worker_id": "…", "heartbeat_at": "…", "heartbeat_age_s": 3, "stale": false } ],
                "stale_heartbeats": 0, "queued": 0, "workers": [ … ] },
  "backup": { "enabled": true, "schedule": { "frequency": "DAILY", "time": "03:00", "weekday": 0, "retention": 14, "include_uploads": true },
              "last_run_at": "…", "next_run_at": "…", "running": false,
              "last": { "id": "…", "kind": "SCHEDULED", "status": "COMPLETED", "created_at": "…", "finished_at": "…", "error": null, "db_size_bytes": 1, "uploads_size_bytes": 1 } },
  "jobs": [ { "job": "backup", "instance": "…", "ticked_at": "…", "outcome": "idle", "payload": {…}, "ran_at": "…" } ]
}
```

A section that fails answers `{ "error": "…" }` in its place; the rest of the document is still returned. `instance`, `workers` and `disk` describe the process that answered; `retention`, `print_queue.workers`, `importer.workers` and `jobs` are cross-instance (from `OpsJobTick`). Alerts worth wiring: `db.ok=false`, `disk.*.free_bytes < 10 GB`, `print_queue.oldest_pending_age_s > 900`, `print_queue.paused_instances` non-empty for > 5 min, `importer.stale_heartbeats > 0`, `backup.last.status = FAILED`, `retention.last_run_at` older than 2 h, `instance.runs_as_root = true`.

## 7. Retention tasks added by this module

- `ops.quota-windows` — deletes `UploadQuotaWindow` rows older than 2 days.
- `ops.job-ticks` — deletes `OpsJobTick` rows older than 30 days (instances that are gone).

Both run inside the hourly retention job; `POST /api/admin/retention/run?task=ops.quota-windows&dry_run=1` previews.

## 8. Security headers

- **API** (`src/common/security/security-headers.middleware.ts`, wired in `src/main.ts`, no helmet): `X-Powered-By` is disabled; every response gets `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, `Strict-Transport-Security: max-age=31536000; includeSubDomains` (only on HTTPS requests — `req.secure`, which honours `TRUST_PROXY` / `X-Forwarded-Proto`) and `X-Frame-Options: DENY`. `X-Frame-Options` is skipped on resource routes that are fetched or embedded cross-origin (`/uploads/*`, designer fonts/assets/files, order print files and originals, invoice PDFs, feeds, customer upload originals). A header a route already set is never overridden. CORS is unchanged.
- **Dashboard** (`next.config.ts`): `poweredByHeader: false` plus the same four headers on `/(.*)`. The dashboard frames the storefront builder preview, nothing frames the dashboard, so `DENY` is safe.
- **Storefront** (`multi-stores-web`): not covered here (it must stay frameable by the dashboard's builder preview).
- Cloudflare may add more headers in front (its own HSTS, `cf-*`); the values above are the origin's minimum and are safe to duplicate.
- **CSP is intentionally not set yet** on either app (inline scripts/styles, third-party embeds and the builder preview need an audit first).

## 9. Creator HTML sanitizing

Creator-authored HTML that the storefront renders as-is (product `description` / `short_description`, product FAQ answers, category and collection descriptions, the store description, legacy static page content) is sanitized **on write** by `src/common/html/creator-html.ts` (`sanitize-html`, Tiptap-compatible allowlist, `iframe` only for https YouTube / Vimeo, no `script` / `style` / `on*` / `javascript:` / `data:`). Existing rows are **not** rewritten by that change. To clean them once, run `npx ts-node prisma/scripts/sanitize-existing-html.ts` on the API host: it is a dry-run by default and prints, per table, how many rows would change; add `--apply` to write, and `--slug <store>` to limit it to one store (global categories are skipped in that mode). Take a DB backup first when applying; the importer's own sanitizer (`src/modules/importer/html/html-sanitizer.ts`) is unchanged, and page-builder section rich text (`PageSectionTranslation.content` JSON) is not covered.
