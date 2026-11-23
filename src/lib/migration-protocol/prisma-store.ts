import { Prisma, type PrismaClient } from "../../../generated/prisma/client";
import type { MigrationScope } from "./types";
import type {
  MigrationAuditWrite,
  MigrationSecurityStore,
  ReplayMarkerWrite,
} from "./security";

export class PrismaMigrationSecurityStore implements MigrationSecurityStore {
  constructor(private readonly client: PrismaClient) {}

  async findCredential(id: string) {
    const value = await this.client.migrationCredential.findUnique({ where: { id } });
    if (!value) return null;
    return {
      id: value.id,
      publicKeySpki: value.publicKeySpki,
      keyFingerprint: value.keyFingerprint,
      scopes: value.scopes as MigrationScope[],
      allowedPlatform: value.allowedPlatform as "JANITOR_AI",
      notBefore: value.notBefore,
      expiresAt: value.expiresAt,
      revokedAt: value.revokedAt,
      maxSessionRecords: value.maxSessionRecords,
      maxSessionBytes: value.maxSessionBytes,
      maxBatchRecords: value.maxBatchRecords,
      maxBatchBytes: value.maxBatchBytes,
      maxRequestBytes: value.maxRequestBytes,
    };
  }

  async consumeReplayMarkersAndAudit(
    marker: ReplayMarkerWrite,
    audit: MigrationAuditWrite,
  ): Promise<"CONSUMED" | "NONCE_REPLAY" | "REQUEST_REPLAY"> {
    try {
      await this.client.$transaction(async (tx) => {
        await tx.migrationRequestNonce.create({ data: marker });
        await tx.migrationAuditEvent.create({ data: auditData(audit) });
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
      return "CONSUMED";
    } catch (error) {
      if (!hasPrismaCode(error, "P2002")) throw error;
      const [nonce, request] = await Promise.all([
        this.client.migrationRequestNonce.findUnique({
          where: { credentialId_nonceHash: { credentialId: marker.credentialId, nonceHash: marker.nonceHash } },
          select: { nonceHash: true },
        }),
        this.client.migrationRequestNonce.findUnique({
          where: { credentialId_requestIdHash: { credentialId: marker.credentialId, requestIdHash: marker.requestIdHash } },
          select: { requestIdHash: true },
        }),
      ]);
      return nonce ? "NONCE_REPLAY" : request ? "REQUEST_REPLAY" : "REQUEST_REPLAY";
    }
  }

  async writeAudit(event: MigrationAuditWrite): Promise<void> {
    await this.client.migrationAuditEvent.create({ data: auditData(event) });
  }
}
function auditData(event: MigrationAuditWrite): Prisma.MigrationAuditEventUncheckedCreateInput {
  return {
    credentialId: event.credentialId,
    credentialKeyHash: event.credentialKeyHash,
    // Request path identifiers are untrusted until the owning service verifies them.
    // Keep them in the redacted metadata, but never create foreign-key references here.
    sessionId: undefined,
    batchId: undefined,
    action: event.action,
    outcome: event.outcome,
    reasonCode: event.reasonCode,
    requestIdHash: event.requestIdHash,
    metadata: event.metadata as Prisma.InputJsonValue,
    occurredAt: event.occurredAt,
  };
}
function hasPrismaCode(error: unknown, code: string): boolean {
  return !!error && typeof error === "object" && "code" in error && (error as { code?: unknown }).code === code;
}
