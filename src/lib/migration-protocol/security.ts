import { timingSafeEqual } from "node:crypto";
import { safeMigrationAuditMetadata } from "./audit";
import { sha256Hex, verifyMigrationRequestSignature } from "./canonical";
import {
  MIGRATION_LIMITS,
  MIGRATION_PROTOCOL_VERSION,
  isMigrationScope,
  type AuthenticatedMigrationPrincipal,
  type MigrationCredentialRecord,
  type SignedMigrationRequest,
} from "./types";

const REPLAY_VALUE_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

export type MigrationAuditOutcome = "ALLOWED" | "DENIED" | "CONFLICT";

export interface MigrationAuditWrite {
  credentialId: string | null;
  credentialKeyHash: string;
  sessionId?: string;
  batchId?: string;
  action: string;
  outcome: MigrationAuditOutcome;
  reasonCode?: string;
  requestIdHash?: string;
  metadata: Record<string, string | number>;
  occurredAt: Date;
}
export interface ReplayMarkerWrite {
  credentialId: string;
  nonceHash: string;
  requestIdHash: string;
  signedAt: Date;
  seenAt: Date;
  expiresAt: Date;
}
export interface MigrationSecurityStore {
  findCredential(id: string): Promise<MigrationCredentialRecord | null>;
  consumeReplayMarkersAndAudit(
    marker: ReplayMarkerWrite,
    audit: MigrationAuditWrite,
  ): Promise<"CONSUMED" | "NONCE_REPLAY" | "REQUEST_REPLAY">;
  writeAudit(event: MigrationAuditWrite): Promise<void>;
}
export class MigrationAuthenticationError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "MigrationAuthenticationError";
  }
}
export async function authenticateMigrationRequest(
  request: SignedMigrationRequest,
  store: MigrationSecurityStore,
  options: { now?: Date; sessionId?: string; batchId?: string } = {},
): Promise<AuthenticatedMigrationPrincipal> {
  const now = options.now ?? new Date();
  const credentialKeyHash = sha256Hex(typeof request.credentialId === "string" ? request.credentialId : "invalid");
  const requestIdHash = typeof request.requestId === "string" ? sha256Hex(request.requestId) : undefined;
  const auditBase = {
    credentialKeyHash,
    sessionId: options.sessionId,
    batchId: options.batchId,
    action: typeof request.scope === "string" ? request.scope : "INVALID",
    requestIdHash,
    occurredAt: now,
    metadata: safeMigrationAuditMetadata({
      protocolVersion: MIGRATION_PROTOCOL_VERSION,
      scope: isMigrationScope(request.scope) ? request.scope : undefined,
      sessionId: options.sessionId,
      batchId: options.batchId,
    }),
  };

  if (request.body.byteLength > MIGRATION_LIMITS.requestBytes) {
    await deny(store, auditBase, null, "MIGRATION_REQUEST_TOO_LARGE");
  }
  if (!isMigrationScope(request.scope)) await deny(store, auditBase, null, "MIGRATION_SCOPE_INVALID");
  if (!REPLAY_VALUE_PATTERN.test(request.nonce) || !REPLAY_VALUE_PATTERN.test(request.requestId)) {
    await deny(store, auditBase, null, "MIGRATION_REPLAY_MARKER_INVALID");
  }
  if (!SHA256_PATTERN.test(request.bodySha256) || !digestEquals(request.bodySha256, sha256Hex(request.body))) {
    await deny(store, auditBase, null, "MIGRATION_BODY_DIGEST_MISMATCH");
  }
  const signedAt = parseTimestamp(request.timestamp);
  if (!signedAt || Math.abs(now.getTime() - signedAt.getTime()) > MIGRATION_LIMITS.timestampSkewMs) {
    await deny(store, auditBase, null, "MIGRATION_TIMESTAMP_INVALID");
  }

  const credential = await store.findCredential(request.credentialId);
  if (!credential) return await deny(store, auditBase, null, "MIGRATION_CREDENTIAL_INVALID");
  if (request.body.byteLength > Math.min(credential.maxRequestBytes, MIGRATION_LIMITS.requestBytes)) {
    await deny(store, auditBase, credential, "MIGRATION_REQUEST_TOO_LARGE");
  }
  if (credential.revokedAt) await deny(store, auditBase, credential, "MIGRATION_CREDENTIAL_REVOKED");
  if (credential.notBefore.getTime() > now.getTime() || credential.expiresAt.getTime() <= now.getTime()) {
    await deny(store, auditBase, credential, "MIGRATION_CREDENTIAL_EXPIRED");
  }
  if (credential.allowedPlatform !== "JANITOR_AI" || !credential.scopes.includes(request.scope)) {
    await deny(store, auditBase, credential, "MIGRATION_SCOPE_FORBIDDEN");
  }
  if (!digestEquals(credential.keyFingerprint, sha256Hex(credential.publicKeySpki))) {
    await deny(store, auditBase, credential, "MIGRATION_CREDENTIAL_KEY_INVALID");
  }
  if (!verifyMigrationRequestSignature(request, credential.publicKeySpki)) {
    await deny(store, auditBase, credential, "MIGRATION_SIGNATURE_INVALID");
  }

  const nonceHash = sha256Hex(request.nonce);
  const marker: ReplayMarkerWrite = {
    credentialId: credential.id,
    nonceHash,
    requestIdHash: requestIdHash!,
    signedAt: signedAt!,
    seenAt: now,
    expiresAt: new Date(now.getTime() + MIGRATION_LIMITS.replayRetentionMs),
  };
  const replayResult = await store.consumeReplayMarkersAndAudit(marker, {
    ...auditBase,
    credentialId: credential.id,
    outcome: "ALLOWED",
  });
  if (replayResult !== "CONSUMED") {
    const code = replayResult === "NONCE_REPLAY" ? "MIGRATION_NONCE_REPLAYED" : "MIGRATION_REQUEST_ID_REPLAYED";
    await store.writeAudit({ ...auditBase, credentialId: credential.id, outcome: "DENIED", reasonCode: code });
    throw new MigrationAuthenticationError(code);
  }

  return { credential, scope: request.scope, requestIdHash: requestIdHash!, nonceHash, signedAt: signedAt! };
}
async function deny(
  store: MigrationSecurityStore,
  auditBase: Omit<MigrationAuditWrite, "credentialId" | "outcome">,
  credential: MigrationCredentialRecord | null,
  code: string,
): Promise<never> {
  await store.writeAudit({ ...auditBase, credentialId: credential?.id ?? null, outcome: "DENIED", reasonCode: code });
  throw new MigrationAuthenticationError(code);
}
function parseTimestamp(value: string): Date | null {
  if (!/^\d{10}$/.test(value)) return null;
  const seconds = Number(value);
  if (!Number.isSafeInteger(seconds)) return null;
  const result = new Date(seconds * 1_000);
  return Number.isFinite(result.getTime()) ? result : null;
}
function digestEquals(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left, "hex");
  const rightBytes = Buffer.from(right, "hex");
  return leftBytes.byteLength === rightBytes.byteLength && timingSafeEqual(leftBytes, rightBytes);
}
