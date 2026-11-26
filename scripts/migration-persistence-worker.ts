import "dotenv/config";
import { Pool } from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/prisma/client";
import { createMigrationStagingStorage, readMigrationRuntimeConfig } from "../src/lib/migration-transport";
import { LocalArtworkObjectStore } from "../src/lib/artwork/local-store";
import { SupabaseArtworkObjectStore } from "../src/lib/artwork/supabase-store";
import { persistRemoteMigrationSession } from "../src/lib/migration-worker";

function argument(name: string): string | undefined { const index = process.argv.indexOf(`--${name}`); return index >= 0 ? process.argv[index + 1] : undefined; }
function required(name: string): string { const value = argument(name); if (!value) throw new Error(`--${name} is required.`); return value; }
async function main(): Promise<void> {
const runtime = readMigrationRuntimeConfig();
const pool = new Pool({ connectionString: runtime.databaseUrl, max: runtime.workerPoolMax, connectionTimeoutMillis: runtime.connectTimeoutMs, statement_timeout: runtime.workerStatementTimeoutMs, idle_in_transaction_session_timeout: runtime.idleTransactionTimeoutMs }); const client = new PrismaClient({ adapter: new PrismaPg(pool, { disposeExternalPool: true }) });
const controller = new AbortController(); let stopping = false; let forceExit: NodeJS.Timeout | undefined;
const abort = () => {
  if (stopping) return;
  stopping = true;
  controller.abort();
  forceExit = setTimeout(() => { process.stderr.write("Migration worker shutdown grace period expired.\n"); process.exit(1); }, runtime.shutdownGraceMs);
  forceExit.unref();
};
process.once("SIGINT", abort); process.once("SIGTERM", abort);
try {
  const provider = argument("artwork-provider") ?? "local"; const artworkDirectory = argument("artwork-root");
  if (provider !== "local" && provider !== "supabase") throw new Error("--artwork-provider must be local or supabase.");
  if (provider === "local" && !artworkDirectory) throw new Error("--artwork-root is required for local artwork storage.");
  const artworkStore = provider === "supabase" ? new SupabaseArtworkObjectStore() : new LocalArtworkObjectStore(artworkDirectory);
  const result = await persistRemoteMigrationSession({ client, staging: createMigrationStagingStorage(), sessionId: required("session-id"), actorUserId: required("actor-user-id"), workRoot: required("work-root"), artworkDirectory, artworkStore, artworkConcurrency: argument("artwork-concurrency") ? Number(argument("artwork-concurrency")) : runtime.workerConcurrency, memoryBudgetBytes: argument("memory-budget-mib") ? Number(argument("memory-budget-mib")) * 1024 * 1024 : undefined, memoryHardLimitBytes: argument("memory-hard-limit-mib") ? Number(argument("memory-hard-limit-mib")) * 1024 * 1024 : runtime.workerMemoryHardLimitBytes, temporaryDiskBudgetBytes: argument("temporary-disk-mib") ? Number(argument("temporary-disk-mib")) * 1024 * 1024 : runtime.workerTemporaryDiskLimitBytes, batchLeaseWindow: argument("batch-lease-window") ? Number(argument("batch-lease-window")) : undefined, signal: controller.signal });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
} finally { if (forceExit) clearTimeout(forceExit); process.off("SIGINT", abort); process.off("SIGTERM", abort); await client.$disconnect(); }
}
void main().catch((error) => { process.stderr.write(`${error instanceof Error ? error.message : "Migration worker failed."}\n`); process.exitCode = 1; });
