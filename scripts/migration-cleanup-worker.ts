import "dotenv/config";
import { randomUUID } from "node:crypto";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { PrismaClient } from "../generated/prisma/client";
import { createMigrationStagingStorage, readMigrationRuntimeConfig, required } from "../src/lib/migration-transport";
import { cleanupAbandonedMigrationData } from "../src/lib/migration-worker";

async function main(): Promise<void> {
  const runtime = readMigrationRuntimeConfig();
  const pool = new Pool({ connectionString: runtime.databaseUrl, max: runtime.cleanupPoolMax, connectionTimeoutMillis: runtime.connectTimeoutMs, statement_timeout: runtime.statementTimeoutMs, idle_in_transaction_session_timeout: runtime.idleTransactionTimeoutMs });
  const client = new PrismaClient({ adapter: new PrismaPg(pool, { disposeExternalPool: true }) });
  try {
    const result = await cleanupAbandonedMigrationData({ client, staging: createMigrationStagingStorage(), workRoot: required(process.env, "MIGRATION_WORK_ROOT"), owner: `cleanup-${randomUUID()}` });
    process.stdout.write(`${JSON.stringify(result)}\n`); if (result.failures > 0) process.exitCode = 2;
  } finally { await client.$disconnect(); }
}
void main().catch((error) => { process.stderr.write(`${error instanceof Error ? error.message : "Migration cleanup failed."}\n`); process.exitCode = 1; });
