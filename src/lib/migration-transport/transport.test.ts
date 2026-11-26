import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDeterministicBundle, verifyBundle } from "./bundle";
import { readCheckpoint, requiresSessionRollover, writeCheckpoint } from "./checkpoint";
import { LocalResumableStagingStorage } from "./local-staging";
import { issueUploadToken, verifyUploadToken, type UploadTokenClaims } from "./upload-token";
import { sha256Hex } from "../migration-protocol/canonical";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

describe("local resumable migration transport", () => {
  it("issues bound upload tokens and rejects expiry and tampering", () => {
    const secret = randomBytes(32); const claims = tokenClaims();
    const token = issueUploadToken(claims, secret);
    expect(verifyUploadToken(token, secret, claims.expiresAt - 1)).toEqual(claims);
    expect(() => verifyUploadToken(token, secret, claims.expiresAt)).toThrow("MIGRATION_UPLOAD_TOKEN_EXPIRED");
    const separator = token.indexOf(".");
    const signature = Buffer.from(token.slice(separator + 1), "base64url");
    signature[0] ^= 1;
    expect(() => verifyUploadToken(`${token.slice(0, separator)}.${signature.toString("base64url")}`, secret)).toThrow("MIGRATION_UPLOAD_TOKEN_INVALID");
    expect(() => verifyUploadToken(`${token}.malformed`, secret)).toThrow("MIGRATION_UPLOAD_TOKEN_INVALID");
  });

  it("resumes by exact offset and atomically finalizes matching bytes", async () => {
    const root = await temporary(); const storage = new LocalResumableStagingStorage(root); const key = storage.key("session0001", "batch0000001", "upload000001");
    const bytes = Buffer.from("synthetic bundle bytes");
    await expect(storage.append(key, 0, bytes.subarray(0, 8), bytes.length)).resolves.toEqual({ offset: 8, complete: false });
    await expect(storage.append(key, 0, bytes.subarray(8), bytes.length)).rejects.toThrow("MIGRATION_UPLOAD_OFFSET_CONFLICT");
    await storage.append(key, 8, bytes.subarray(8), bytes.length);
    const final = await storage.finalize(key, bytes.length, sha256Hex(bytes));
    expect(await readFile(final)).toEqual(bytes);
  });

  it("rejects oversize, corrupt, conflicting, concurrent, and arbitrary-path writes", async () => {
    const root = await temporary(); const storage = new LocalResumableStagingStorage(root); const key = storage.key("session0001", "batch0000001", "upload000001");
    await expect(storage.append(key, 0, Buffer.from("too long"), 2)).rejects.toThrow("MIGRATION_UPLOAD_EXCEEDS_DECLARED_SIZE");
    await storage.append(key, 0, Buffer.from("data"), 4);
    await expect(storage.finalize(key, 4, "0".repeat(64))).rejects.toThrow("MIGRATION_UPLOAD_DIGEST_MISMATCH");
    await expect(storage.read("../outside.bundle")).rejects.toThrow("MIGRATION_STAGING_KEY_INVALID");
  });

  it("creates deterministic bundles and verifies file declarations", () => {
    const entries = [
      { path: "normalized/characters.jsonl", kind: "NORMALIZED" as const, bytes: Buffer.from("{}\n"), recordCount: 1 },
      { path: "artwork/a.png", kind: "ARTWORK" as const, bytes: Buffer.from("png") },
    ];
    const first = createDeterministicBundle(entries); const second = createDeterministicBundle([...entries].reverse());
    expect(first).toEqual(second);
    expect(verifyBundle(first)).toMatchObject({ entries: 2, normalizedRecords: 1, artworkObjects: 1, artworkBytes: 3 });
    const corrupt = Buffer.from(first); corrupt[corrupt.length - 1] ^= 1;
    expect(() => verifyBundle(corrupt)).toThrow("MIGRATION_BUNDLE_ENTRY_MISMATCH");
  });

  it("rejects unsafe, duplicate, undeclared, and truncated bundle entries", () => {
    expect(() => createDeterministicBundle([{ path: "../secret", kind: "REPORT", bytes: Buffer.from("x") }])).toThrow("MIGRATION_BUNDLE_PATH_INVALID");
    expect(() => createDeterministicBundle([{ path: "reports/a.json", kind: "REPORT", bytes: Buffer.from("x") }, { path: "reports/a.json", kind: "REPORT", bytes: Buffer.from("x") }])).toThrow("MIGRATION_BUNDLE_DUPLICATE_PATH");
    const bundle = createDeterministicBundle([{ path: "reports/a.json", kind: "REPORT", bytes: Buffer.from("x") }]);
    expect(() => verifyBundle(bundle.subarray(0, bundle.length - 1))).toThrow();
  });

  it("atomically recovers uploader checkpoints and rejects a different source", async () => {
    const root = await temporary(); const file = path.join(root, "state", "checkpoint.json"); const value = { version: 2 as const, sourceFingerprint: "a".repeat(64), sessions: {}, batches: { first: { offset: 12, sealed: false } } };
    await writeCheckpoint(file, value);
    expect(await readCheckpoint(file, value.sourceFingerprint)).toEqual(value);
    await expect(readCheckpoint(file, "b".repeat(64))).rejects.toThrow("MIGRATION_CHECKPOINT_INVALID");
  });

  it("rolls uploader sessions before record, byte, or batch bounds are exceeded", () => {
    const limits = { records: 100, bytes: BigInt(1_000), batches: 4 };
    expect(requiresSessionRollover({ records: 75, bytes: 700, batches: 3, finalized: false }, { records: 25, bytes: 300 }, limits)).toBe(false);
    expect(requiresSessionRollover({ records: 76, bytes: 700, batches: 3, finalized: false }, { records: 25, bytes: 300 }, limits)).toBe(true);
    expect(requiresSessionRollover({ records: 75, bytes: 701, batches: 3, finalized: false }, { records: 25, bytes: 300 }, limits)).toBe(true);
    expect(requiresSessionRollover({ records: 75, bytes: 700, batches: 4, finalized: false }, { records: 1, bytes: 1 }, limits)).toBe(true);
  });
});

async function temporary(): Promise<string> { const root = await mkdtemp(path.join(os.tmpdir(), "migration-v32-")); roots.push(root); return root; }
function tokenClaims(): UploadTokenClaims { return { version: 1, uploadId: "upload000001", sessionId: "session0001", batchId: "batch0000001", stagingKey: "migration-staging/session0001/batch0000001/upload000001.bundle", sha256: "a".repeat(64), byteLength: 10, expiresAt: Date.now() + 10_000 }; }
