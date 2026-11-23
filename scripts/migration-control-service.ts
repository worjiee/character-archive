import "dotenv/config";
import { Pool } from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/prisma/client";
import { createMigrationHttpService, createMigrationStagingStorage, readMigrationRuntimeConfig, setMigrationServiceDraining } from "../src/lib/migration-transport";

const runtime = readMigrationRuntimeConfig();
const publicBaseUrl = required("MIGRATION_PUBLIC_BASE_URL");
const secret = Buffer.from(required("MIGRATION_UPLOAD_TOKEN_SECRET"), "base64url");
if (secret.length < 32) throw new Error("MIGRATION_UPLOAD_TOKEN_SECRET must decode to at least 32 bytes.");
const listenHost = process.env.MIGRATION_LISTEN_HOST ?? "127.0.0.1";
const listenPort = Number(process.env.MIGRATION_LISTEN_PORT ?? "8787");
const isLoopback = listenHost === "127.0.0.1" || listenHost === "::1";
if (!isLoopback && (process.env.MIGRATION_ENABLE_REMOTE_LISTENER !== "true" || !publicBaseUrl.startsWith("https://") || (process.env.MIGRATION_STAGING_PROVIDER ?? "local") === "local")) throw new Error("Remote listening requires explicit enablement, HTTPS, and direct S3 staging.");
const pool = new Pool({ connectionString: runtime.databaseUrl, max: runtime.controlPoolMax, connectionTimeoutMillis: runtime.connectTimeoutMs, statement_timeout: runtime.statementTimeoutMs, idle_in_transaction_session_timeout: runtime.idleTransactionTimeoutMs });
const client = new PrismaClient({ adapter: new PrismaPg(pool, { disposeExternalPool: true }) });
const staging = createMigrationStagingStorage();
const server = createMigrationHttpService({ client, staging, uploadTokenSecret: secret, publicBaseUrl, operationalToken: process.env.MIGRATION_OPERATIONAL_TOKEN });
server.listen(listenPort, listenHost, () => process.stdout.write(`Migration control service listening on ${listenHost}:${listenPort}.\n`));
let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => {
  if (stopping) return;
  stopping = true;
  setMigrationServiceDraining(server);
  const force = setTimeout(() => process.exit(1), runtime.shutdownGraceMs); force.unref();
  server.close(async () => { clearTimeout(force); await client.$disconnect(); process.exit(0); });
  server.closeIdleConnections();
});
function required(name: string): string { const value = process.env[name]; if (!value) throw new Error(`${name} is required.`); return value; }
