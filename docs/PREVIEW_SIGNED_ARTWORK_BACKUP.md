# Preview signed-download artwork backup

This is a separate signer/downloader workflow, not the legacy service-role backup
command. Live execution requires owner authorization. Local tests use injected
HTTP responses only.

## Trust boundary

Both commands verify the SHA-256 of the exact previously approved
`artwork-references.json`: `62f6f2c18af0f6d06cd0d462f3bd872a9c96bec48c6db18d49cc228ec67aca08`.
It must contain exactly 350 distinct canonical keys and 371,728,011 bytes. Each
entry includes SHA-256, MIME, dimensions, byte length, and storage key. The fixed
project is `ofdkiwwggzojofbxpxfr`; bucket is `character-archive-artwork`.

The signer requires a privileged owner-controlled credential. It is **not** a
read-only credential: keep it solely in the trusted signing process. It verifies
bucket identity/private status with GET, then requests only download signatures
for the allowlisted keys with one-hour expiration. Signing is an authorization
API POST, not an upload. No policies or objects are changed by this workflow.

Signer configuration (runtime environment only):

- `EXPECTED_SUPABASE_PROJECT_REF=ofdkiwwggzojofbxpxfr`
- `DATABASE_SUPABASE_URL=https://ofdkiwwggzojofbxpxfr.supabase.co`
- `SUPABASE_ARTWORK_BUCKET=character-archive-artwork`
- `PREVIEW_STORAGE_SIGNER_KEY`: owner-supplied privileged signing key

Use Node 22 and run in a trusted environment with these variables set. To load a
separate private file, set `DOTENV_CONFIG_PATH` for the signer; never pass secrets
as command arguments or place them in the repository.

```text
npx tsx scripts/preview-artwork-sign.ts --inventory <verified-artwork-references.json>
```

The signer prints only the temporary mapping path, count, and expiration. The
mapping contains bearer capabilities: it lives in a unique temporary directory
with POSIX 0700/0600 permissions or an owner-only inherited Windows ACL. Signing
failures never print provider errors, URLs, or the privileged key.

## Download and isolated reconstruction

Run the downloader in a separate process/environment without the signer key or
database credentials. It does not load `.env` or send an API key. Supply the
original pinned inventory and the temporary mapping:

```text
npx tsx scripts/preview-artwork-download.ts --inventory <verified-artwork-references.json> --mapping <download-urls.json> --output <new-backup-directory> --restore <new-local-reconstruction-directory>
```

Both output parents must already exist outside the repository. Existing targets
are refused. The downloader validates every URL's exact Preview host, bucket,
key, and expiry before HTTP. It runs exactly two workers, refuses redirects,
streams with an exact byte cap and SHA-256, and calls `validateStoredArtwork` for
actual MIME, dimensions, full decoding, and existing image safety limits. No
image canonicalization or conversion occurs.

Archival verification permits only the two owner-approved inventory-pinned PNG
hashes `0350ccc58c2bee98e2b5c511d02f47c0056b4398fd5052e4b82c8169e99574eb`
and `f2eb8c74966e5c707861f442b5a37158c3b3fcd0b2616a8615a0bd548bde9728`
to exceed the normal 16,777,216-pixel limit. Their exact dimensions and encoded
lengths are fixed in the archival policy. The archival ceiling is 17,469,440
pixels; the 32 MiB encoded limit is unchanged. Sharp fully decodes to a discarded
8-bit RGBA stream capped at 69,877,760 decoded bytes per image, with sequential
reading, strict decode errors, and a 30-second processing timeout. No image is
re-encoded. All other artwork uses the existing validator. These exceptions do
not change upload or ingestion eligibility. Manifest warnings are recomputed
during verification and retained with the reconstructed artwork.

The permanent `artwork-manifest.json` contains only inventory identity, canonical
keys, local file names, hashes, MIME, dimensions, and lengths. The printed digest
anchors this manifest. It is verified against the original inventory and all
files before reconstruction. Reconstruction writes exact canonical storage keys
into a new isolated directory and independently validates the copied bytes.

On download failure, both workers stop/settle before cleanup removes only the
directory created by that invocation. The inventory, existing directories, URL
mapping, and any completed verified backup are preserved. A failed reconstruction
cleans only its newly created directory. Keep the mapping private until completion,
then remove the exact temporary mapping file/directory; URLs otherwise remain
usable until expiry. Auth-key rotation does not immediately revoke signed URLs.

This artwork package complements the existing PostgreSQL custom dump and does
not replace or change Backup & Recovery Center packages. It uses the same stored
artwork validator and content-addressed conventions. It does not invoke the
database dump API or the legacy script's local-artwork fallback. The pilot backup
utility requires a database dump; this artwork-only workflow intentionally has
an independent manifest rather than inserting a dummy database backup.
