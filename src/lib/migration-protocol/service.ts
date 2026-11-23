import { Prisma, type PrismaClient } from "../../../generated/prisma/client";
import { safeMigrationAuditMetadata } from "./audit";
import { canonicalJson, sha256Hex } from "./canonical";
import { assertMigrationBatchTransition, nextResumeState } from "./state-machine";
import {
  MIGRATION_PROTOCOL_VERSION,
  MIGRATION_LIMITS,
  type AuthenticatedMigrationPrincipal,
  type BatchManifestV1,
  type MigrationBatchState,
  type MigrationScope,
} from "./types";
import { validateBatchManifest } from "./validation";

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,95}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

export class MigrationServiceError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "MigrationServiceError";
  }
}
export interface CreateRemoteMigrationSessionInput {
  clientSessionId: string;
  sourceFingerprint: string;
  sourceContract: "JANITOR_AI_SQLITE_CONTRACT";
  sourceContractVersion: 1;
  recordQuota: bigint;
  byteQuota: bigint;
  batchQuota?: number;
  expiresAt: Date;
}
export async function createRemoteMigrationSession(
  client: PrismaClient,
  principal: AuthenticatedMigrationPrincipal,
  input: CreateRemoteMigrationSessionInput,
  now = new Date(),
): Promise<{ id: string; duplicate: boolean }> {
  requireScope(principal, "SESSION_CREATE");
  if (!ID_PATTERN.test(input.clientSessionId) || !SHA256_PATTERN.test(input.sourceFingerprint)) throw new MigrationServiceError("MIGRATION_SESSION_INPUT_INVALID");
  if (input.sourceContract !== "JANITOR_AI_SQLITE_CONTRACT" || input.sourceContractVersion !== 1) throw new MigrationServiceError("MIGRATION_SOURCE_CONTRACT_UNSUPPORTED");
  if (input.recordQuota < BigInt(1) || input.recordQuota > principal.credential.maxSessionRecords) throw new MigrationServiceError("MIGRATION_RECORD_QUOTA_INVALID");
  if (input.byteQuota < BigInt(1) || input.byteQuota > principal.credential.maxSessionBytes) throw new MigrationServiceError("MIGRATION_BYTE_QUOTA_INVALID");
  const batchQuota = input.batchQuota ?? MIGRATION_LIMITS.sessionBatches;
  if (!Number.isSafeInteger(batchQuota) || batchQuota < 1 || batchQuota > MIGRATION_LIMITS.maximumSessionBatches) throw new MigrationServiceError("MIGRATION_BATCH_QUOTA_INVALID");
  if (input.expiresAt.getTime() <= now.getTime() || input.expiresAt.getTime() > principal.credential.expiresAt.getTime()) throw new MigrationServiceError("MIGRATION_SESSION_EXPIRY_INVALID");

  const existing = await client.remoteMigrationSession.findUnique({
    where: { credentialId_clientSessionId: { credentialId: principal.credential.id, clientSessionId: input.clientSessionId } },
  });
  if (existing) {
    if (!matchesSession(existing, input)) {
      throw new MigrationServiceError("MIGRATION_SESSION_CONFLICT");
    }
    return { id: existing.id, duplicate: true };
  }

  try {
    const session = await client.$transaction(async (tx) => {
      const created = await tx.remoteMigrationSession.create({
        data: {
          credentialId: principal.credential.id,
          clientSessionId: input.clientSessionId,
          protocolVersion: MIGRATION_PROTOCOL_VERSION,
          sourcePlatform: "JANITOR_AI",
          sourceContract: input.sourceContract,
          sourceContractVersion: input.sourceContractVersion,
          sourceFingerprint: input.sourceFingerprint,
          recordQuota: input.recordQuota,
          byteQuota: input.byteQuota,
          batchQuota,
          expiresAt: input.expiresAt,
          lastActivityAt: now,
        },
      });
      await tx.migrationAuditEvent.create({ data: auditData(principal, "SESSION_CREATE", "ALLOWED", now, { sessionId: created.id }) });
      return created;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    return { id: session.id, duplicate: false };
  } catch (error) {
    if (!hasPrismaCode(error, "P2002")) throw error;
    const raced = await client.remoteMigrationSession.findUnique({ where: { credentialId_clientSessionId: { credentialId: principal.credential.id, clientSessionId: input.clientSessionId } } });
    if (raced && matchesSession(raced, input)) return { id: raced.id, duplicate: true };
    throw new MigrationServiceError("MIGRATION_SESSION_CONFLICT");
  }
}
export async function registerMigrationBatch(
  client: PrismaClient,
  principal: AuthenticatedMigrationPrincipal,
  sessionId: string,
  input: unknown,
  now = new Date(),
): Promise<{ batchId: string; state: MigrationBatchState; duplicate: boolean }> {
  requireScope(principal, "BATCH_REGISTER");
  const manifest = validateBatchManifest(input);
  if (manifest.sessionId !== sessionId) throw new MigrationServiceError("MIGRATION_CROSS_SESSION_ACCESS");
  const manifestSha256 = sha256Hex(canonicalJson(manifest));
  const declaredBytes = BigInt(manifest.payload.byteLength + manifest.artwork.byteLength);
  if (manifest.records.total > principal.credential.maxBatchRecords || declaredBytes > principal.credential.maxBatchBytes) {
    throw new MigrationServiceError("MIGRATION_BATCH_LIMIT_EXCEEDED");
  }

  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const created = await client.$transaction(async (tx) => {
        const session = await tx.remoteMigrationSession.findUnique({ where: { id: sessionId } });
        if (!session || session.credentialId !== principal.credential.id) throw new MigrationServiceError("MIGRATION_CROSS_SESSION_ACCESS");
        if (session.status !== "ACTIVE" || session.expiresAt.getTime() <= now.getTime()) throw new MigrationServiceError("MIGRATION_SESSION_NOT_ACTIVE");

        const recordAllowance = session.recordQuota - BigInt(manifest.records.total);
        const byteAllowance = session.byteQuota - declaredBytes;
        const batchAllowance = session.batchQuota - 1;
        if (recordAllowance < BigInt(0) || byteAllowance < BigInt(0) || batchAllowance < 0) throw new MigrationServiceError("MIGRATION_SESSION_QUOTA_EXHAUSTED");
        const reserved = await tx.remoteMigrationSession.updateMany({
          where: {
            id: sessionId,
            credentialId: principal.credential.id,
            status: "ACTIVE",
            recordsReserved: { lte: recordAllowance },
            bytesReserved: { lte: byteAllowance },
            batchesReserved: { lte: batchAllowance },
          },
          data: {
            recordsReserved: { increment: BigInt(manifest.records.total) },
            bytesReserved: { increment: declaredBytes },
            batchesReserved: { increment: 1 },
            lastActivityAt: now,
          },
        });
        if (reserved.count !== 1) throw new MigrationServiceError("MIGRATION_SESSION_QUOTA_EXHAUSTED");

        const batch = await tx.migrationBatch.create({
          data: {
            sessionId,
            clientBatchId: manifest.clientBatchId,
            sequence: manifest.sequence,
            manifestSha256,
            payloadSha256: manifest.payload.sha256,
            recordCount: manifest.records.total,
            declaredBytes,
            manifest: manifest as unknown as Prisma.InputJsonValue,
          },
        });
        await tx.migrationAuditEvent.create({ data: auditData(principal, "BATCH_REGISTER", "ALLOWED", now, { sessionId, batchId: batch.id, clientBatchId: manifest.clientBatchId, sequence: manifest.sequence, recordCount: manifest.records.total, byteLength: Number(declaredBytes) }) });
        return batch;
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
      return { batchId: created.id, state: created.state as MigrationBatchState, duplicate: false };
    } catch (error) {
      if (hasPrismaCode(error, "P2034") && attempt < 2) continue;
      if (!hasPrismaCode(error, "P2002")) throw error;
      const existing = await client.migrationBatch.findUnique({ where: { sessionId_clientBatchId: { sessionId, clientBatchId: manifest.clientBatchId } } });
      if (existing && matchesManifest(existing, manifest, manifestSha256, declaredBytes)) {
        await client.migrationAuditEvent.create({ data: auditData(principal, "BATCH_REGISTER", "ALLOWED", now, { sessionId, batchId: existing.id, clientBatchId: manifest.clientBatchId, sequence: manifest.sequence, recordCount: manifest.records.total, byteLength: Number(declaredBytes) }) });
        return { batchId: existing.id, state: existing.state as MigrationBatchState, duplicate: true };
      }
      await client.migrationAuditEvent.create({ data: auditData(principal, "BATCH_REGISTER", "CONFLICT", now, { sessionId, clientBatchId: manifest.clientBatchId, sequence: manifest.sequence }) });
      throw new MigrationServiceError("MIGRATION_BATCH_CONFLICT");
    }
  }
  throw new MigrationServiceError("MIGRATION_BATCH_REGISTRATION_RETRY_EXHAUSTED");
}
export async function transitionMigrationBatch(
  client: PrismaClient,
  principal: AuthenticatedMigrationPrincipal,
  sessionId: string,
  batchId: string,
  to: MigrationBatchState,
  now = new Date(),
): Promise<MigrationBatchState> {
  const batch = await client.migrationBatch.findUnique({ where: { id: batchId }, include: { session: { select: { credentialId: true } } } });
  if (!batch || batch.sessionId !== sessionId || batch.session.credentialId !== principal.credential.id) throw new MigrationServiceError("MIGRATION_CROSS_SESSION_ACCESS");
  const from = batch.state as MigrationBatchState;
  const resumeState = batch.resumeState as MigrationBatchState | null;
  const requiredScope = remoteTransitionScope(from, to);
  requireScope(principal, requiredScope);
  assertMigrationBatchTransition(from, to, resumeState);
  await client.$transaction(async (tx) => {
    const updated = await tx.migrationBatch.updateMany({
      where: { id: batchId, sessionId, state: batch.state, resumeState: batch.resumeState },
      data: {
        state: to,
        resumeState: nextResumeState(from, to, resumeState),
        sealedAt: to === "SEALED" ? now : undefined,
        committedAt: to === "COMMITTED" ? now : undefined,
      },
    });
    if (updated.count !== 1) throw new MigrationServiceError("MIGRATION_BATCH_STATE_CONFLICT");
    await tx.migrationAuditEvent.create({ data: auditData(principal, requiredScope, "ALLOWED", now, { sessionId, batchId, stateFrom: from, stateTo: to }) });
  });
  return to;
}
function requireScope(principal: AuthenticatedMigrationPrincipal, scope: MigrationScope): void {
  if (principal.scope !== scope || !principal.credential.scopes.includes(scope)) throw new MigrationServiceError("MIGRATION_SCOPE_FORBIDDEN");
}
function matchesManifest(
  existing: { manifestSha256: string; payloadSha256: string; sequence: number; recordCount: number; declaredBytes: bigint },
  manifest: BatchManifestV1,
  manifestSha256: string,
  declaredBytes: bigint,
): boolean {
  return existing.manifestSha256 === manifestSha256
    && existing.payloadSha256 === manifest.payload.sha256
    && existing.sequence === manifest.sequence
    && existing.recordCount === manifest.records.total
    && existing.declaredBytes === declaredBytes;
}
function matchesSession(
  existing: {
    protocolVersion: number;
    sourcePlatform: string;
    sourceContract: string;
    sourceContractVersion: number;
    sourceFingerprint: string;
    recordQuota: bigint;
    byteQuota: bigint;
    batchQuota: number;
    expiresAt: Date;
  },
  input: CreateRemoteMigrationSessionInput,
): boolean {
  return existing.protocolVersion === MIGRATION_PROTOCOL_VERSION
    && existing.sourcePlatform === "JANITOR_AI"
    && existing.sourceContract === input.sourceContract
    && existing.sourceContractVersion === input.sourceContractVersion
    && existing.sourceFingerprint === input.sourceFingerprint
    && existing.recordQuota === input.recordQuota
    && existing.byteQuota === input.byteQuota
    && existing.batchQuota === (input.batchQuota ?? MIGRATION_LIMITS.sessionBatches)
    && existing.expiresAt.getTime() === input.expiresAt.getTime();
}

function remoteTransitionScope(from: MigrationBatchState, to: MigrationBatchState): MigrationScope {
  if (from === "REGISTERED" && to === "UPLOADING") return "UPLOAD_AUTHORIZE";
  if (from === "UPLOADING" && to === "SEALED") return "BATCH_SEAL";
  if (to === "CANCELLED") return "SESSION_CANCEL";
  throw new MigrationServiceError("MIGRATION_TRANSITION_INTERNAL_ONLY");
}

function auditData(
  principal: AuthenticatedMigrationPrincipal,
  action: MigrationScope,
  outcome: "ALLOWED" | "DENIED" | "CONFLICT",
  occurredAt: Date,
  metadata: Omit<Parameters<typeof safeMigrationAuditMetadata>[0], "protocolVersion" | "scope">,
): Prisma.MigrationAuditEventUncheckedCreateInput {
  return {
    credentialId: principal.credential.id,
    credentialKeyHash: principal.credential.keyFingerprint,
    sessionId: metadata.sessionId,
    batchId: metadata.batchId,
    action,
    outcome,
    requestIdHash: principal.requestIdHash,
    metadata: safeMigrationAuditMetadata({ ...metadata, protocolVersion: MIGRATION_PROTOCOL_VERSION, scope: action }) as Prisma.InputJsonValue,
    occurredAt,
  };
}

function hasPrismaCode(error: unknown, code: string): boolean {
  return !!error && typeof error === "object" && "code" in error && (error as { code?: unknown }).code === code;
}
