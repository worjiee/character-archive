export interface MigrationRuntimeConfig {
  databaseUrl: string;
  connectTimeoutMs: number;
  statementTimeoutMs: number;
  workerStatementTimeoutMs: number;
  idleTransactionTimeoutMs: number;
  controlPoolMax: number;
  workerPoolMax: number;
  cleanupPoolMax: number;
  workerConcurrency: number;
  workerMemoryHardLimitBytes: number;
  workerTemporaryDiskLimitBytes: number;
  shutdownGraceMs: number;
}

export function readMigrationRuntimeConfig(env: NodeJS.ProcessEnv = process.env): MigrationRuntimeConfig {
  return {
    databaseUrl: required(env, "MIGRATION_DATABASE_URL"),
    connectTimeoutMs: integer(env, "MIGRATION_DB_CONNECT_TIMEOUT_MS", 10_000, 1_000, 60_000),
    statementTimeoutMs: integer(env, "MIGRATION_DB_STATEMENT_TIMEOUT_MS", 60_000, 1_000, 600_000),
    workerStatementTimeoutMs: integer(env, "MIGRATION_WORKER_DB_STATEMENT_TIMEOUT_MS", 600_000, 30_000, 900_000),
    idleTransactionTimeoutMs: integer(env, "MIGRATION_DB_IDLE_TRANSACTION_TIMEOUT_MS", 60_000, 1_000, 600_000),
    controlPoolMax: integer(env, "MIGRATION_CONTROL_DB_POOL_MAX", 5, 1, 16),
    workerPoolMax: integer(env, "MIGRATION_WORKER_DB_POOL_MAX", 4, 1, 16),
    cleanupPoolMax: integer(env, "MIGRATION_CLEANUP_DB_POOL_MAX", 2, 1, 4),
    workerConcurrency: integer(env, "MIGRATION_WORKER_CONCURRENCY", 2, 1, 8),
    workerMemoryHardLimitBytes: mebibytes(env, "MIGRATION_WORKER_MEMORY_HARD_LIMIT_MIB", 1024, 256, 16_384),
    workerTemporaryDiskLimitBytes: mebibytes(env, "MIGRATION_WORKER_TEMPORARY_DISK_MIB", 4096, 256, 1_048_576),
    shutdownGraceMs: integer(env, "MIGRATION_SHUTDOWN_GRACE_MS", 30_000, 5_000, 300_000),
  };
}

export function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`${name} is required.`);
  return value;
}

export function integer(env: NodeJS.ProcessEnv, name: string, fallback: number, minimum: number, maximum: number): number {
  const value = Number(env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) throw new Error(`${name} is invalid.`);
  return value;
}

function mebibytes(env: NodeJS.ProcessEnv, name: string, fallback: number, minimum: number, maximum: number): number {
  return integer(env, name, fallback, minimum, maximum) * 1024 * 1024;
}
