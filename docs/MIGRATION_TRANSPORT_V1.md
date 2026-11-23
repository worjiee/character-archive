# Migration transport v1

This protocol is an isolated transport boundary. It accepts normalized, rights-filtered migration bundles into staging storage and stops at `PERSISTING`; it does not write Character Archive catalog records.

## Control endpoints

All control requests are under `/migration/v1`, use the V3.1 Ed25519 canonical request signature, and require a single operation scope.

| Method | Path | Scope |
| --- | --- | --- |
| POST | `/migration/v1/sessions` | `SESSION_CREATE` |
| GET | `/migration/v1/sessions/{sessionId}` | `STATUS_READ` |
| POST | `/migration/v1/sessions/{sessionId}/batches` | `BATCH_REGISTER` |
| POST | `/migration/v1/sessions/{sessionId}/batches/{batchId}/uploads/authorize` | `UPLOAD_AUTHORIZE` |
| POST | `/migration/v1/sessions/{sessionId}/batches/{batchId}/seal` | `BATCH_SEAL` |
| GET | `/migration/v1/sessions/{sessionId}/batches/{batchId}` | `STATUS_READ` |
| GET | `/migration/v1/sessions/{sessionId}/reconciliation` | `RECONCILIATION_READ` |
| POST | `/migration/v1/sessions/{sessionId}/cancel` | `SESSION_CANCEL` |
| POST | `/migration/v1/sessions/{sessionId}/finalize` | `SESSION_FINALIZE` |

Upload authorization returns a short-lived HMAC token bound to one upload, session, batch, staging key, byte length, and SHA-256. `HEAD /migration/v1/uploads/{uploadId}` returns the durable offset. `PATCH` requires the exact current `Upload-Offset`, enforces the chunk and declared-object limits, and atomically finalizes only after SHA-256 verification.

## Bundle format and verification

`CHARACTER_ARCHIVE_BUNDLE_V1` is deterministic and framed. Its first entry is a canonical JSON index. Every subsequent normalized, artwork, or report entry must be declared exactly once. Paths are allow-listed and may not be absolute, traverse directories, or contain backslashes. Verification streams entry bytes with bounded buffers, validates every size and digest, rejects missing or undeclared entries, and reconciles normalized record and artwork totals with the signed batch manifest.

PNG remains canonicalized by SQLite Contract V1. JPEG and WebP bytes are preserved. The transport treats MIME, image dimensions, and client hashes as declarations only; V3.3 must repeat authoritative artwork decoding and validation before persistence.

## Local operation

The control service fails closed unless `MIGRATION_DATABASE_URL`, `MIGRATION_STAGING_ROOT`, `MIGRATION_PUBLIC_BASE_URL`, and a 32-byte-or-longer `MIGRATION_UPLOAD_TOKEN_SECRET` are explicitly configured. V3.2 only permits loopback listening. The uploader requires an explicit SQLite path, avatar root, work directory, server URL, credential identifier, and Ed25519 private-key file. Checkpoints and bundles use restrictive permissions where supported.

The source-side CLI first runs SQLite Contract V1, which removes restricted creative text. It includes artwork only for records whose normalized disposition permits creative text. It uses bounded character batches, deduplicates artwork by source SHA-256 within each batch, retries transient control failures, and resumes uploads from server-confirmed offsets.

No database password, service-role key, administrator cookie, publication operation, deletion operation, final artwork-storage access, or arbitrary database operation is part of this protocol.
