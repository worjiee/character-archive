import "dotenv/config";
import { generateKeyPairSync } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { PrismaClient } from "../generated/prisma/client";
import { sha256Hex } from "../src/lib/migration-protocol";

async function main(): Promise<void> {
const databaseUrl = process.env.MIGRATION_DATABASE_URL; const keyFile = process.argv[2];
if (!databaseUrl || !keyFile || process.env.ALLOW_SYNTHETIC_MIGRATION_CREDENTIAL !== "true") throw new Error("Local synthetic credential bootstrap requires explicit database, key path, and opt-in.");
const parsed = new URL(databaseUrl); if (!['127.0.0.1', 'localhost'].includes(parsed.hostname)) throw new Error("Synthetic migration credentials are restricted to local PostgreSQL.");
const resolvedKey = path.resolve(keyFile); if (resolvedKey.startsWith(path.resolve(process.cwd()) + path.sep)) throw new Error("Synthetic private key must be written outside the repository.");
const pool = new Pool({ connectionString: databaseUrl }); const client = new PrismaClient({ adapter: new PrismaPg(pool, { disposeExternalPool: true }) });
try {
  const keys = generateKeyPairSync("ed25519"); const spki = keys.publicKey.export({ format: "der", type: "spki" });
  await writeFile(resolvedKey, keys.privateKey.export({ format: "pem", type: "pkcs8" }), { mode: 0o600, flag: "wx" });
  const credential = await client.migrationCredential.create({ data: { label: "Disposable local V3.3 sample credential", publicKeySpki: spki, keyFingerprint: sha256Hex(spki), scopes: ["SESSION_CREATE", "BATCH_REGISTER", "UPLOAD_AUTHORIZE", "BATCH_SEAL", "STATUS_READ", "RECONCILIATION_READ", "SESSION_FINALIZE", "SESSION_CANCEL"], notBefore: new Date(Date.now() - 60_000), expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1_000), maxSessionRecords: BigInt(10_000), maxSessionBytes: BigInt(2 * 1024 * 1024 * 1024), maxBatchRecords: 2_000, maxBatchBytes: BigInt(256 * 1024 * 1024) } });
  const actor = await client.user.upsert({ where: { normalizedUsername: "local-migration-worker" }, create: { id: "local-migration-worker", username: "Local Migration Worker", normalizedUsername: "local-migration-worker", passwordHash: "synthetic-local-account-not-for-login", role: "ADMIN" }, update: {} });
  process.stdout.write(JSON.stringify({ credentialId: credential.id, actorUserId: actor.id }));
} finally { await client.$disconnect(); }
}
void main().catch((error) => { process.stderr.write(`${error instanceof Error ? error.message : "Synthetic credential bootstrap failed."}\n`); process.exitCode = 1; });
