import { Prisma, type PrismaClient } from "../../../generated/prisma/client";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { safeMigrationAuditMetadata } from "../migration-protocol/audit";
import { MigrationServiceError } from "../migration-protocol/service";
import type { AuthenticatedMigrationPrincipal, BatchManifestV1 } from "../migration-protocol/types";
import { verifyBundle, verifyBundleFile } from "./bundle";
import type { MigrationStagingStorage } from "./staging";
import { issueUploadToken } from "./upload-token";
import { TRANSPORT_LIMITS, type UploadAuthorization } from "./types";

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,95}$/;
const SHA = /^[0-9a-f]{64}$/;

export class MigrationTransportService {
  constructor(
    private readonly client: PrismaClient,
    private readonly storage: MigrationStagingStorage,
    private readonly uploadSecret: Uint8Array,
    private readonly publicBaseUrl: string,
  ) {}

  async consumeRateLimit(principal: AuthenticatedMigrationPrincipal, byteLength: number, now = new Date()): Promise<void> {
    const windowStart = new Date(Math.floor(now.getTime() / 60_000) * 60_000);
    const bucket = await this.client.migrationRateLimitBucket.upsert({
      where: { credentialId_windowStart: { credentialId: principal.credential.id, windowStart } },
      create: { credentialId: principal.credential.id, windowStart, requestCount: 1, byteCount: BigInt(byteLength) },
      update: { requestCount: { increment: 1 }, byteCount: { increment: BigInt(byteLength) } },
    });
    if (bucket.requestCount > TRANSPORT_LIMITS.controlRequestsPerMinute || bucket.byteCount > BigInt(TRANSPORT_LIMITS.controlBytesPerMinute)) throw new MigrationServiceError("MIGRATION_RATE_LIMIT_EXCEEDED");
  }

