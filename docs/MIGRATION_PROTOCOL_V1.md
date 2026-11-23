# Character Archive Remote Migration Protocol V1

This document describes the local V3.1 protocol and security foundation. It does not authorize a deployment, credential, remote upload, or database connection.

## Trust boundary

Remote migration credentials are independent of browser `ADMIN` and `MEMBER` sessions. A credential contains an Ed25519 public key, an allow-list of migration scopes, validity dates, revocation state, and record/byte limits. The source computer retains the private key and never receives a PostgreSQL password, Supabase service-role key, or administrator cookie.

Client-declared hashes, MIME types, sizes, and image dimensions are declarations only. V3.2 must independently verify uploaded bytes before populating the `verified*` fields or promoting an object.

## Signed request

The request signature covers this newline-delimited value:

```text
CHARACTER-ARCHIVE-MIGRATION-V1
<UPPERCASE METHOD>
<NORMALIZED /migration/v1 PATH AND SORTED QUERY>
<CREDENTIAL ID>
<SCOPE>
<UNIX TIMESTAMP IN SECONDS>
<NONCE>
<REQUEST ID>
<LOWERCASE SHA-256 OF THE EXACT BODY BYTES>
```

The signature is Ed25519 encoded as unpadded base64url. The server accepts only the explicit migration scopes represented by `MigrationScope` and records nonce and request-ID hashes transactionally with the successful audit event.

## Replay and validity rules

- Timestamp skew is limited to five minutes.
- Nonces and request IDs must each be 16–128 base64url characters.
- A nonce cannot be reused by the same credential.
- A request ID cannot be reused by the same credential.
- Expired, not-yet-valid, or revoked credentials fail closed.
- The global request limit is 256 KiB; a credential can impose a smaller limit.

## Batch control manifest

The V1 manifest contains identifiers, cursors, counts, and declared digests only. Unknown fields are rejected so creative text and credentials cannot be placed in control metadata or audit events.

Current hard limits are 2,000 reconciled source records, 1 GiB of declared batch bytes, and 128 KiB of canonical manifest JSON. Credential and session limits may be smaller.

Duplicate `(sessionId, clientBatchId)` registration is idempotent only when the canonical manifest digest and all persisted identity fields match. A conflicting digest or sequence is rejected.

## Batch states

The forward lifecycle is:

`REGISTERED → UPLOADING → SEALED → VERIFYING → PERSISTING → COMMITTED`

Nonterminal states may enter `PAUSED`, appropriate processing states may enter `RETRYABLE`, and failures may enter `FAILED` or `CANCELLED`. Resume is allowed only to the exact state stored in `resumeState`. `COMMITTED`, `FAILED`, and `CANCELLED` are terminal.

## Audit boundary

Audit metadata is allow-listed to protocol version, operation scope, opaque identifiers, counts, byte lengths, and state transitions. Secrets, request bodies, payloads, source descriptions, personalities, scenarios, dialogue, greetings, and raw creative content are not accepted.
