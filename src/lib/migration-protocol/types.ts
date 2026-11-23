export const MIGRATION_PROTOCOL_VERSION = 1 as const;
export const MIGRATION_SOURCE_CONTRACT = "JANITOR_AI_SQLITE_CONTRACT" as const;
export const MIGRATION_SOURCE_CONTRACT_VERSION = 1 as const;

export const MIGRATION_SCOPES = [
  "SESSION_CREATE",
  "BATCH_REGISTER",
  "UPLOAD_AUTHORIZE",
  "BATCH_SEAL",
  "STATUS_READ",
  "RECONCILIATION_READ",
  "SESSION_FINALIZE",
  "SESSION_CANCEL",
] as const;

export type MigrationScope = (typeof MIGRATION_SCOPES)[number];

export const MIGRATION_BATCH_STATES = [
  "REGISTERED",
  "UPLOADING",
  "SEALED",
  "VERIFYING",
  "PERSISTING",
  "COMMITTED",
  "PAUSED",
  "RETRYABLE",
  "FAILED",
  "CANCELLED",
] as const;

export type MigrationBatchState = (typeof MIGRATION_BATCH_STATES)[number];

export const MIGRATION_LIMITS = {
  requestBytes: 256 * 1024,
  manifestBytes: 128 * 1024,
  batchRecords: 2_000,
  batchBytes: 1024 * 1024 * 1024,
  timestampSkewMs: 5 * 60 * 1_000,
  replayRetentionMs: 15 * 60 * 1_000,
  sessionRecords: 10_000,
  sessionBytes: 2 * 1024 * 1024 * 1024,
  sessionBatches: 64,
  maximumSessionBatches: 256,
} as const;

export interface BatchManifestV1 {
  protocolVersion: typeof MIGRATION_PROTOCOL_VERSION;
  sourceContract: typeof MIGRATION_SOURCE_CONTRACT;
  sourceContractVersion: typeof MIGRATION_SOURCE_CONTRACT_VERSION;
  sessionId: string;
  clientBatchId: string;
  sequence: number;
  cursor: {
    startExclusive: string | null;
    endInclusive: string;
  };
  records: {
    characters: number;
    lorebooks: number;
    characterLorebookLinks: number;
    exportSkipped: number;
    total: number;
  };
  payload: {
    sha256: string;
    byteLength: number;
  };
  artwork: {
    objectCount: number;
    byteLength: number;
    manifestSha256: string;
  };
}
export interface SignedMigrationRequest {
  credentialId: string;
  scope: MigrationScope;
  timestamp: string;
  nonce: string;
  requestId: string;
  bodySha256: string;
  signature: string;
  method: string;
  target: string;
  body: Uint8Array;
}
export interface MigrationCredentialRecord {
  id: string;
  publicKeySpki: Uint8Array;
  keyFingerprint: string;
  scopes: readonly MigrationScope[];
  allowedPlatform: "JANITOR_AI";
  notBefore: Date;
  expiresAt: Date;
  revokedAt: Date | null;
  maxSessionRecords: bigint;
  maxSessionBytes: bigint;
  maxBatchRecords: number;
  maxBatchBytes: bigint;
  maxRequestBytes: number;
}
export interface AuthenticatedMigrationPrincipal {
  credential: MigrationCredentialRecord;
  scope: MigrationScope;
  requestIdHash: string;
  nonceHash: string;
  signedAt: Date;
}
export function isMigrationScope(value: unknown): value is MigrationScope {
  return typeof value === "string" && (MIGRATION_SCOPES as readonly string[]).includes(value);
}
