import type { Readable } from "node:stream";

export interface StagingObjectStatus {
  byteLength: number;
  complete: boolean;
  sha256?: string;
}

export interface DirectMultipartPart {
  partNumber: number;
  uploadUrl: string;
}

export interface DirectMultipartAuthorization {
  mode: "DIRECT_MULTIPART";
  providerUploadId: string;
  partSize: number;
  parts: DirectMultipartPart[];
  uploadedParts: Array<{ partNumber: number; etag: string; byteLength: number }>;
}

export interface ProxyUploadAuthorization {
  mode: "PROXY_RESUMABLE";
}

export type StagingUploadAuthorization = DirectMultipartAuthorization | ProxyUploadAuthorization;

export interface MigrationStagingStorage {
  readonly kind: "local" | "s3";
  key(sessionId: string, batchId: string, uploadId?: string): string;
  status(key: string, providerUploadId?: string | null): Promise<StagingObjectStatus>;
  authorizeUpload(input: {
    key: string;
    sessionId: string;
    batchId: string;
    sha256: string;
    byteLength: number;
    expiresAt: Date;
    providerUploadId?: string | null;
  }): Promise<StagingUploadAuthorization>;
  append?(key: string, expectedOffset: number, chunk: Uint8Array, declaredBytes: number): Promise<{ offset: number; complete: boolean }>;
  finalizeProxy?(key: string, declaredBytes: number, sha256: string): Promise<void>;
  completeMultipart?(input: {
    key: string;
    providerUploadId: string;
    parts: Array<{ partNumber: number; etag: string }>;
    byteLength: number;
    sha256: string;
  }): Promise<StagingObjectStatus>;
  openReadStream(key: string): Promise<Readable>;
  materialize(key: string, destination: string): Promise<void>;
  cleanupUncommitted(key: string, providerUploadId?: string | null): Promise<void>;
}

export function assertStagingKey(key: string): void {
  if (!/^migration-staging\/[A-Za-z0-9_-]{8,128}\/[A-Za-z0-9_-]{8,128}\/[A-Za-z0-9_-]{8,128}\.bundle$/u.test(key)) {
    throw new Error("MIGRATION_STAGING_KEY_INVALID");
  }
}
