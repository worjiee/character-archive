import { generateKeyPairSync } from "node:crypto";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PrismaClient } from "../../../generated/prisma/client";
import { sha256Hex } from "./canonical";
import { createRemoteMigrationSession, registerMigrationBatch, transitionMigrationBatch } from "./service";
import type { AuthenticatedMigrationPrincipal } from "./types";
import { manifest } from "./validation.test";
import { createIsolatedPostgresDatabase, type IsolatedPostgresDatabase } from "../testing/isolated-postgres";

const connectionString = process.env.MIGRATION_PROTOCOL_TEST_DATABASE_URL;
const suite = connectionString ? describe : describe.skip;

suite("remote migration database concurrency", () => {
  let pool: Pool;
  let client: PrismaClient;
  let principal: AuthenticatedMigrationPrincipal;
  let sessionId: string;
  let database: IsolatedPostgresDatabase;

  beforeAll(async () => {
    database = await createIsolatedPostgresDatabase(connectionString!, "protocol-service");
    pool = new Pool({ connectionString: database.connectionString, max: 8 });
    client = new PrismaClient({ adapter: new PrismaPg(pool, { disposeExternalPool: false }) });
  });

  afterAll(async () => {
    await client.$disconnect();
    await pool.end();
    await database.dispose();
  });

  beforeEach(async () => {
    const testNow = new Date();
    await client.migrationAuditEvent.deleteMany();
    await client.migrationRequestNonce.deleteMany();
    await client.migrationRateLimitBucket.deleteMany();
    await client.migrationUpload.deleteMany();
    await client.migrationBatchLease.deleteMany();
    await client.migrationSessionLease.deleteMany();
    await client.migrationCleanupLease.deleteMany();
    await client.migrationBatch.deleteMany();
    await client.remoteMigrationSession.deleteMany();
    await client.migrationCredential.deleteMany();
    const { publicKey } = generateKeyPairSync("ed25519");
    const publicKeySpki = publicKey.export({ format: "der", type: "spki" });
    const credential = await client.migrationCredential.create({
      data: {
        label: "Synthetic V3.1 integration credential",
        publicKeySpki,
        keyFingerprint: sha256Hex(publicKeySpki),
        scopes: ["SESSION_CREATE", "BATCH_REGISTER", "UPLOAD_AUTHORIZE", "BATCH_SEAL", "SESSION_CANCEL"],
        notBefore: new Date(testNow.getTime() - 60_000),
        expiresAt: new Date(testNow.getTime() + 24 * 60 * 60 * 1_000),
        maxSessionRecords: BigInt(10),
        maxSessionBytes: BigInt(1024 * 1024),
        maxBatchRecords: 10,
        maxBatchBytes: BigInt(1024 * 1024),
      },
    });
    principal = {
      credential: {
        ...credential,
        scopes: credential.scopes,
        allowedPlatform: "JANITOR_AI",
      },
      scope: "SESSION_CREATE",
      nonceHash: "c".repeat(64),
      requestIdHash: "d".repeat(64),
      signedAt: testNow,
    };
    const session = await createRemoteMigrationSession(client, principal, {
      clientSessionId: "client-session-0001",
      sourceFingerprint: "e".repeat(64),
      sourceContract: "JANITOR_AI_SQLITE_CONTRACT",
      sourceContractVersion: 1,
      recordQuota: BigInt(4),
      byteQuota: BigInt(64 * 1024),
      expiresAt: new Date(testNow.getTime() + 60 * 60 * 1_000),
    }, testNow);
    sessionId = session.id;
    principal = { ...principal, scope: "BATCH_REGISTER" };
  });

  it("registers concurrent identical batches once without double-reserving quota", async () => {
    const value = { ...manifest(), sessionId, records: { characters: 1, lorebooks: 0, characterLorebookLinks: 0, exportSkipped: 0, total: 1 } };
    const results = await Promise.all([
      registerMigrationBatch(client, principal, sessionId, value),
      registerMigrationBatch(client, principal, sessionId, value),
    ]);
    expect(results.filter((result) => !result.duplicate)).toHaveLength(1);
    expect(results.filter((result) => result.duplicate)).toHaveLength(1);
    expect(await client.migrationBatch.count()).toBe(1);
    expect(await client.remoteMigrationSession.findUnique({ where: { id: sessionId }, select: { recordsReserved: true } })).toEqual({ recordsReserved: BigInt(1) });
  });

  it("rejects a conflicting duplicate digest", async () => {
    const value = { ...manifest(), sessionId, records: { characters: 1, lorebooks: 0, characterLorebookLinks: 0, exportSkipped: 0, total: 1 } };
    await registerMigrationBatch(client, principal, sessionId, value);
    await expect(registerMigrationBatch(client, principal, sessionId, { ...value, payload: { ...value.payload, sha256: "f".repeat(64) } })).rejects.toMatchObject({ code: "MIGRATION_BATCH_CONFLICT" });
  });

  it("enforces quotas and cross-session ownership", async () => {
    const value = { ...manifest(), sessionId, records: { characters: 4, lorebooks: 0, characterLorebookLinks: 0, exportSkipped: 0, total: 4 } };
    await registerMigrationBatch(client, principal, sessionId, value);
    const second = { ...value, clientBatchId: "batch-00000002", sequence: 1, cursor: { startExclusive: "character:0004", endInclusive: "character:0005" }, records: { characters: 1, lorebooks: 0, characterLorebookLinks: 0, exportSkipped: 0, total: 1 } };
    await expect(registerMigrationBatch(client, principal, sessionId, second)).rejects.toMatchObject({ code: "MIGRATION_SESSION_QUOTA_EXHAUSTED" });
    await expect(registerMigrationBatch(client, principal, "another-session-01", value)).rejects.toMatchObject({ code: "MIGRATION_CROSS_SESSION_ACCESS" });
  });

  it("enforces the session byte quota independently", async () => {
    await client.remoteMigrationSession.update({ where: { id: sessionId }, data: { byteQuota: BigInt(5_000) } });
    const value = { ...manifest(), sessionId, records: { characters: 1, lorebooks: 0, characterLorebookLinks: 0, exportSkipped: 0, total: 1 } };
    await expect(registerMigrationBatch(client, principal, sessionId, value)).rejects.toMatchObject({ code: "MIGRATION_SESSION_QUOTA_EXHAUSTED" });
  });

  it("allows only explicitly scoped client state transitions", async () => {
    const value = { ...manifest(), sessionId, records: { characters: 1, lorebooks: 0, characterLorebookLinks: 0, exportSkipped: 0, total: 1 } };
    const registered = await registerMigrationBatch(client, principal, sessionId, value);
    await expect(transitionMigrationBatch(client, { ...principal, scope: "BATCH_REGISTER" }, sessionId, registered.batchId, "UPLOADING")).rejects.toMatchObject({ code: "MIGRATION_SCOPE_FORBIDDEN" });
    await expect(transitionMigrationBatch(client, { ...principal, scope: "UPLOAD_AUTHORIZE" }, sessionId, registered.batchId, "UPLOADING")).resolves.toBe("UPLOADING");
    await expect(transitionMigrationBatch(client, { ...principal, scope: "BATCH_SEAL" }, sessionId, registered.batchId, "SEALED")).resolves.toBe("SEALED");
    await expect(transitionMigrationBatch(client, { ...principal, scope: "BATCH_SEAL" }, sessionId, registered.batchId, "VERIFYING")).rejects.toMatchObject({ code: "MIGRATION_TRANSITION_INTERNAL_ONLY" });
  });
});
