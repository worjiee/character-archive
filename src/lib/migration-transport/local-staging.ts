import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { appendFile, copyFile, link, mkdir, open, readFile, rm, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { TRANSPORT_LIMITS } from "./types";
import { assertStagingKey, type MigrationStagingStorage, type StagingUploadAuthorization } from "./staging";

export interface StagingAppendResult { offset: number; complete: boolean; }

export class LocalResumableStagingStorage implements MigrationStagingStorage {
  readonly kind = "local" as const;
  private readonly root: string;
  constructor(root: string) {
    if (!path.isAbsolute(root)) throw new Error("MIGRATION_STAGING_ROOT_MUST_BE_ABSOLUTE");
    this.root = path.resolve(root);
  }

  key(sessionId: string, batchId: string, uploadId = randomUUID().replaceAll("-", "")): string {
    for (const value of [sessionId, batchId, uploadId]) if (!/^[A-Za-z0-9_-]{8,128}$/u.test(value)) throw new Error("MIGRATION_STAGING_ID_INVALID");
    return `migration-staging/${sessionId}/${batchId}/${uploadId}.bundle`;
  }

  async offset(key: string): Promise<number> {
    const partial = this.resolve(key, ".partial");
    try { return (await stat(partial)).size; } catch (error) { if (code(error) === "ENOENT") return 0; throw error; }
  }

  async status(key: string): Promise<{ byteLength: number; complete: boolean; sha256?: string }> {
    try {
      const final = this.resolve(key, "");
      return { byteLength: (await stat(final)).size, complete: true, sha256: await hashFile(final) };
    } catch (error) {
      if (code(error) !== "ENOENT") throw error;
      return { byteLength: await this.offset(key), complete: false };
    }
  }

  async authorizeUpload(): Promise<StagingUploadAuthorization> { return { mode: "PROXY_RESUMABLE" }; }

  async append(key: string, expectedOffset: number, chunk: Uint8Array, declaredBytes: number): Promise<StagingAppendResult> {
    if (chunk.byteLength < 1 || chunk.byteLength > TRANSPORT_LIMITS.uploadChunkBytes) throw new Error("MIGRATION_UPLOAD_CHUNK_SIZE_INVALID");
    if (!Number.isSafeInteger(expectedOffset) || expectedOffset < 0 || !Number.isSafeInteger(declaredBytes) || declaredBytes < 1) throw new Error("MIGRATION_UPLOAD_OFFSET_INVALID");
    const partial = this.resolve(key, ".partial");
    await mkdir(path.dirname(partial), { recursive: true, mode: 0o700 });
    return await this.withLock(key, async () => {
      const current = await this.offset(key);
      if (current !== expectedOffset) throw new Error("MIGRATION_UPLOAD_OFFSET_CONFLICT");
      if (current + chunk.byteLength > declaredBytes) throw new Error("MIGRATION_UPLOAD_EXCEEDS_DECLARED_SIZE");
      await appendFile(partial, chunk, { mode: 0o600, flag: "a" });
      return { offset: current + chunk.byteLength, complete: current + chunk.byteLength === declaredBytes };
    });
  }

  async finalize(key: string, declaredBytes: number, sha256: string): Promise<string> {
    const partial = this.resolve(key, ".partial");
    const final = this.resolve(key, "");
    return await this.withLock(key, async () => {
      const info = await stat(partial);
      if (info.size !== declaredBytes) throw new Error("MIGRATION_UPLOAD_SIZE_MISMATCH");
      const digest = await hashFile(partial);
      if (digest !== sha256) { await rm(partial, { force: true }); throw new Error("MIGRATION_UPLOAD_DIGEST_MISMATCH"); }
      await mkdir(path.dirname(final), { recursive: true, mode: 0o700 });
      try { await link(partial, final); }
      catch (error) {
        if (code(error) !== "EEXIST") throw error;
        const existing = await readFile(final);
        if (existing.length !== declaredBytes || createHash("sha256").update(existing).digest("hex") !== sha256) throw new Error("MIGRATION_STAGING_OBJECT_CONFLICT");
      }
      await unlink(partial);
      return final;
    });
  }

  async finalizeProxy(key: string, declaredBytes: number, sha256: string): Promise<void> { await this.finalize(key, declaredBytes, sha256); }

  async read(key: string): Promise<Buffer> { return await readFile(this.resolve(key, "")); }

  async openReadStream(key: string) { return createReadStream(this.resolve(key, "")); }

  async materialize(key: string, destination: string): Promise<void> {
    await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
    await copyFile(this.resolve(key, ""), destination);
  }

  objectPath(key: string): string { return this.resolve(key, ""); }

  async cleanup(key: string): Promise<void> {
    await Promise.all([rm(this.resolve(key, ".partial"), { force: true }), rm(this.resolve(key, ".lock"), { force: true })]);
  }

  async cleanupUncommitted(key: string): Promise<void> { await this.cleanup(key); await rm(this.resolve(key, ""), { force: true }); }

  private resolve(key: string, suffix: string): string {
    assertStagingKey(key);
    const resolved = path.resolve(this.root, ...key.split("/")) + suffix;
    if (!resolved.startsWith(`${this.root}${path.sep}`)) throw new Error("MIGRATION_STAGING_KEY_INVALID");
    return resolved;
  }

  private async withLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const lock = this.resolve(key, ".lock");
    await mkdir(path.dirname(lock), { recursive: true, mode: 0o700 });
    let handle;
    try { handle = await open(lock, "wx", 0o600); }
    catch (error) { if (code(error) === "EEXIST") throw new Error("MIGRATION_UPLOAD_BUSY"); throw error; }
    try { return await operation(); }
    finally { await handle.close(); await rm(lock, { force: true }); }
  }
}

function code(error: unknown): string | undefined { return error && typeof error === "object" && "code" in error ? String((error as { code: unknown }).code) : undefined; }
async function hashFile(filePath: string): Promise<string> { const hash = createHash("sha256"); for await (const chunk of createReadStream(filePath, { highWaterMark: 1024 * 1024 })) hash.update(chunk); return hash.digest("hex"); }
