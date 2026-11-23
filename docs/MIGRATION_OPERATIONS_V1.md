# Migration pilot operations

The migration control service, persistence worker, and cleanup worker use separate runtime identities. Larry receives only an expiring Ed25519 private key whose public half is registered with narrowly reviewed migration scopes. Database and storage credentials remain server-side.

## Provision and revoke

Provisioning accepts an Ed25519 **public** key file and explicit quotas. The command never accepts or stores a private key. Revocation marks the credential revoked and cancels its active sessions:

```text
npm run migration:credential-admin -- --action provision ...
npm run migration:credential-admin -- --action revoke --credential-id <id>
```

Use the isolated migration database URL only. Audit events and request nonces should be retained for at least 90 days after the migration and included in database backups; extend retention if legal or incident-response policy requires it.

## Emergency cancellation

1. Revoke the migration credential.
2. Cancel all active sessions belonging to it (the revocation command does this atomically enough for operational use; request authentication also rechecks revocation).
3. Drain the control service and worker.
4. Preserve audit events, database state, committed evidence, and final artwork.
5. Run the cleanup worker only after upload authorizations expire. It may remove uncommitted staging data, never committed evidence or final artwork.

## Logs and dependency health

Logs contain identifiers, counts, reason codes, and hashes only. They must not contain authorization headers, signatures, database URLs, private keys, artwork bytes, or creative content. `/healthz` reports process liveness. `/readyz` fails during draining or database failure. `/metrics` is hidden unless the exact private operational bearer token is supplied.
