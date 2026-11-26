import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PrismaClient } from "../../../generated/prisma/client";
import type { NormalizedCharacterOutput } from "../importers/sqlite-contract";
import { canonicalJson, sha256Hex } from "../migration-protocol";
import { createDeterministicBundle, LocalResumableStagingStorage } from "../migration-transport";
import { enforceMemoryThreshold, persistRemoteMigrationSession } from "./worker";
import { cleanupAbandonedMigrationData } from "./cleanup";
import { createIsolatedPostgresDatabase, type IsolatedPostgresDatabase } from "../testing/isolated-postgres";

const connectionString = process.env.MIGRATION_WORKER_TEST_DATABASE_URL;
const suite = connectionString ? describe : describe.skip;

suite("V3.3 persistence worker", () => {
  let pool: Pool, client: PrismaClient, root: string, storage: LocalResumableStagingStorage, actorUserId: string;
  let database: IsolatedPostgresDatabase;
  beforeAll(async () => { database = await createIsolatedPostgresDatabase(connectionString!, "worker-persistence"); pool = new Pool({ connectionString: database.connectionString, max: 8 }); client = new PrismaClient({ adapter: new PrismaPg(pool, { disposeExternalPool: false }) }); root = await mkdtemp(path.join(os.tmpdir(), "migration-worker-test-")); storage = new LocalResumableStagingStorage(path.join(root, "staging")); });
  afterAll(async () => { await client.$disconnect(); await pool.end(); await database.dispose(); await rm(root, { recursive: true, force: true }); });
  beforeEach(async () => {
    await client.migrationAuditEvent.deleteMany(); await client.migrationRequestNonce.deleteMany(); await client.migrationRateLimitBucket.deleteMany(); await client.migrationCleanupLease.deleteMany(); await client.migrationBatchLease.deleteMany(); await client.migrationSessionLease.deleteMany(); await client.migrationUpload.deleteMany(); await client.migrationBatch.deleteMany(); await client.remoteMigrationSession.deleteMany(); await client.ingestionDeferredLink.deleteMany(); await client.ingestionRecord.deleteMany(); await client.ingestionSourceLedger.deleteMany(); await client.ingestionRun.deleteMany(); await client.characterVersion.deleteMany(); await client.characterLorebook.deleteMany(); await client.sourceTag.deleteMany(); await client.characterTag.deleteMany(); await client.greeting.deleteMany(); await client.characterSource.deleteMany(); await client.character.deleteMany(); await client.lorebook.deleteMany(); await client.artworkAsset.deleteMany(); await client.migrationCredential.deleteMany(); await client.user.deleteMany();
    const actor = await client.user.create({ data: { id: "migration-worker-actor", username: "Migration Worker", normalizedUsername: "migration-worker", passwordHash: "synthetic-not-a-real-password", role: "ADMIN" } }); actorUserId = actor.id;
  });

  it("recovers after durable ingestion without creating duplicates", async () => {
    const sessionId = await seedSession();
    await expect(persistRemoteMigrationSession(options(sessionId, { failAfterIngestion: true }))).rejects.toThrow("SIMULATED_POST_INGESTION_FAILURE");
    expect(await client.character.count()).toBe(1); expect(await client.characterVersion.count()).toBe(1); expect(await client.ingestionSourceLedger.count({ where: { disposition: "RIGHTS_HOLD" } })).toBe(1);
    const result = await persistRemoteMigrationSession(options(sessionId));
    expect(result.resumed).toBe(true); expect(result.summary.characters.processed).toBe(2);
    expect(await client.character.count()).toBe(1); expect(await client.characterVersion.count()).toBe(1); expect(await client.characterSource.count()).toBe(1);
    expect(await client.migrationBatch.count({ where: { sessionId, state: "COMMITTED" } })).toBe(1);
    expect(await client.remoteMigrationSession.findUnique({ where: { id: sessionId }, select: { status: true } })).toEqual({ status: "COMPLETED" });
    await expect(persistRemoteMigrationSession(options(sessionId))).resolves.toMatchObject({ resumed: true, batchCount: 1 });
    expect(await client.character.count()).toBe(1); expect(await client.characterVersion.count()).toBe(1);
  });

  it("allows only one concurrent worker and reclaims an expired lease", async () => {
    const sessionId = await seedSession(); const batch = await client.migrationBatch.findFirstOrThrow({ where: { sessionId } });
    await client.migrationBatchLease.create({ data: { batchId: batch.id, leaseOwner: "dead-worker", acquiredAt: new Date(Date.now() - 60_000), heartbeatAt: new Date(Date.now() - 60_000), expiresAt: new Date(Date.now() - 1_000) } });
    await client.migrationSessionLease.create({ data: { sessionId, leaseOwner: "dead-session-worker", acquiredAt: new Date(Date.now() - 60_000), heartbeatAt: new Date(Date.now() - 60_000), expiresAt: new Date(Date.now() - 1_000) } });
    const results = await Promise.allSettled([persistRemoteMigrationSession(options(sessionId, { workerId: "worker-one" })), persistRemoteMigrationSession(options(sessionId, { workerId: "worker-two" }))]);
    expect(results.filter((value) => value.status === "fulfilled")).toHaveLength(1); expect(results.filter((value) => value.status === "rejected")).toHaveLength(1);
    expect(await client.character.count()).toBe(1); expect(await client.characterVersion.count()).toBe(1);
  });

  it("fails closed before work when disk or memory limits are exceeded", async () => {
    const sessionId = await seedSession();
    await expect(persistRemoteMigrationSession(options(sessionId, { temporaryDiskBudgetBytes: 64 * 1024 * 1024 }))).rejects.toThrow("MIGRATION_TEMPORARY_DISK_QUOTA_EXCEEDED");
    expect(() => enforceMemoryThreshold(256 * 1024 * 1024, 128 * 1024 * 1024)).toThrow("MIGRATION_MEMORY_LIMIT_EXCEEDED");
    expect(await client.character.count()).toBe(0);
  });

  it("interrupts gracefully, stops before new work, and releases owned leases", async () => {
    const sessionId = await seedSession();
    const alreadyStopped = new AbortController(); alreadyStopped.abort();
    await expect(persistRemoteMigrationSession(options(sessionId, { signal: alreadyStopped.signal, workerId: "graceful-prestart" }))).rejects.toThrow("MIGRATION_WORKER_INTERRUPTED");
    expect(await client.migrationSessionLease.count({ where: { sessionId } })).toBe(0);
    expect(await client.migrationBatchLease.count()).toBe(0);
    expect(await client.character.count()).toBe(0);

    const controller = new AbortController(); let materializations = 0;
    const interruptingStorage = new Proxy(storage, { get(target, property, receiver) {
      if (property === "materialize") return async (...args: Parameters<typeof storage.materialize>) => { materializations += 1; await target.materialize(...args); controller.abort(); };
      return Reflect.get(target, property, receiver);
    } });
    await expect(persistRemoteMigrationSession({ ...options(sessionId), staging: interruptingStorage, signal: controller.signal, workerId: "graceful-active" })).rejects.toThrow("MIGRATION_WORKER_INTERRUPTED");
    expect(materializations).toBe(1);
    expect(await client.migrationSessionLease.count({ where: { sessionId } })).toBe(0);
    expect(await client.migrationBatchLease.count()).toBe(0);
    expect(await client.migrationBatch.count({ where: { sessionId, state: "RETRYABLE" } })).toBe(1);
  });

  it("retries cleanup failures and never targets committed evidence", async () => {
    const sessionId = await seedSession(); const upload = await client.migrationUpload.findFirstOrThrow({ where: { batch: { sessionId } } });
    await client.migrationUpload.update({ where: { id: upload.id }, data: { state: "FAILED", authorizationExpiresAt: new Date(Date.now() - 60_000) } });
    let fail = true; const failingStorage = new Proxy(storage, { get(target, property, receiver) { if (property === "cleanupUncommitted") return async (...args: Parameters<typeof storage.cleanupUncommitted>) => { if (fail) { fail = false; throw new Error("synthetic cleanup failure"); } return await target.cleanupUncommitted(...args); }; return Reflect.get(target, property, receiver); } });
    const first = await cleanupAbandonedMigrationData({ client, staging: failingStorage, workRoot: path.join(root, "work"), owner: "cleanup-worker-0001" }); expect(first).toMatchObject({ uploadsRemoved: 0, failures: 1 });
    const second = await cleanupAbandonedMigrationData({ client, staging: failingStorage, workRoot: path.join(root, "work"), owner: "cleanup-worker-0002" }); expect(second).toMatchObject({ uploadsRemoved: 1, failures: 0 });
    expect(await client.migrationBatch.count({ where: { sessionId, state: "COMMITTED" } })).toBe(0);
  });

  function options(sessionId: string, extra: Partial<Parameters<typeof persistRemoteMigrationSession>[0]> = {}) { return { client, staging: storage, sessionId, actorUserId, workRoot: path.join(root, "work"), artworkDirectory: path.join(root, "artwork"), memoryBudgetBytes: 64 * 1024 * 1024, ...extra }; }
  async function seedSession(): Promise<string> {
    const { publicKey } = generateKeyPairSync("ed25519"); const spki = publicKey.export({ format: "der", type: "spki" });
    const credential = await client.migrationCredential.create({ data: { label: "Synthetic worker credential", publicKeySpki: spki, keyFingerprint: sha256Hex(spki), scopes: ["SESSION_CREATE", "BATCH_REGISTER", "UPLOAD_AUTHORIZE", "BATCH_SEAL", "SESSION_FINALIZE"], notBefore: new Date(Date.now() - 60_000), expiresAt: new Date(Date.now() + 3_600_000), maxSessionRecords: BigInt(10), maxSessionBytes: BigInt(1_000_000), maxBatchRecords: 10, maxBatchBytes: BigInt(1_000_000) } });
    const session = await client.remoteMigrationSession.create({ data: { credentialId: credential.id, clientSessionId: `worker-session-${Date.now()}`, protocolVersion: 1, sourceContract: "JANITOR_AI_SQLITE_CONTRACT", sourceContractVersion: 1, sourceFingerprint: "a".repeat(64), recordQuota: BigInt(2), byteQuota: BigInt(1_000_000), recordsReserved: BigInt(2), bytesReserved: BigInt(1_000), batchQuota: 64, batchesReserved: 1, expiresAt: new Date(Date.now() + 3_600_000), sealedAt: new Date() } });
    const characters = Buffer.from(`${JSON.stringify(character("11111111-1111-4111-8111-111111111111", false))}\n${JSON.stringify(character("22222222-2222-4222-8222-222222222222", true))}\n`);
    const empty = Buffer.alloc(0); const report = Buffer.from(JSON.stringify({ contractVersion: 1, sourceFormatVersion: 1, sourceCounts: { characters: 2, lorebooks: 0, characterLorebooks: 0, exportSkipped: 0 }, outputCounts: { characters: 2, lorebooks: 0, characterLorebookLinks: 0 }, invalidCounts: { characters: 0, lorebooks: 0, characterLorebookLinks: 0 }, rightsDispositions: { CHARACTER_RIGHTS_HOLD: 1, CHARACTER_STAGED: 1 }, artworkStates: { NOT_CHECKED: 2 }, exportSkipped: { byKind: {}, byReason: {} }, relationshipCounts: { resolved: 0, missingCharacter: 0, missingLorebook: 0 }, sourceMeta: { format_version: "1" } }));
    const entries = [{ path: "normalized/characters-00000000.jsonl", kind: "NORMALIZED" as const, bytes: characters, recordCount: 2 }, { path: "normalized/lorebooks-00000000.jsonl", kind: "NORMALIZED" as const, bytes: empty, recordCount: 0 }, { path: "normalized/links-00000000.jsonl", kind: "NORMALIZED" as const, bytes: empty, recordCount: 0 }, { path: "reports/reconciliation-report.json", kind: "REPORT" as const, bytes: report }, { path: "reports/validation-report.json", kind: "REPORT" as const, bytes: Buffer.from("{}") }];
    const bundle = createDeterministicBundle(entries); const normalized = entries.filter((entry) => entry.kind === "NORMALIZED").sort((a, b) => a.path.localeCompare(b.path)); const payloadHash = sha256Hex(Buffer.concat(normalized.flatMap((entry) => [Buffer.from(entry.path), Buffer.from([0]), entry.bytes])));
    const manifest = { protocolVersion: 1, sourceContract: "JANITOR_AI_SQLITE_CONTRACT", sourceContractVersion: 1, sessionId: session.id, clientBatchId: "worker-batch-0001", sequence: 0, cursor: { startExclusive: null, endInclusive: "2" }, records: { characters: 2, lorebooks: 0, characterLorebookLinks: 0, exportSkipped: 0, total: 2 }, payload: { sha256: payloadHash, byteLength: characters.length }, artwork: { objectCount: 0, byteLength: 0, manifestSha256: sha256Hex(canonicalJson([])) } };
    const batch = await client.migrationBatch.create({ data: { sessionId: session.id, clientBatchId: manifest.clientBatchId, sequence: 0, manifestSha256: sha256Hex(canonicalJson(manifest)), payloadSha256: payloadHash, state: "PERSISTING", recordCount: 2, declaredBytes: BigInt(characters.length), manifest, verifiedAt: new Date() } });
    const uploadId = "workerupload0001"; const key = storage.key(session.id, batch.id, uploadId); await storage.append(key, 0, bundle, bundle.length); await storage.finalize(key, bundle.length, sha256Hex(bundle));
    await client.migrationUpload.create({ data: { id: uploadId, batchId: batch.id, clientUploadId: "worker-upload-0001", kind: "BUNDLE", state: "VERIFIED", stagingKey: key, declaredSha256: sha256Hex(bundle), declaredByteLength: BigInt(bundle.length), receivedBytes: BigInt(bundle.length), verifiedSha256: sha256Hex(bundle), verifiedByteLength: BigInt(bundle.length), verifiedAt: new Date() } }); return session.id;
  }
});

