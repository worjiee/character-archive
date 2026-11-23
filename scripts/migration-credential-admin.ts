import "dotenv/config";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createPublicKey } from "node:crypto";
import { Pool } from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/prisma/client";
import { isMigrationScope, type MigrationScope } from "../src/lib/migration-protocol";
import { readMigrationRuntimeConfig } from "../src/lib/migration-transport";

async function main(): Promise<void> {
  const args = parse(process.argv.slice(2)); const action = args.get("action"); const runtime = readMigrationRuntimeConfig();
  const pool = new Pool({ connectionString: runtime.databaseUrl, max: 2, connectionTimeoutMillis: runtime.connectTimeoutMs, statement_timeout: runtime.statementTimeoutMs }); const client = new PrismaClient({ adapter: new PrismaPg(pool, { disposeExternalPool: true }) });
  try {
    if (action === "revoke") {
      const id = required(args, "credential-id"); const changed = await client.migrationCredential.updateMany({ where: { id, revokedAt: null }, data: { revokedAt: new Date() } });
      if (changed.count !== 1) throw new Error("Migration credential was not active or did not exist.");
      await client.remoteMigrationSession.updateMany({ where: { credentialId: id, status: "ACTIVE" }, data: { status: "CANCELLED", lastActivityAt: new Date() } });
      process.stdout.write(`Revoked migration credential ${id} and cancelled its active sessions.\n`); return;
    }
    if (action !== "provision") throw new Error("--action must be provision or revoke.");
    const publicKey = createPublicKey(await readFile(required(args, "public-key"), "utf8")); if (publicKey.asymmetricKeyType !== "ed25519") throw new Error("Public key must be Ed25519.");
    const spki = publicKey.export({ format: "der", type: "spki" }); const scopes = required(args, "scopes").split(",").map((value) => value.trim()); if (!scopes.every(isMigrationScope)) throw new Error("One or more migration scopes are invalid.");
    const expiresAt = new Date(required(args, "expires-at")); if (!Number.isFinite(expiresAt.getTime()) || expiresAt <= new Date()) throw new Error("--expires-at must be a future ISO timestamp.");
    const credential = await client.migrationCredential.create({ data: { label: required(args, "label"), publicKeySpki: spki, keyFingerprint: createHash("sha256").update(spki).digest("hex"), scopes: scopes as MigrationScope[], notBefore: new Date(), expiresAt, maxSessionRecords: BigInt(integer(args, "max-session-records", 1, 10_000)), maxSessionBytes: BigInt(integer(args, "max-session-bytes", 1, Number.MAX_SAFE_INTEGER)), maxBatchRecords: integer(args, "max-batch-records", 1, 2_000), maxBatchBytes: BigInt(integer(args, "max-batch-bytes", 1, Number.MAX_SAFE_INTEGER)) } });
    process.stdout.write(`Provisioned migration credential ${credential.id}; private key material was not accepted or stored.\n`);
  } finally { await client.$disconnect(); }
}
function parse(values: string[]): Map<string, string> { const result = new Map<string, string>(); for (let index = 0; index < values.length; index += 2) { const key = values[index]; const value = values[index + 1]; if (!key?.startsWith("--") || !value) throw new Error("Arguments must use --name value pairs."); result.set(key.slice(2), value); } return result; }
function required(values: Map<string, string>, name: string): string { const value = values.get(name); if (!value) throw new Error(`--${name} is required.`); return value; }
function integer(values: Map<string, string>, name: string, minimum: number, maximum: number): number { const value = Number(required(values, name)); if (!Number.isSafeInteger(value) || value < minimum || value > maximum) throw new Error(`--${name} is invalid.`); return value; }
void main().catch((error) => { process.stderr.write(`${error instanceof Error ? error.message : "Migration credential administration failed."}\n`); process.exitCode = 1; });