  async authorizeUpload(principal: AuthenticatedMigrationPrincipal, sessionId: string, batchId: string, input: unknown, now = new Date()): Promise<UploadAuthorization> {
    requireScope(principal, "UPLOAD_AUTHORIZE");
    const value = parseUploadInput(input);
    const expiresAt = new Date(Math.min(now.getTime() + TRANSPORT_LIMITS.uploadTokenLifetimeMs, principal.credential.expiresAt.getTime()));
    const upload = await this.client.$transaction(async (tx) => {
      const batch = await tx.migrationBatch.findUnique({ where: { id: batchId }, include: { session: true } });
      if (!batch || batch.sessionId !== sessionId || batch.session.credentialId !== principal.credential.id) throw new MigrationServiceError("MIGRATION_CROSS_SESSION_ACCESS");
      if (batch.session.status !== "ACTIVE" || batch.session.expiresAt <= now) throw new MigrationServiceError("MIGRATION_SESSION_NOT_ACTIVE");
      if (!['REGISTERED', 'UPLOADING'].includes(batch.state)) throw new MigrationServiceError("MIGRATION_BATCH_STATE_INVALID");
      const existing = await tx.migrationUpload.findUnique({ where: { batchId_clientUploadId: { batchId, clientUploadId: value.clientUploadId } } });
      if (existing) {
        if (existing.declaredSha256 !== value.sha256 || existing.declaredByteLength !== BigInt(value.byteLength) || existing.kind !== "BUNDLE") throw new MigrationServiceError("MIGRATION_UPLOAD_CONFLICT");
        await tx.migrationUpload.update({ where: { id: existing.id }, data: { authorizationExpiresAt: expiresAt } });
        return existing;
      }
      const activeUploads = await tx.migrationUpload.count({ where: { batch: { sessionId }, state: { in: ["REGISTERED", "UPLOADING"] } } });
      if (activeUploads >= TRANSPORT_LIMITS.concurrentUploadsPerSession) throw new MigrationServiceError("MIGRATION_UPLOAD_BACKPRESSURE");
      const stagingKey = this.storage.key(sessionId, batchId);
      const created = await tx.migrationUpload.create({ data: { batchId, clientUploadId: value.clientUploadId, kind: "BUNDLE", stagingKey, declaredSha256: value.sha256, declaredByteLength: BigInt(value.byteLength), authorizationExpiresAt: expiresAt } });
      if (batch.state === "REGISTERED") await tx.migrationBatch.update({ where: { id: batchId }, data: { state: "UPLOADING" } });
      await tx.migrationAuditEvent.create({ data: audit(principal, "UPLOAD_AUTHORIZE", now, sessionId, batchId, { byteLength: value.byteLength }) });
      return created;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    const direct = await this.storage.authorizeUpload({ key: upload.stagingKey, sessionId, batchId, sha256: upload.declaredSha256, byteLength: Number(upload.declaredByteLength), expiresAt, providerUploadId: upload.providerUploadId });
    if (upload.uploadMode && upload.uploadMode !== direct.mode) throw new MigrationServiceError("MIGRATION_UPLOAD_MODE_CONFLICT");
    if (direct.mode === "DIRECT_MULTIPART" && upload.providerUploadId && upload.providerUploadId !== direct.providerUploadId) throw new MigrationServiceError("MIGRATION_UPLOAD_PROVIDER_CONFLICT");
    await this.client.migrationUpload.update({ where: { id: upload.id }, data: { uploadMode: direct.mode, providerUploadId: direct.mode === "DIRECT_MULTIPART" ? direct.providerUploadId : null } });
    const status = await this.storage.status(upload.stagingKey, direct.mode === "DIRECT_MULTIPART" ? direct.providerUploadId : null);
    const token = issueUploadToken({ version: 1, uploadId: upload.id, sessionId, batchId, stagingKey: upload.stagingKey, sha256: upload.declaredSha256, byteLength: Number(upload.declaredByteLength), expiresAt: expiresAt.getTime() }, this.uploadSecret);
    const uploadUrl = `${this.publicBaseUrl}/migration/v1/uploads/${upload.id}`;
    return { uploadId: upload.id, uploadUrl, completeUrl: direct.mode === "DIRECT_MULTIPART" ? `${uploadUrl}/complete` : undefined, token, expiresAt: expiresAt.toISOString(), offset: status.byteLength, byteLength: Number(upload.declaredByteLength), ...direct };
  }

  async assertActiveUpload(uploadId: string, sessionId: string, batchId: string, now = new Date()): Promise<{ stagingKey: string; declaredByteLength: number; declaredSha256: string; providerUploadId: string | null; uploadMode: string | null }> {
    const upload = await this.client.migrationUpload.findUnique({ where: { id: uploadId }, include: { batch: { include: { session: true } } } });
    if (!upload || upload.batchId !== batchId || upload.batch.sessionId !== sessionId || upload.batch.session.status !== "ACTIVE" || upload.state === "CANCELLED" || !upload.authorizationExpiresAt || upload.authorizationExpiresAt <= now) throw new MigrationServiceError("MIGRATION_UPLOAD_NOT_ACTIVE");
    const credential = await this.client.migrationCredential.findUnique({ where: { id: upload.batch.session.credentialId }, select: { revokedAt: true, notBefore: true, expiresAt: true } });
    if (!credential || credential.revokedAt || credential.notBefore > now || credential.expiresAt <= now) throw new MigrationServiceError("MIGRATION_CREDENTIAL_INACTIVE");
    return { stagingKey: upload.stagingKey, declaredByteLength: Number(upload.declaredByteLength), declaredSha256: upload.declaredSha256, providerUploadId: upload.providerUploadId, uploadMode: upload.uploadMode };
  }

  async recordUploadProgress(uploadId: string, offset: number, complete: boolean, now = new Date()): Promise<void> {
    await this.client.migrationUpload.update({ where: { id: uploadId }, data: { receivedBytes: BigInt(offset), state: complete ? "SEALED" : "UPLOADING", sealedAt: complete ? now : undefined, completedAt: complete ? now : undefined } });
  }

  async sealAndVerify(principal: AuthenticatedMigrationPrincipal, sessionId: string, batchId: string, now = new Date()): Promise<{ state: "PERSISTING"; verification: ReturnType<typeof verifyBundle> }> {
    requireScope(principal, "BATCH_SEAL");
    const batch = await this.client.migrationBatch.findUnique({ where: { id: batchId }, include: { session: true, uploads: true } });
    if (!batch || batch.sessionId !== sessionId || batch.session.credentialId !== principal.credential.id) throw new MigrationServiceError("MIGRATION_CROSS_SESSION_ACCESS");
    if (batch.state === "PERSISTING" && batch.verificationSummary) return { state: "PERSISTING", verification: batch.verificationSummary as unknown as ReturnType<typeof verifyBundle> };
    if (batch.state !== "UPLOADING") throw new MigrationServiceError("MIGRATION_BATCH_STATE_INVALID");
    const upload = batch.uploads.find((item) => item.kind === "BUNDLE" && item.state === "SEALED");
    if (!upload) throw new MigrationServiceError("MIGRATION_BUNDLE_NOT_COMPLETE");
    await this.client.migrationBatch.update({ where: { id: batchId }, data: { state: "SEALED", sealedAt: now } });
    let temporary: string | null = null;
    try {
      await this.client.migrationBatch.update({ where: { id: batchId }, data: { state: "VERIFYING" } });
      temporary = await mkdtemp(path.join(os.tmpdir(), "migration-seal-"));
      const bundlePath = path.join(temporary, "bundle");
      await this.storage.materialize(upload.stagingKey, bundlePath);
      const verification = await verifyBundleFile(bundlePath);
      const manifest = batch.manifest as unknown as BatchManifestV1;
      if (verification.normalizedRecords !== manifest.records.total || verification.artworkObjects !== manifest.artwork.objectCount || verification.artworkBytes !== manifest.artwork.byteLength || verification.artworkManifestSha256 !== manifest.artwork.manifestSha256 || verification.payloadSha256 !== manifest.payload.sha256) throw new MigrationServiceError("MIGRATION_BUNDLE_MANIFEST_MISMATCH");
      await this.client.$transaction([
        this.client.migrationUpload.update({ where: { id: upload.id }, data: { state: "VERIFIED", verifiedSha256: upload.declaredSha256, verifiedByteLength: upload.declaredByteLength, verifiedAt: now } }),
        this.client.migrationBatch.update({ where: { id: batchId }, data: { state: "PERSISTING", verifiedAt: now, verificationSummary: verification as unknown as Prisma.InputJsonValue } }),
        this.client.migrationAuditEvent.create({ data: audit(principal, "BATCH_SEAL", now, sessionId, batchId, { stateTo: "PERSISTING", byteLength: Number(upload.declaredByteLength), recordCount: verification.normalizedRecords }) }),
      ]);
      return { state: "PERSISTING", verification };
    } catch (error) {
      await this.client.migrationBatch.update({ where: { id: batchId }, data: { state: "RETRYABLE", resumeState: "VERIFYING", failureCode: errorCode(error) } });
      throw error;
    } finally {
      if (temporary) await rm(temporary, { recursive: true, force: true });
    }
  }

  async cancelSession(principal: AuthenticatedMigrationPrincipal, sessionId: string, now = new Date()): Promise<void> {
    requireScope(principal, "SESSION_CANCEL");
    const session = await this.client.remoteMigrationSession.findUnique({ where: { id: sessionId } });
    if (!session || session.credentialId !== principal.credential.id) throw new MigrationServiceError("MIGRATION_CROSS_SESSION_ACCESS");
    await this.client.$transaction([
      this.client.remoteMigrationSession.update({ where: { id: sessionId }, data: { status: "CANCELLED", lastActivityAt: now } }),
      this.client.migrationBatch.updateMany({ where: { sessionId, state: { notIn: ["COMMITTED", "CANCELLED"] } }, data: { state: "CANCELLED" } }),
      this.client.migrationUpload.updateMany({ where: { batch: { sessionId }, state: { notIn: ["VERIFIED", "CANCELLED"] } }, data: { state: "CANCELLED" } }),
      this.client.migrationAuditEvent.create({ data: audit(principal, "SESSION_CANCEL", now, sessionId) }),
    ]);
  }

  async finalizeSession(principal: AuthenticatedMigrationPrincipal, sessionId: string, now = new Date()): Promise<{ status: "SEALED"; batchCount: number }> {
    requireScope(principal, "SESSION_FINALIZE");
    const session = await this.client.remoteMigrationSession.findUnique({ where: { id: sessionId }, include: { batches: { orderBy: { sequence: "asc" }, select: { state: true, sequence: true } } } });
    if (!session || session.credentialId !== principal.credential.id) throw new MigrationServiceError("MIGRATION_CROSS_SESSION_ACCESS");
    if (session.status !== "ACTIVE" || session.expiresAt <= now) throw new MigrationServiceError("MIGRATION_SESSION_NOT_ACTIVE");
    if (session.batches.length < 1 || session.batches.some((batch, index) => batch.sequence !== index || batch.state !== "PERSISTING")) throw new MigrationServiceError("MIGRATION_SESSION_NOT_READY");
    if (!session.sealedAt) await this.client.$transaction([
      this.client.remoteMigrationSession.update({ where: { id: sessionId }, data: { sealedAt: now, lastActivityAt: now } }),
      this.client.migrationAuditEvent.create({ data: audit(principal, "SESSION_FINALIZE", now, sessionId, undefined, { recordCount: Number(session.recordsReserved), byteLength: Number(session.bytesReserved) }) }),
    ]);
    return { status: "SEALED", batchCount: session.batches.length };
  }

  async cleanupExpiredUploads(now = new Date()): Promise<number> {
    const expired = await this.client.migrationUpload.findMany({ where: { authorizationExpiresAt: { lt: now }, state: { in: ["REGISTERED", "UPLOADING"] } }, select: { id: true, stagingKey: true, providerUploadId: true } });
    for (const upload of expired) {
      await this.storage.cleanupUncommitted(upload.stagingKey, upload.providerUploadId);
      await this.client.migrationUpload.updateMany({ where: { id: upload.id, state: { in: ["REGISTERED", "UPLOADING"] } }, data: { state: "FAILED", failureCode: "MIGRATION_UPLOAD_AUTHORIZATION_EXPIRED" } });
    }
    return expired.length;
  }
}

function parseUploadInput(input: unknown): { clientUploadId: string; byteLength: number; sha256: string } {
  const value = input as Record<string, unknown>;
  if (!value || !ID.test(String(value.clientUploadId ?? "")) || !SHA.test(String(value.sha256 ?? "")) || !Number.isSafeInteger(value.byteLength) || Number(value.byteLength) < 1 || Number(value.byteLength) > TRANSPORT_LIMITS.bundleBytes) throw new MigrationServiceError("MIGRATION_UPLOAD_INPUT_INVALID");
  return { clientUploadId: String(value.clientUploadId), sha256: String(value.sha256), byteLength: Number(value.byteLength) };
}

function requireScope(principal: AuthenticatedMigrationPrincipal, scope: AuthenticatedMigrationPrincipal["scope"]): void { if (principal.scope !== scope || !principal.credential.scopes.includes(scope)) throw new MigrationServiceError("MIGRATION_SCOPE_FORBIDDEN"); }
function audit(principal: AuthenticatedMigrationPrincipal, action: string, occurredAt: Date, sessionId?: string, batchId?: string, metadata: Record<string, string | number> = {}): Prisma.MigrationAuditEventUncheckedCreateInput { return { credentialId: principal.credential.id, credentialKeyHash: principal.credential.keyFingerprint, sessionId, batchId, action, outcome: "ALLOWED", requestIdHash: principal.requestIdHash, metadata: safeMigrationAuditMetadata({ ...metadata, protocolVersion: 1, sessionId, batchId, scope: principal.scope }) as Prisma.InputJsonValue, occurredAt }; }
function errorCode(error: unknown): string { return error instanceof MigrationServiceError ? error.code : error instanceof Error && /^MIGRATION_[A-Z_]+$/u.test(error.message) ? error.message : "MIGRATION_VERIFICATION_FAILED"; }