function character(externalId: string, held: boolean): NormalizedCharacterOutput { return { contractVersion: 1, source: { platform: "JANITOR_AI", externalId, sourceUrl: `https://janitorai.com/characters/${externalId}`, payloadSha256: externalId.replaceAll("-", "").padEnd(64, "0").slice(0, 64), sourceCreatedAt: null, sourceUpdatedAt: null, sourceFirstPublishedAt: null, exportVersion: 1, exportedAt: null, flags: { isPublic: !held, isDeleted: false, isForceRemoved: false, isNsfw: false, showDefinition: !held } }, creator: { externalId: "creator-1", name: "Synthetic", verified: false, plusBadge: false, displayPreferences: null }, creativeContent: held ? null : { name: "Eligible Synthetic", chatName: null, description: "Synthetic test", personality: "Synthetic personality", scenario: null, exampleDialogs: null, greetings: [{ externalId: "greeting-1", position: 0, content: "Synthetic greeting" }], tags: [{ origin: "SOURCE", externalId: null, name: "Synthetic", slug: "synthetic" }], sourceTokenCounts: null, lorebookExternalIds: [] }, artwork: { sourceAvatar: null, sourceRawAvatar: null, relativePath: null, state: "NOT_CHECKED", sourceSha256: null, detectedMediaType: null, canonicalExtension: null, byteLength: null, width: null, height: null, errorCode: null, warningCode: null }, disposition: { unpublished: true, creativeTextEmitted: !held, rights: held ? "RIGHTS_HOLD" : "STAGED", reasons: held ? ["DEFINITION_HIDDEN"] : [], moderationReviewRequired: true } }; }
