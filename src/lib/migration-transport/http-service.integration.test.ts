import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PrismaClient } from "../../../generated/prisma/client";
import { canonicalJson, sha256Hex, signMigrationRequest } from "../migration-protocol";
import { createDeterministicBundle } from "./bundle";
import { MigrationTransportClient } from "./client";
import { createMigrationHttpService } from "./http-service";
import { LocalResumableStagingStorage } from "./local-staging";
import { createIsolatedPostgresDatabase, type IsolatedPostgresDatabase } from "../testing/isolated-postgres";

const connectionString = process.env.MIGRATION_PROTOCOL_TEST_DATABASE_URL;
const suite = connectionString ? describe : describe.skip;

suite("V3.2 isolated HTTP transport", () => {
  let pool: Pool, prisma: PrismaClient, root: string, port: number, server: ReturnType<typeof createMigrationHttpService>;
  let database: IsolatedPostgresDatabase;
  let client: MigrationTransportClient, credentialId: string, privatePem: string;
  const secret = randomBytes(32);

  beforeAll(async () => { database = await createIsolatedPostgresDatabase(connectionString!, "transport-http"); pool = new Pool({ connectionString: database.connectionString, max: 8 }); prisma = new PrismaClient({ adapter: new PrismaPg(pool, { disposeExternalPool: false }) }); root = await mkdtemp(path.join(os.tmpdir(), "migration-v32-http-")); port = await freePort(); });
  afterAll(async () => { await new Promise<void>((resolve) => server?.close(() => resolve())); await prisma.$disconnect(); await pool.end(); await database.dispose(); await rm(root, { recursive: true, force: true }); });
  beforeEach(async () => {
    if (server?.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    await prisma.migrationAuditEvent.deleteMany(); await prisma.migrationRequestNonce.deleteMany(); await prisma.migrationRateLimitBucket.deleteMany(); await prisma.migrationCleanupLease.deleteMany(); await prisma.migrationUpload.deleteMany(); await prisma.migrationBatchLease.deleteMany(); await prisma.migrationSessionLease.deleteMany(); await prisma.migrationBatch.deleteMany(); await prisma.remoteMigrationSession.deleteMany(); await prisma.migrationCredential.deleteMany();
    const keys = generateKeyPairSync("ed25519"); privatePem = keys.privateKey.export({ format: "pem", type: "pkcs8" }).toString(); const spki = keys.publicKey.export({ format: "der", type: "spki" });
    const credential = await prisma.migrationCredential.create({ data: { label: "Synthetic transport credential", publicKeySpki: spki, keyFingerprint: sha256Hex(spki), scopes: ["SESSION_CREATE", "BATCH_REGISTER", "UPLOAD_AUTHORIZE", "BATCH_SEAL", "STATUS_READ", "RECONCILIATION_READ", "SESSION_FINALIZE", "SESSION_CANCEL"], notBefore: new Date(Date.now() - 60_000), expiresAt: new Date(Date.now() + 3_600_000), maxSessionRecords: BigInt(100), maxSessionBytes: BigInt(10_000_000), maxBatchRecords: 100, maxBatchBytes: BigInt(10_000_000) } });
    credentialId = credential.id; client = new MigrationTransportClient(`http://127.0.0.1:${port}`, credentialId, privatePem);
    server = createMigrationHttpService({ client: prisma, staging: new LocalResumableStagingStorage(root), uploadTokenSecret: secret, publicBaseUrl: `http://127.0.0.1:${port}` }); await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  });

  it("transfers, resumes, verifies, survives restart, and never persists catalog data", async () => {
    const catalogBefore = { characters: await prisma.character.count(), artwork: await prisma.artworkAsset.count(), versions: await prisma.characterVersion.count() };
    const session = await createSession(); const payloadPath = "normalized/characters.jsonl"; const payload = Buffer.from("{\"synthetic\":true}\n"); const bundle = createDeterministicBundle([{ path: payloadPath, kind: "NORMALIZED", bytes: payload, recordCount: 1 }]);
    const manifest = batchManifest(session.id, payloadPath, payload);
    const batch = await client.control<{ batchId: string }>("POST", `/migration/v1/sessions/${session.id}/batches`, "BATCH_REGISTER", manifest);
    const duplicate = await client.control<{ duplicate: boolean }>("POST", `/migration/v1/sessions/${session.id}/batches`, "BATCH_REGISTER", manifest); expect(duplicate.duplicate).toBe(true);
    const auth = await client.control<{ uploadId: string; uploadUrl: string; token: string }>("POST", `/migration/v1/sessions/${session.id}/batches/${batch.batchId}/uploads/authorize`, "UPLOAD_AUTHORIZE", { clientUploadId: "bundle-upload-0001", byteLength: bundle.length, sha256: sha256Hex(bundle) });
    const file = path.join(root, "source.bundle"); await writeFile(file, bundle);
    const first = Math.floor(bundle.length / 2); const partial = await fetch(auth.uploadUrl, { method: "PATCH", body: new Blob([Uint8Array.from(bundle.subarray(0, first))]), headers: { authorization: `MigrationUpload ${auth.token}`, "upload-offset": "0" } }); expect(partial.status).toBe(204);
    await new Promise<void>((resolve) => server.close(() => resolve())); server = createMigrationHttpService({ client: prisma, staging: new LocalResumableStagingStorage(root), uploadTokenSecret: secret, publicBaseUrl: `http://127.0.0.1:${port}` }); await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
    await client.upload(auth.uploadUrl, auth.token, file, first);
    const sealed = await client.control<{ state: string }>("POST", `/migration/v1/sessions/${session.id}/batches/${batch.batchId}/seal`, "BATCH_SEAL", {}); expect(sealed.state).toBe("PERSISTING");
    await expect(client.control("POST", `/migration/v1/sessions/${session.id}/finalize`, "SESSION_FINALIZE", {})).resolves.toEqual({ status: "SEALED", batchCount: 1 });
    expect({ characters: await prisma.character.count(), artwork: await prisma.artworkAsset.count(), versions: await prisma.characterVersion.count() }).toEqual(catalogBefore);
  });

  it("rejects invalid, revoked, wrongly scoped, replayed, and cross-session requests", async () => {
    const target = "/migration/v1/sessions"; const body = Buffer.from(JSON.stringify(sessionInput("auth-check-session"))); const signed = signedHeaders("POST", target, "SESSION_CREATE", body);
    const first = await fetch(`http://127.0.0.1:${port}${target}`, { method: "POST", body, headers: signed }); expect(first.status).toBe(201);
    const replay = await fetch(`http://127.0.0.1:${port}${target}`, { method: "POST", body, headers: signed }); expect(replay.status).toBe(409);
    const sessionId = (await first.json() as { id: string }).id;
    const invalidSignature = { ...signed, "x-migration-signature": `${signed["x-migration-signature"].slice(0, -1)}x`, "x-migration-nonce": randomBytes(18).toString("base64url"), "x-migration-request-id": randomUUID().replaceAll("-", "") };
    expect((await fetch(`http://127.0.0.1:${port}${target}`, { method: "POST", body, headers: invalidSignature })).status).toBe(401);
    const wrongScope = { ...signedHeaders("POST", target, "SESSION_CREATE", body), "x-migration-scope": "STATUS_READ" };
    expect((await fetch(`http://127.0.0.1:${port}${target}`, { method: "POST", body, headers: wrongScope })).status).toBe(403);
    await expect(client.control("GET", "/migration/v1/sessions/nonexistent-session", "STATUS_READ")).rejects.toThrow("MIGRATION_CROSS_SESSION_ACCESS");
    expect(await client.control("GET", `/migration/v1/sessions/${sessionId}`, "STATUS_READ")).toBeTruthy();
    await prisma.migrationCredential.update({ where: { id: credentialId }, data: { revokedAt: new Date() } });
    await expect(client.control("POST", target, "SESSION_CREATE", sessionInput("revoked-session-01"))).rejects.toThrow("MIGRATION_CREDENTIAL_REVOKED");
  });

  it("detects conflicting batches, quota exhaustion, corruption, and cancellation", async () => {
    const session = await createSession(); const payload = Buffer.from("{}\n"); const manifest = batchManifest(session.id, "normalized/a.jsonl", payload);
    const batch = await client.control<{ batchId: string }>("POST", `/migration/v1/sessions/${session.id}/batches`, "BATCH_REGISTER", manifest);
    await expect(client.control("POST", `/migration/v1/sessions/${session.id}/batches`, "BATCH_REGISTER", { ...manifest, payload: { ...manifest.payload, sha256: "f".repeat(64) } })).rejects.toThrow("MIGRATION_BATCH_CONFLICT");
    await prisma.remoteMigrationSession.update({ where: { id: session.id }, data: { recordQuota: BigInt(1) } });
    await expect(client.control("POST", `/migration/v1/sessions/${session.id}/batches`, "BATCH_REGISTER", { ...manifest, clientBatchId: "batch-00000002", sequence: 1, cursor: { startExclusive: "1", endInclusive: "2" } })).rejects.toThrow("MIGRATION_SESSION_QUOTA_EXHAUSTED");
    const auth = await client.control<{ uploadUrl: string; token: string }>("POST", `/migration/v1/sessions/${session.id}/batches/${batch.batchId}/uploads/authorize`, "UPLOAD_AUTHORIZE", { clientUploadId: "bundle-upload-0001", byteLength: 4, sha256: sha256Hex("good") });
    const corrupt = await fetch(auth.uploadUrl, { method: "PATCH", body: "evil", headers: { authorization: `MigrationUpload ${auth.token}`, "upload-offset": "0" } }); expect(corrupt.status).toBe(400); expect((await corrupt.json() as { error: string }).error).toBe("MIGRATION_UPLOAD_DIGEST_MISMATCH");
    await client.control("POST", `/migration/v1/sessions/${session.id}/cancel`, "SESSION_CANCEL", {});
    const head = await fetch(auth.uploadUrl, { method: "HEAD", headers: { authorization: `MigrationUpload ${auth.token}` } }); expect(head.status).toBe(400);
  });

  it("returns content-free session, batch, and reconciliation status", async () => {
    const session = await createSession(); const status = await client.control<Record<string, unknown>>("GET", `/migration/v1/sessions/${session.id}`, "STATUS_READ"); expect(status.status).toBe("ACTIVE");
    const reconciliation = await client.control<Record<string, unknown>>("GET", `/migration/v1/sessions/${session.id}/reconciliation`, "RECONCILIATION_READ"); expect(reconciliation).toEqual(expect.objectContaining({ batchCount: 0, sessionStatus: "ACTIVE" })); expect(JSON.stringify(reconciliation)).not.toContain("creative");
  });

  async function createSession() { return await client.control<{ id: string }>("POST", "/migration/v1/sessions", "SESSION_CREATE", sessionInput(`session-${randomUUID().slice(0, 16)}`)); }
  function signedHeaders(method: string, target: string, scope: "SESSION_CREATE", body: Buffer) { const timestamp = String(Math.floor(Date.now() / 1000)), nonce = randomBytes(18).toString("base64url"), requestId = randomUUID().replaceAll("-", ""), bodySha256 = sha256Hex(body); const signature = signMigrationRequest({ credentialId, scope, timestamp, nonce, requestId, bodySha256, method, target, body }, privatePem); return { "content-type": "application/json", "x-migration-credential": credentialId, "x-migration-scope": scope, "x-migration-timestamp": timestamp, "x-migration-nonce": nonce, "x-migration-request-id": requestId, "x-migration-body-sha256": bodySha256, "x-migration-signature": signature }; }
});

function sessionInput(clientSessionId: string) { return { clientSessionId, sourceFingerprint: "a".repeat(64), sourceContract: "JANITOR_AI_SQLITE_CONTRACT", sourceContractVersion: 1, recordQuota: "10", byteQuota: "1000000", expiresAt: new Date(Date.now() + 1_800_000).toISOString() }; }
function batchManifest(sessionId: string, payloadPath: string, payload: Buffer) { return { protocolVersion: 1, sourceContract: "JANITOR_AI_SQLITE_CONTRACT", sourceContractVersion: 1, sessionId, clientBatchId: "batch-00000001", sequence: 0, cursor: { startExclusive: null, endInclusive: "1" }, records: { characters: 1, lorebooks: 0, characterLorebookLinks: 0, exportSkipped: 0, total: 1 }, payload: { sha256: createPayloadDigest(payloadPath, payload), byteLength: payload.length }, artwork: { objectCount: 0, byteLength: 0, manifestSha256: sha256Hex(canonicalJson([])) } }; }
function createPayloadDigest(payloadPath: string, payload: Buffer) { return sha256Hex(Buffer.concat([Buffer.from(payloadPath), Buffer.from([0]), payload])); }
async function freePort(): Promise<number> { return await new Promise((resolve, reject) => { const server = net.createServer(); server.once("error", reject); server.listen(0, "127.0.0.1", () => { const address = server.address(); const port = typeof address === "object" && address ? address.port : 0; server.close((error) => error ? reject(error) : resolve(port)); }); }); }
