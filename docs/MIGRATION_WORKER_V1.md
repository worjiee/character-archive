# Migration persistence worker v1

The V3.3 worker consumes only sealed V3.2 sessions. It leases every batch in sequence, revalidates the staged bundle bytes and signed manifest, reconstructs a complete SQLite Contract V1 workspace, and calls the existing V2/V2.1 ingestion service. It never implements a parallel catalog persistence path.

## Durability and recovery

- Each batch has a PostgreSQL lease with an owner, attempt counter, heartbeat, and expiry.
- An unexpired lease excludes concurrent workers. An expired lease can be reclaimed atomically.
- The session is linked to its `IngestionRun` before ingestion starts, allowing a restart to reuse the same idempotent reconciliation records.
- Batches become `COMMITTED` only after the ingestion run is `COMPLETED` and expected character, lorebook, relationship, and export-skipped counts match.
- A failure returns leased batches to `RETRYABLE` with `resumeState=PERSISTING` and releases the leases.
- A completed session is an idempotent no-op on subsequent worker invocation.

## Verification boundary

Before persistence, the worker verifies the complete bundle SHA-256 and byte length, every framed entry digest and size, safe paths, manifest record totals, artwork totals, and payload digest. Normalized identities are checked for duplicates. Rights-held characters must contain no `creativeContent` and never have source artwork materialized.

Eligible artwork is decoded again through the central PNG/WebP/JPEG validator. Source SHA-256, encoded size, detected MIME, dimensions, and source path are checked. WebP and JPEG preparation must preserve exact bytes. PNG follows the existing canonicalization path in V2/V2.1.

## Local command

`npm run migration:persistence-worker` requires explicit local database, staging, session, actor, work-root, and final-artwork configuration. The worker has no Supabase or Vercel integration and does not publish characters. Imported characters remain `QUARANTINED` with `publishedAt = null`.
