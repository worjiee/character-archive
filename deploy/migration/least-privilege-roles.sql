-- Run only against the isolated pilot database as its owner. Passwords are set
-- out-of-band by the platform secret manager; this file contains no credentials.
CREATE ROLE character_archive_migration_control NOLOGIN;
CREATE ROLE character_archive_migration_worker NOLOGIN;
CREATE ROLE character_archive_migration_cleanup NOLOGIN;

-- Invoke psql with: -v database_name=<isolated_database_name>
GRANT CONNECT ON DATABASE :"database_name" TO character_archive_migration_control, character_archive_migration_worker, character_archive_migration_cleanup;
GRANT USAGE ON SCHEMA public TO character_archive_migration_control, character_archive_migration_worker, character_archive_migration_cleanup;

GRANT SELECT, INSERT, UPDATE ON "MigrationCredential", "RemoteMigrationSession", "MigrationBatch", "MigrationUpload", "MigrationRequestNonce", "MigrationRateLimitBucket", "MigrationAuditEvent" TO character_archive_migration_control;
GRANT SELECT, INSERT, UPDATE, DELETE ON "MigrationSessionLease", "MigrationBatchLease" TO character_archive_migration_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO character_archive_migration_worker;
GRANT SELECT, UPDATE ON "MigrationUpload" TO character_archive_migration_cleanup;
GRANT SELECT ON "MigrationBatch", "RemoteMigrationSession", "MigrationSessionLease" TO character_archive_migration_cleanup;
GRANT SELECT, INSERT, UPDATE, DELETE ON "MigrationCleanupLease" TO character_archive_migration_cleanup;

REVOKE CREATE ON SCHEMA public FROM character_archive_migration_control, character_archive_migration_worker, character_archive_migration_cleanup;
