import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { MigrationTransportClient } from "./client";
import { S3MultipartStagingStorage } from "./s3-staging";
import type { UploadAuthorization } from "./types";

describe("S3 multipart migration staging", () => {
  let server: Server | undefined; let root: string | undefined;
  afterEach(async () => { if (server) await new Promise<void>((resolve) => server!.close(() => resolve())); if (root) await rm(root, { recursive: true, force: true }); server = undefined; root = undefined; });

  it("authorizes an exact key, resumes uploaded parts, and independently verifies completion", async () => {
    const fake = new FakeS3();
    server = createServer(async (request, response) => {
      const url = new URL(request.url ?? "/", "http://local");
      if (request.method === "PUT") { const partNumber = Number(url.pathname.split("/").at(-1)); const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk)); const bytes = Buffer.concat(chunks); const etag = `etag-${partNumber}-${bytes.length}`; fake.parts.set(partNumber, { bytes, etag }); response.setHeader("etag", etag); response.statusCode = 200; response.end(); return; }
      if (request.method === "POST" && url.pathname === "/complete") { const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk)); const value = JSON.parse(Buffer.concat(chunks).toString()) as { parts: Array<{ partNumber: number; etag: string }> }; const result = await storage.completeMultipart!({ key, providerUploadId: "provider-upload-1", parts: value.parts, byteLength: source.length, sha256 }); response.setHeader("content-type", "application/json"); response.end(JSON.stringify(result)); return; }
      response.statusCode = 404; response.end();
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve)); const address = server.address(); if (!address || typeof address === "string") throw new Error("test server unavailable");
    const base = `http://127.0.0.1:${address.port}`;
    const storage = new S3MultipartStagingStorage({ client: fake as never, bucket: "test-bucket", presign: async (_client, command) => `${base}/part/${command.input.PartNumber}` });
    const key = storage.key("session0001", "batch0000001", "upload000001"); const source = Buffer.alloc(10 * 1024 * 1024 + 123, 0x5a); const sha256 = createHash("sha256").update(source).digest("hex");
    const first = await storage.authorizeUpload({ key, sessionId: "session0001", batchId: "batch0000001", sha256, byteLength: source.length, expiresAt: new Date(Date.now() + 60_000) });
    const firstBytes = source.subarray(0, first.partSize); const firstResponse = await fetch(first.parts[0].uploadUrl, { method: "PUT", body: firstBytes }); expect(firstResponse.ok).toBe(true);
    const resumed = await storage.authorizeUpload({ key, sessionId: "session0001", batchId: "batch0000001", sha256, byteLength: source.length, expiresAt: new Date(Date.now() + 60_000), providerUploadId: first.providerUploadId });
    expect(resumed.uploadedParts.map((part) => part.partNumber)).toEqual([1]); expect(resumed.parts.map((part) => part.partNumber)).toEqual([2]);
    root = await mkdtemp(path.join(os.tmpdir(), "migration-s3-test-")); const file = path.join(root, "bundle"); await writeFile(file, source);
    const authorization: UploadAuthorization = { uploadId: "upload000001", uploadUrl: `${base}/unused`, completeUrl: `${base}/complete`, token: "synthetic", expiresAt: new Date(Date.now() + 60_000).toISOString(), offset: firstBytes.length, byteLength: source.length, ...resumed };
    const client = new MigrationTransportClient(base, "credential", "unused"); expect(await client.uploadAuthorized(authorization, file)).toBe(source.length);
    await expect(storage.status(key, resumed.providerUploadId)).resolves.toEqual({ byteLength: source.length, complete: true, sha256 });
  });

  it("rejects cross-session keys and deletes a completed hash mismatch", async () => {
    const fake = new FakeS3(); const storage = new S3MultipartStagingStorage({ client: fake as never, bucket: "test-bucket", presign: async () => "http://127.0.0.1/unused" });
    const key = storage.key("session0001", "batch0000001", "upload000001");
    await expect(storage.authorizeUpload({ key, sessionId: "session0002", batchId: "batch0000001", sha256: "a".repeat(64), byteLength: 10, expiresAt: new Date(Date.now() + 60_000) })).rejects.toThrow("MIGRATION_CROSS_SESSION_ACCESS");
    fake.parts.set(1, { bytes: Buffer.from("wrong"), etag: "etag-1" });
    await expect(storage.completeMultipart!({ key, providerUploadId: "provider-upload-1", parts: [{ partNumber: 1, etag: "etag-1" }], byteLength: 5, sha256: "a".repeat(64) })).rejects.toThrow("MIGRATION_UPLOAD_DIGEST_MISMATCH");
    expect(fake.deleted).toBe(true);
  });
});

class FakeS3 {
  parts = new Map<number, { bytes: Buffer; etag: string }>(); completed: Buffer | null = null; deleted = false;
  async send(command: { constructor: { name: string }; input: Record<string, unknown> }): Promise<Record<string, unknown>> {
    switch (command.constructor.name) {
      case "CreateMultipartUploadCommand": return { UploadId: "provider-upload-1" };
      case "ListPartsCommand": return { Parts: [...this.parts].sort(([a], [b]) => a - b).map(([PartNumber, value]) => ({ PartNumber, ETag: value.etag, Size: value.bytes.length })), IsTruncated: false };
      case "CompleteMultipartUploadCommand": this.completed = Buffer.concat([...this.parts].sort(([a], [b]) => a - b).map(([, value]) => value.bytes)); return {};
      case "GetObjectCommand": if (!this.completed) throw notFound(); return { Body: Readable.from(this.completed) };
      case "HeadObjectCommand": if (!this.completed) throw notFound(); return { ContentLength: this.completed.length };
      case "DeleteObjectCommand": this.deleted = true; this.completed = null; return {};
      case "AbortMultipartUploadCommand": this.parts.clear(); return {};
      default: throw new Error(`Unexpected command ${command.constructor.name}`);
    }
  }
}
function notFound(): Error { const error = new Error("missing"); error.name = "NotFound"; return error; }
