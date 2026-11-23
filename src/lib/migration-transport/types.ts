export const TRANSPORT_LIMITS = {
  controlRequestsPerMinute: 120,
  controlBytesPerMinute: 32 * 1024 * 1024,
  uploadTokenLifetimeMs: 15 * 60 * 1_000,
  concurrentUploadsPerSession: 4,
  uploadChunkBytes: 8 * 1024 * 1024,
  bundleBytes: 256 * 1024 * 1024,
  bundleEntries: 10_000,
  entryHeaderBytes: 16 * 1024,
} as const;

export interface UploadAuthorization {
  uploadId: string;
  uploadUrl: string;
  token: string;
  expiresAt: string;
  offset: number;
  byteLength: number;
  mode: "PROXY_RESUMABLE" | "DIRECT_MULTIPART";
  providerUploadId?: string;
  partSize?: number;
  parts?: Array<{ partNumber: number; uploadUrl: string }>;
  uploadedParts?: Array<{ partNumber: number; etag: string; byteLength: number }>;
  completeUrl?: string;
}

export interface BundleEntryDeclaration {
  path: string;
  kind: "NORMALIZED" | "ARTWORK" | "REPORT";
  byteLength: number;
  sha256: string;
  recordCount: number;
}

export interface BundleIndexV1 {
  format: "CHARACTER_ARCHIVE_BUNDLE_V1";
  entries: BundleEntryDeclaration[];
}
