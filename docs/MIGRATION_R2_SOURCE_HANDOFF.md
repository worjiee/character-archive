# Migration R2 source handoff and private review

`scripts/migration-r2-source-handoff.ts` only issues S3 GetObject. It accepts the fixed
`character-archive-staging` / `larry-sample/export_test.zip` source and verifies
60,155,727 bytes and SHA-256
`4122e1372580d624069369c065ba527f4fe4726719c7c6b02e74c42879cac0c2`.
Use a read-only bucket credential. No credentials or signed URLs are written.

Configuration names: `MIGRATION_SOURCE_R2_BUCKET`, `MIGRATION_SOURCE_R2_KEY`,
`MIGRATION_SOURCE_R2_ENDPOINT`, `MIGRATION_SOURCE_R2_ACCESS_KEY_ID`,
`MIGRATION_SOURCE_R2_SECRET_ACCESS_KEY`. The endpoint must be the HTTPS account R2
endpoint. Malformed schemes such as `hhttps:`, embedded credentials, bucket paths,
query strings, fragments, and nonstandard ports are rejected without correction.
Secrets belong only in local environment configuration. The existing object key
is retained for compatibility; no objects are renamed. Personal-name-specific
environment variables are not supported.

Invoke with Node 22:

```text
npx tsx scripts/migration-r2-source-handoff.ts --output <new-directory-outside-repository>
```

For offline verification, add `--local-archive <export_test.zip>`; this mode does
not construct an S3 client and only requires the bucket/key names. Existing output
is refused. The handoff streams the archive to disk, bounds decompression to
96 MiB/512 entries and 32 MiB per entry, allowlists the known layout, then renames
the completed extraction. The original ZIP and R2 object are never modified.
Extraction uses bounded in-memory decompression; this is a sample-specific tool,
not the full-dataset transport.

Use the returned database and avatar paths with the existing
`migration:sqlite-contract` command, then `migration:sqlite-ingest` against a
fresh disposable local database and artwork directory. The ingestion actor must
be an explicitly created synthetic ADMIN in that database. Never reuse a client
catalog URL. The existing V3 transport remains available for signed bundle tests;
this source adapter does not replace its persistence or normalization engine.

Private website review reuses `/blocked/quarantine` and `/characters/<id>`.
The quarantine page requires ADMIN. Record and artwork authorization excludes
quarantined/unpublished records from MEMBER access. Configure only the disposable
database, `ARTWORK_STORAGE_PROVIDER=local`, and its `ARTWORK_LOCAL_ROOT` in a
loopback development server. Local artwork storage is intentionally rejected in
production builds at runtime. Do not publish records or trigger moderation
actions during review. Rights-held rows remain ledger-only.

Live R2 retrieval and isolated cloud deployment require separate approval.
