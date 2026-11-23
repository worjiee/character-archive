import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListPartsCommand,
  UploadPartCommand,
  type S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { TRANSPORT_LIMITS } from "./types";
import { assertStagingKey, type DirectMultipartAuthorization, type MigrationStagingStorage, type StagingObjectStatus } from "./staging";

const MIN_PART_BYTES = 5 * 1024 * 1024;
const DEFAULT_PART_BYTES = 8 * 1024 * 1024;

type S3Sender = Pick<S3Client, "send">;
type Presigner = (client: S3Client, command: UploadPartCommand, options: { expiresIn: number }) => Promise<string>;

export interface S3MultipartStagingOptions {
  client: S3Sender;
  bucket: string;
  prefix?: string;
  partBytes?: number;
  presign?: Presigner;
  now?: () => Date;
}

export class S3MultipartStagingStorage implements MigrationStagingStorage {
  readonly kind = "s3" as const;
  private readonly prefix: string;
  private readonly partBytes: number;
  private readonly presign: Presigner;
  private readonly now: () => Date;

  constructor(private readonly options: S3MultipartStagingOptions) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{2,62}$/u.test(options.bucket)) throw new Error("MIGRATION_STAGING_BUCKET_INVALID");
    this.prefix = (options.prefix ?? "migration-staging").replace(/^\/+|\/+$/gu, "");
    if (this.prefix !== "migration-staging") throw new Error("MIGRATION_STAGING_PREFIX_INVALID");
    this.partBytes = options.partBytes ?? DEFAULT_PART_BYTES;
    if (!Number.isSafeInteger(this.partBytes) || this.partBytes < MIN_PART_BYTES || this.partBytes > TRANSPORT_LIMITS.uploadChunkBytes) throw new Error("MIGRATION_STAGING_PART_SIZE_INVALID");
    this.presign = options.presign ?? (getSignedUrl as Presigner);
    this.now = options.now ?? (() => new Date());
  }

  key(sessionId: string, batchId: string, uploadId = randomUUID().replaceAll("-", "")): string {
    for (const value of [sessionId, batchId, uploadId]) if (!/^[A-Za-z0-9_-]{8,128}$/u.test(value)) throw new Error("MIGRATION_STAGING_ID_INVALID");
    return `${this.prefix}/${sessionId}/${batchId}/${uploadId}.bundle`;
  }

  async status(key: string, providerUploadId?: string | null): Promise<StagingObjectStatus> {
    assertStagingKey(key);
    try {
      const head = await this.options.client.send(new HeadObjectCommand({ Bucket: this.options.bucket, Key: key }));
      const declaredLength = Number(head.ContentLength ?? 0); const stream = await this.openReadStream(key); const digest = createHash("sha256"); let byteLength = 0;
      for await (const chunk of stream) { const value = Buffer.from(chunk); byteLength += value.length; digest.update(value); }
      if (byteLength !== declaredLength) throw new Error("MIGRATION_STAGING_OBJECT_SIZE_CONFLICT");
      const sha256 = digest.digest("hex"); const metadataSha256 = metadataDigest(head.Metadata); if (metadataSha256 && metadataSha256 !== sha256) throw new Error("MIGRATION_STAGING_OBJECT_DIGEST_CONFLICT");
      return { byteLength, complete: true, sha256 };
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    if (!providerUploadId) return { byteLength: 0, complete: false };
    const parts = await this.listParts(key, providerUploadId);
    return { byteLength: parts.reduce((sum, part) => sum + part.byteLength, 0), complete: false };
  }

  async authorizeUpload(input: {
    key: string; sessionId: string; batchId: string; sha256: string; byteLength: number; expiresAt: Date; providerUploadId?: string | null;
  }): Promise<DirectMultipartAuthorization> {
    assertStagingKey(input.key);
    assertOwnedKey(input.key, input.sessionId, input.batchId);
    if (!/^[0-9a-f]{64}$/u.test(input.sha256) || !Number.isSafeInteger(input.byteLength) || input.byteLength < 1 || input.byteLength > TRANSPORT_LIMITS.bundleBytes) throw new Error("MIGRATION_UPLOAD_INPUT_INVALID");
    let providerUploadId = input.providerUploadId ?? undefined;
    if (!providerUploadId) {
      const created = await this.options.client.send(new CreateMultipartUploadCommand({
        Bucket: this.options.bucket,
        Key: input.key,
        ContentType: "application/vnd.character-archive.bundle",
        Metadata: { "migration-sha256": input.sha256, "migration-bytes": String(input.byteLength), "migration-session": input.sessionId, "migration-batch": input.batchId },
      }));
      providerUploadId = created.UploadId;
      if (!providerUploadId) throw new Error("MIGRATION_MULTIPART_CREATE_FAILED");
    }
    const uploadedParts = await this.listParts(input.key, providerUploadId);
    const uploaded = new Set(uploadedParts.map((part) => part.partNumber));
    const partCount = Math.ceil(input.byteLength / this.partBytes);
    const seconds = Math.max(1, Math.min(900, Math.floor((input.expiresAt.getTime() - this.now().getTime()) / 1000)));
    const parts: Array<{ partNumber: number; uploadUrl: string }> = [];
    for (let partNumber = 1; partNumber <= partCount; partNumber += 1) {
      if (uploaded.has(partNumber)) continue;
      const command = new UploadPartCommand({ Bucket: this.options.bucket, Key: input.key, UploadId: providerUploadId, PartNumber: partNumber });
      parts.push({ partNumber, uploadUrl: await this.presign(this.options.client as S3Client, command, { expiresIn: seconds }) });
    }
    return { mode: "DIRECT_MULTIPART", providerUploadId, partSize: this.partBytes, parts, uploadedParts };
  }

  async completeMultipart(input: { key: string; providerUploadId: string; parts: Array<{ partNumber: number; etag: string }>; byteLength: number; sha256: string }): Promise<StagingObjectStatus> {
    assertStagingKey(input.key);
    const authoritative = await this.listParts(input.key, input.providerUploadId);
    if (authoritative.length !== input.parts.length || authoritative.reduce((sum, part) => sum + part.byteLength, 0) !== input.byteLength) throw new Error("MIGRATION_UPLOAD_SIZE_MISMATCH");
    for (let index = 0; index < authoritative.length; index += 1) {
      const expected = authoritative[index]; const supplied = input.parts[index];
      if (supplied?.partNumber !== expected.partNumber || normalizeEtag(supplied.etag) !== normalizeEtag(expected.etag)) throw new Error("MIGRATION_MULTIPART_PART_CONFLICT");
    }
    await this.options.client.send(new CompleteMultipartUploadCommand({ Bucket: this.options.bucket, Key: input.key, UploadId: input.providerUploadId, MultipartUpload: { Parts: authoritative.map((part) => ({ PartNumber: part.partNumber, ETag: part.etag })) } }));
    try {
      const verified = await this.verifyCompleted(input.key, input.byteLength, input.sha256);
      return verified;
    } catch (error) {
      await this.options.client.send(new DeleteObjectCommand({ Bucket: this.options.bucket, Key: input.key })).catch(() => undefined);
      throw error;
    }
  }

  async openReadStream(key: string): Promise<Readable> {
    assertStagingKey(key);
    const result = await this.options.client.send(new GetObjectCommand({ Bucket: this.options.bucket, Key: key }));
    if (!(result.Body instanceof Readable)) throw new Error("MIGRATION_STAGING_STREAM_UNAVAILABLE");
    return result.Body;
  }

  async materialize(key: string, destination: string): Promise<void> {
    await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
    await pipeline(await this.openReadStream(key), createWriteStream(destination, { flags: "wx", mode: 0o600 }));
  }

  async cleanupUncommitted(key: string, providerUploadId?: string | null): Promise<void> {
    assertStagingKey(key);
    if (providerUploadId) await this.options.client.send(new AbortMultipartUploadCommand({ Bucket: this.options.bucket, Key: key, UploadId: providerUploadId })).catch((error) => { if (!isMissing(error)) throw error; });
    await this.options.client.send(new DeleteObjectCommand({ Bucket: this.options.bucket, Key: key }));
  }

  private async listParts(key: string, uploadId: string): Promise<Array<{ partNumber: number; etag: string; byteLength: number }>> {
    const result: Array<{ partNumber: number; etag: string; byteLength: number }> = [];
    let marker: string | undefined;
    do {
      const page = await this.options.client.send(new ListPartsCommand({ Bucket: this.options.bucket, Key: key, UploadId: uploadId, PartNumberMarker: marker }));
      for (const part of page.Parts ?? []) {
        if (!part.PartNumber || !part.ETag || part.Size === undefined) throw new Error("MIGRATION_MULTIPART_PART_INVALID");
        result.push({ partNumber: part.PartNumber, etag: part.ETag, byteLength: Number(part.Size) });
      }
      marker = page.IsTruncated ? page.NextPartNumberMarker : undefined;
    } while (marker);
    return result.sort((left, right) => left.partNumber - right.partNumber);
  }

  private async verifyCompleted(key: string, expectedBytes: number, expectedSha256: string): Promise<StagingObjectStatus> {
    const stream = await this.openReadStream(key); const digest = createHash("sha256"); let bytes = 0;
    for await (const chunk of stream) { const value = Buffer.from(chunk); bytes += value.length; if (bytes > expectedBytes) throw new Error("MIGRATION_UPLOAD_SIZE_MISMATCH"); digest.update(value); }
    if (bytes !== expectedBytes) throw new Error("MIGRATION_UPLOAD_SIZE_MISMATCH");
    const sha256 = digest.digest("hex"); if (sha256 !== expectedSha256) throw new Error("MIGRATION_UPLOAD_DIGEST_MISMATCH");
    return { byteLength: bytes, complete: true, sha256 };
  }
}

function assertOwnedKey(key: string, sessionId: string, batchId: string): void { if (!key.startsWith(`migration-staging/${sessionId}/${batchId}/`)) throw new Error("MIGRATION_CROSS_SESSION_ACCESS"); }
function normalizeEtag(value: string): string { return value.replace(/^"|"$/gu, ""); }
function metadataDigest(metadata: Record<string, string> | undefined): string | undefined { const value = metadata?.["migration-sha256"]; return value && /^[0-9a-f]{64}$/u.test(value) ? value : undefined; }
function isMissing(error: unknown): boolean { const value = error as { name?: string; $metadata?: { httpStatusCode?: number } }; return value?.name === "NotFound" || value?.name === "NoSuchKey" || value?.name === "NoSuchUpload" || value?.$metadata?.httpStatusCode === 404; }
