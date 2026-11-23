# Isolated migration containers

These definitions are templates for the isolated pilot. They pin Node.js 22.23.0, run as a non-root user, declare CPU/memory/temporary-disk limits, and reference runtime secrets without embedding values.

The control service exposes `/healthz` and dependency-aware `/readyz`. `/metrics` is intentionally private and requires `MIGRATION_OPERATIONAL_TOKEN`. The worker Job template must be copied and supplied with reviewed `--session-id`, `--actor-user-id`, `--work-root`, and artwork-provider arguments for one sealed session. The cleanup CronJob has no network-facing service.

Do not apply this file to Preview or Production. Provision a separate database, private staging bucket, identities, and network policy before adapting it for an isolated pilot.
