import { randomBytes, randomUUID } from "node:crypto";
import { open, stat } from "node:fs/promises";
import { sha256Hex, signMigrationRequest } from "../migration-protocol/canonical";
import type { MigrationScope } from "../migration-protocol/types";
import type { UploadAuthorization } from "./types";

export class MigrationTransportClient {
  constructor(private readonly baseUrl: string, private readonly credentialId: string, private readonly privateKeyPem: string) {
    if (!/^https?:\/\//u.test(baseUrl)) throw new Error("MIGRATION_SERVER_URL_INVALID");
  }

  async control<T>(method: string, target: string, scope: MigrationScope, value?: unknown): Promise<T> {
    const body = value === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(value));
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const timestamp = String(Math.floor(Date.now() / 1000));
      const nonce = randomBytes(18).toString("base64url");
      const requestId = randomUUID().replaceAll("-", "");
      const bodySha256 = sha256Hex(body);
      const signature = signMigrationRequest({ credentialId: this.credentialId, scope, timestamp, nonce, requestId, bodySha256, method, target, body }, this.privateKeyPem);
      try {
        const response = await fetch(new URL(target, this.baseUrl), { method, body: body.length ? body : undefined, headers: { "content-type": "application/json", "x-migration-credential": this.credentialId, "x-migration-scope": scope, "x-migration-timestamp": timestamp, "x-migration-nonce": nonce, "x-migration-request-id": requestId, "x-migration-body-sha256": bodySha256, "x-migration-signature": signature } });
        const result = await response.json() as T & { error?: string };
        if (!response.ok) { if (response.status >= 500 || response.status === 429) throw new RetryableError(result.error ?? `HTTP_${response.status}`); throw new Error(result.error ?? `HTTP_${response.status}`); }
        return result;
      } catch (error) {
        if (attempt === 3 || (!(error instanceof RetryableError) && !(error instanceof TypeError))) throw error;
        await new Promise((resolve) => setTimeout(resolve, 100 * (2 ** attempt)));
      }
    }
    throw new Error("MIGRATION_RETRY_EXHAUSTED");
  }

  async upload(url: string, token: string, filePath: string, checkpointOffset = 0, onProgress?: (offset: number) => Promise<void>): Promise<number> {
    const fileSize = (await stat(filePath)).size;
    const head = await fetch(url, { method: "HEAD", headers: { authorization: `MigrationUpload ${token}` } });
    if (!head.ok) throw new Error("MIGRATION_UPLOAD_STATUS_FAILED");
    let offset = Math.max(checkpointOffset, Number(head.headers.get("upload-offset") ?? 0));
    const handle = await open(filePath, "r");
    try { while (offset < fileSize) {
      const end = Math.min(offset + 8 * 1024 * 1024, fileSize);
      const chunk = Buffer.allocUnsafe(end - offset); await handle.read(chunk, 0, chunk.length, offset);
      let uploaded = false;
      for (let attempt = 0; attempt < 4 && !uploaded; attempt += 1) {
        try {
          const response = await fetch(url, { method: "PATCH", body: chunk, headers: { authorization: `MigrationUpload ${token}`, "upload-offset": String(offset), "content-type": "application/offset+octet-stream" } });
          if (!response.ok) { const detail = await response.json() as { error?: string }; if (response.status < 500 && response.status !== 429) throw new Error(detail.error ?? "MIGRATION_UPLOAD_FAILED"); throw new RetryableError(detail.error ?? "MIGRATION_UPLOAD_RETRYABLE"); }
          offset = Number(response.headers.get("upload-offset")); uploaded = true;
        } catch (error) {
          if (attempt === 3 || (!(error instanceof RetryableError) && !(error instanceof TypeError))) throw error;
          await new Promise((resolve) => setTimeout(resolve, 100 * (2 ** attempt)));
          const status = await fetch(url, { method: "HEAD", headers: { authorization: `MigrationUpload ${token}` } });
          if (status.ok) { offset = Number(status.headers.get("upload-offset") ?? offset); if (offset >= end) uploaded = true; }
        }
      }
      await onProgress?.(offset);
    } } finally { await handle.close(); }
    return offset;
  }

  async uploadAuthorized(authorization: UploadAuthorization, filePath: string, checkpointOffset = 0, onProgress?: (offset: number) => Promise<void>): Promise<number> {
    if (authorization.mode === "PROXY_RESUMABLE") return await this.upload(authorization.uploadUrl, authorization.token, filePath, checkpointOffset, onProgress);
    if (!authorization.completeUrl || !authorization.partSize || !authorization.providerUploadId || !authorization.parts || !authorization.uploadedParts) throw new Error("MIGRATION_DIRECT_AUTHORIZATION_INVALID");
    const size = (await stat(filePath)).size; if (size !== authorization.byteLength) throw new Error("MIGRATION_UPLOAD_SIZE_MISMATCH");
    const completed = new Map(authorization.uploadedParts.map((part) => [part.partNumber, { partNumber: part.partNumber, etag: part.etag }]));
    const handle = await open(filePath, "r");
    try {
      for (const part of authorization.parts) {
        const start = (part.partNumber - 1) * authorization.partSize; const end = Math.min(start + authorization.partSize, size);
        if (start >= size || end <= start) throw new Error("MIGRATION_MULTIPART_PART_INVALID");
        const bytes = Buffer.allocUnsafe(end - start); await handle.read(bytes, 0, bytes.length, start);
        let response: Response | null = null;
        for (let attempt = 0; attempt < 4; attempt += 1) {
          try { response = await fetch(part.uploadUrl, { method: "PUT", body: bytes, headers: { "content-length": String(bytes.length) } }); if (response.ok) break; }
          catch (error) { if (attempt === 3 || !(error instanceof TypeError)) throw error; }
          if (attempt === 3) throw new Error(`MIGRATION_MULTIPART_UPLOAD_FAILED_${response?.status ?? 0}`);
          await new Promise((resolve) => setTimeout(resolve, 100 * (2 ** attempt)));
        }
        if (!response?.ok) throw new Error("MIGRATION_MULTIPART_UPLOAD_FAILED");
        const etag = response.headers.get("etag"); if (!etag) throw new Error("MIGRATION_MULTIPART_ETAG_MISSING");
        completed.set(part.partNumber, { partNumber: part.partNumber, etag });
        await onProgress?.(Math.min(end, size));
      }
    } finally { await handle.close(); }
    const parts = [...completed.values()].sort((left, right) => left.partNumber - right.partNumber);
    const completion = await fetch(authorization.completeUrl, { method: "POST", headers: { authorization: `MigrationUpload ${authorization.token}`, "content-type": "application/json" }, body: JSON.stringify({ parts }) });
    if (!completion.ok) { const value = await completion.json().catch(() => ({})) as { error?: string }; throw new Error(value.error ?? "MIGRATION_MULTIPART_COMPLETION_FAILED"); }
    await onProgress?.(size); return size;
  }
}

class RetryableError extends Error {}
