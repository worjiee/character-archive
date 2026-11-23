import { createHash, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { S3Client } from "@aws-sdk/client-s3";
import { afterEach, describe, expect, it } from "vitest";
import { S3MultipartStagingStorage } from "./s3-staging";

describe("S3-compatible multipart adapter against a local emulator", () => {
  let server: Server | undefined;
  afterEach(async () => { if (server) await new Promise<void>((resolve) => server!.close(() => resolve())); server = undefined; });

  it("creates, resumes, completes, verifies, cancels, and deletes exact-key uploads", async () => {
    const emulator = new DisposableS3Emulator(); server = emulator.server;
    await emulator.listen();
    const client = new S3Client({ endpoint: emulator.endpoint, region: "local-1", forcePathStyle: true, credentials: { accessKeyId: "local-access", secretAccessKey: "local-secret" } });
    const storage = new S3MultipartStagingStorage({ client, bucket: "migration-test", partBytes: 5 * 1024 * 1024 });
    const key = storage.key("session0001", "batch0000001", "upload000001");
    const bytes = Buffer.alloc(7 * 1024 * 1024 + 17, 0x6b); const sha256 = createHash("sha256").update(bytes).digest("hex");
    const first = await storage.authorizeUpload({ key, sessionId: "session0001", batchId: "batch0000001", sha256, byteLength: bytes.length, expiresAt: new Date(Date.now() + 60_000) });
    const firstPart = bytes.subarray(0, first.partSize); const uploaded = await fetch(first.parts[0].uploadUrl, { method: "PUT", body: firstPart }); expect(uploaded.ok).toBe(true);
    const resumed = await storage.authorizeUpload({ key, sessionId: "session0001", batchId: "batch0000001", sha256, byteLength: bytes.length, expiresAt: new Date(Date.now() + 60_000), providerUploadId: first.providerUploadId });
    expect(resumed.uploadedParts).toHaveLength(1); expect(resumed.parts).toHaveLength(1);
    const second = await fetch(resumed.parts[0].uploadUrl, { method: "PUT", body: bytes.subarray(first.partSize) }); expect(second.ok).toBe(true);
    const complete = await storage.completeMultipart!({ key, providerUploadId: first.providerUploadId, parts: [{ partNumber: 1, etag: uploaded.headers.get("etag")! }, { partNumber: 2, etag: second.headers.get("etag")! }], byteLength: bytes.length, sha256 });
    expect(complete).toEqual({ byteLength: bytes.length, complete: true, sha256 });
    await expect(storage.authorizeUpload({ key, sessionId: "session9999", batchId: "batch0000001", sha256, byteLength: bytes.length, expiresAt: new Date(Date.now() + 60_000) })).rejects.toThrow("MIGRATION_CROSS_SESSION_ACCESS");
    await storage.cleanupUncommitted(key); expect(emulator.objects.has("migration-test/" + key)).toBe(false);

    const cancelledKey = storage.key("session0001", "batch0000002", "upload000002");
    const cancelled = await storage.authorizeUpload({ key: cancelledKey, sessionId: "session0001", batchId: "batch0000002", sha256, byteLength: bytes.length, expiresAt: new Date(Date.now() + 60_000) });
    await storage.cleanupUncommitted(cancelledKey, cancelled.providerUploadId);
    expect(emulator.uploads.has(cancelled.providerUploadId)).toBe(false);
  });
});

class DisposableS3Emulator {
  readonly server = createServer((request, response) => void this.handle(request, response));
  readonly uploads = new Map<string, { bucketKey: string; metadata: Record<string, string>; parts: Map<number, { bytes: Buffer; etag: string }> }>();
  readonly objects = new Map<string, { bytes: Buffer; metadata: Record<string, string> }>();
  endpoint = "";
  async listen(): Promise<void> { await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve)); const address = this.server.address(); if (!address || typeof address === "string") throw new Error("emulator unavailable"); this.endpoint = `http://127.0.0.1:${address.port}`; }
  private async handle(request: import("node:http").IncomingMessage, response: import("node:http").ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", this.endpoint || "http://127.0.0.1"); const path = decodeURIComponent(url.pathname).split("/").filter(Boolean); const bucketKey = `${path.shift()}/${path.join("/")}`;
    const uploadId = url.searchParams.get("uploadId"); const partNumber = Number(url.searchParams.get("partNumber"));
    if (request.method === "POST" && url.searchParams.has("uploads")) { const id = randomUUID(); const metadata = Object.fromEntries(Object.entries(request.headers).filter(([key]) => key.startsWith("x-amz-meta-")).map(([key, value]) => [key.slice(11), String(value)])); this.uploads.set(id, { bucketKey, metadata, parts: new Map() }); return xml(response, 200, `<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`); }
    if (request.method === "PUT" && uploadId && Number.isSafeInteger(partNumber)) { const upload = this.uploads.get(uploadId); if (!upload || upload.bucketKey !== bucketKey) return xml(response, 404, "<Error><Code>NoSuchUpload</Code></Error>"); const bytes = await body(request); const etag = `&quot;${createHash("md5").update(bytes).digest("hex")}&quot;`; upload.parts.set(partNumber, { bytes, etag: etag.replaceAll("&quot;", '"') }); response.setHeader("etag", etag.replaceAll("&quot;", '"')); response.statusCode = 200; response.end(); return; }
    if (request.method === "GET" && uploadId) { const upload = this.uploads.get(uploadId); if (!upload || upload.bucketKey !== bucketKey) return xml(response, 404, "<Error><Code>NoSuchUpload</Code></Error>"); const parts = [...upload.parts].sort(([a], [b]) => a - b).map(([number, value]) => `<Part><PartNumber>${number}</PartNumber><ETag>${value.etag.replaceAll('"', "&quot;")}</ETag><Size>${value.bytes.length}</Size></Part>`).join(""); return xml(response, 200, `<ListPartsResult><IsTruncated>false</IsTruncated>${parts}</ListPartsResult>`); }
    if (request.method === "POST" && uploadId) { const upload = this.uploads.get(uploadId); if (!upload || upload.bucketKey !== bucketKey) return xml(response, 404, "<Error><Code>NoSuchUpload</Code></Error>"); const bytes = Buffer.concat([...upload.parts].sort(([a], [b]) => a - b).map(([, value]) => value.bytes)); this.objects.set(bucketKey, { bytes, metadata: upload.metadata }); this.uploads.delete(uploadId); return xml(response, 200, `<CompleteMultipartUploadResult><ETag>&quot;done&quot;</ETag></CompleteMultipartUploadResult>`); }
    if (request.method === "DELETE" && uploadId) { this.uploads.delete(uploadId); response.statusCode = 204; response.end(); return; }
    if (request.method === "DELETE") { this.objects.delete(bucketKey); response.statusCode = 204; response.end(); return; }
    const object = this.objects.get(bucketKey); if (!object) return xml(response, 404, "<Error><Code>NoSuchKey</Code></Error>");
    if (request.method === "HEAD") { response.setHeader("content-length", object.bytes.length); for (const [key, value] of Object.entries(object.metadata)) response.setHeader(`x-amz-meta-${key}`, value); response.statusCode = 200; response.end(); return; }
    if (request.method === "GET") { response.setHeader("content-length", object.bytes.length); response.statusCode = 200; response.end(object.bytes); return; }
    response.statusCode = 405; response.end();
  }
}
async function body(request: import("node:http").IncomingMessage): Promise<Buffer> { const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk)); return Buffer.concat(chunks); }
function xml(response: import("node:http").ServerResponse, status: number, value: string): void { response.statusCode = status; response.setHeader("content-type", "application/xml"); response.end(value); }
