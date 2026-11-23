import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, stat, writeFile } from "node:fs/promises";
import nodePath from "node:path";
import { canonicalJson, sha256Hex } from "../migration-protocol/canonical";
import { TRANSPORT_LIMITS, type BundleEntryDeclaration, type BundleIndexV1 } from "./types";

const MAGIC = Buffer.from("CABUNDLE1\n", "ascii");
const SAFE_PATH = /^(normalized|artwork|reports)\/[A-Za-z0-9][A-Za-z0-9._/-]{0,255}$/u;

export interface BundleSourceEntry {
  path: string;
  kind: BundleEntryDeclaration["kind"];
  bytes: Uint8Array;
  recordCount?: number;
}

export interface VerifiedBundle {
  entries: number;
  normalizedRecords: number;
  artworkObjects: number;
  artworkBytes: number;
  artworkManifestSha256: string;
  payloadSha256: string;
}

export function createDeterministicBundle(entries: readonly BundleSourceEntry[]): Buffer {
  const ordered = [...entries].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  if (ordered.length < 1 || ordered.length > TRANSPORT_LIMITS.bundleEntries) throw new Error("MIGRATION_BUNDLE_ENTRY_COUNT_INVALID");
  if (ordered.reduce((total, entry) => total + entry.bytes.byteLength, 0) > TRANSPORT_LIMITS.bundleBytes) throw new Error("MIGRATION_BUNDLE_SIZE_INVALID");
  const seen = new Set<string>();
  const declarations = ordered.map((entry) => {
    validatePath(entry.path);
    if (seen.has(entry.path)) throw new Error("MIGRATION_BUNDLE_DUPLICATE_PATH");
    seen.add(entry.path);
    return { path: entry.path, kind: entry.kind, byteLength: entry.bytes.byteLength, sha256: sha256Hex(entry.bytes), recordCount: entry.recordCount ?? 0 } satisfies BundleEntryDeclaration;
  });
  const index: BundleIndexV1 = { format: "CHARACTER_ARCHIVE_BUNDLE_V1", entries: declarations };
  const parts: Buffer[] = [MAGIC, frame("bundle-index.json", "REPORT", Buffer.from(canonicalJson(index)), 0)];
  for (let index = 0; index < ordered.length; index += 1) {
    const entry = ordered[index];
    parts.push(frame(entry.path, entry.kind, Buffer.from(entry.bytes), entry.recordCount ?? 0));
  }
  return Buffer.concat(parts);
}

export function verifyBundle(bytes: Uint8Array): VerifiedBundle {
  const buffer = Buffer.from(bytes);
  if (!buffer.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error("MIGRATION_BUNDLE_MAGIC_INVALID");
  let offset = MAGIC.length;
  const indexFrame = readFrame(buffer, offset); offset = indexFrame.next;
  if (indexFrame.header.path !== "bundle-index.json" || indexFrame.header.kind !== "REPORT") throw new Error("MIGRATION_BUNDLE_INDEX_MISSING");
  let index: BundleIndexV1;
  try { index = JSON.parse(indexFrame.payload.toString("utf8")) as BundleIndexV1; } catch { throw new Error("MIGRATION_BUNDLE_INDEX_INVALID"); }
  if (index.format !== "CHARACTER_ARCHIVE_BUNDLE_V1" || !Array.isArray(index.entries) || index.entries.length > TRANSPORT_LIMITS.bundleEntries) throw new Error("MIGRATION_BUNDLE_INDEX_INVALID");
  const declared = new Map(index.entries.map((entry) => [entry.path, entry]));
  if (declared.size !== index.entries.length) throw new Error("MIGRATION_BUNDLE_DUPLICATE_PATH");
  let normalizedRecords = 0, artworkObjects = 0, artworkBytes = 0;
  const artworkManifest: Array<{ path: string; byteLength: number; sha256: string }> = [];
  const payloadDigest = createHash("sha256");
  const seen = new Set<string>();
  while (offset < buffer.length) {
    const value = readFrame(buffer, offset); offset = value.next;
    validatePath(value.header.path);
    const expected = declared.get(value.header.path);
    if (!expected || seen.has(value.header.path)) throw new Error("MIGRATION_BUNDLE_UNDECLARED_ENTRY");
    if (expected.kind !== value.header.kind || expected.byteLength !== value.payload.length || expected.recordCount !== value.header.recordCount || expected.sha256 !== sha256Hex(value.payload)) throw new Error("MIGRATION_BUNDLE_ENTRY_MISMATCH");
    seen.add(value.header.path);
    if (expected.kind === "NORMALIZED") { normalizedRecords += expected.recordCount; payloadDigest.update(expected.path).update("\0").update(value.payload); }
    if (expected.kind === "ARTWORK") { artworkObjects += 1; artworkBytes += expected.byteLength; artworkManifest.push({ path: expected.path, byteLength: expected.byteLength, sha256: expected.sha256 }); }
  }
  if (seen.size !== declared.size) throw new Error("MIGRATION_BUNDLE_ENTRY_MISSING");
  return { entries: seen.size, normalizedRecords, artworkObjects, artworkBytes, artworkManifestSha256: sha256Hex(canonicalJson(artworkManifest)), payloadSha256: payloadDigest.digest("hex") };
}

export async function writeBundleFile(filePath: string, entries: readonly BundleSourceEntry[]): Promise<{ byteLength: number; sha256: string }> {
  const bytes = createDeterministicBundle(entries);
  await writeFile(filePath, bytes, { mode: 0o600, flag: "wx" });
  return { byteLength: bytes.length, sha256: sha256Hex(bytes) };
}

export async function verifyBundleFile(filePath: string): Promise<VerifiedBundle> {
  const file = await open(filePath, "r");
  try {
    const size = (await file.stat()).size;
    const magic = Buffer.alloc(MAGIC.length); await readExactly(file, magic, 0); if (!magic.equals(MAGIC)) throw new Error("MIGRATION_BUNDLE_MAGIC_INVALID");
    let offset = MAGIC.length;
    const indexHeader = await readFileHeader(file, offset, size); offset = indexHeader.payloadOffset;
    if (indexHeader.header.path !== "bundle-index.json" || indexHeader.header.kind !== "REPORT" || indexHeader.header.byteLength > 1024 * 1024) throw new Error("MIGRATION_BUNDLE_INDEX_MISSING");
    const indexPayload = Buffer.alloc(indexHeader.header.byteLength); await readExactly(file, indexPayload, offset); offset += indexPayload.length;
    let index: BundleIndexV1; try { index = JSON.parse(indexPayload.toString("utf8")) as BundleIndexV1; } catch { throw new Error("MIGRATION_BUNDLE_INDEX_INVALID"); }
    if (index.format !== "CHARACTER_ARCHIVE_BUNDLE_V1" || !Array.isArray(index.entries) || index.entries.length > TRANSPORT_LIMITS.bundleEntries) throw new Error("MIGRATION_BUNDLE_INDEX_INVALID");
    const declared = new Map(index.entries.map((entry) => [entry.path, entry])); if (declared.size !== index.entries.length) throw new Error("MIGRATION_BUNDLE_DUPLICATE_PATH");
    const seen = new Set<string>(); const payloadDigest = createHash("sha256"); let normalizedRecords = 0, artworkObjects = 0, artworkBytes = 0;
    while (offset < size) {
      const framed = await readFileHeader(file, offset, size); offset = framed.payloadOffset; validatePath(framed.header.path);
      const expected = declared.get(framed.header.path); if (!expected || seen.has(framed.header.path)) throw new Error("MIGRATION_BUNDLE_UNDECLARED_ENTRY");
      if (expected.kind !== framed.header.kind || expected.byteLength !== framed.header.byteLength || expected.recordCount !== framed.header.recordCount) throw new Error("MIGRATION_BUNDLE_ENTRY_MISMATCH");
      const digest = createHash("sha256"); if (expected.kind === "NORMALIZED") payloadDigest.update(expected.path).update("\0");
      let remaining = expected.byteLength; const chunk = Buffer.alloc(Math.min(1024 * 1024, Math.max(1, remaining)));
      while (remaining > 0) { const length = Math.min(chunk.length, remaining); const view = chunk.subarray(0, length); await readExactly(file, view, offset); digest.update(view); if (expected.kind === "NORMALIZED") payloadDigest.update(view); offset += length; remaining -= length; }
      if (digest.digest("hex") !== expected.sha256) throw new Error("MIGRATION_BUNDLE_ENTRY_MISMATCH");
      seen.add(expected.path); if (expected.kind === "NORMALIZED") normalizedRecords += expected.recordCount; if (expected.kind === "ARTWORK") { artworkObjects += 1; artworkBytes += expected.byteLength; }
    }
    if (seen.size !== declared.size) throw new Error("MIGRATION_BUNDLE_ENTRY_MISSING");
    const artworkManifest = index.entries.filter((entry) => entry.kind === "ARTWORK").map((entry) => ({ path: entry.path, byteLength: entry.byteLength, sha256: entry.sha256 }));
    return { entries: seen.size, normalizedRecords, artworkObjects, artworkBytes, artworkManifestSha256: sha256Hex(canonicalJson(artworkManifest)), payloadSha256: payloadDigest.digest("hex") };
  } finally { await file.close(); }
}

export async function materializeVerifiedBundle(filePath: string, destinationRoot: string): Promise<VerifiedBundle> {
  const verification = await verifyBundleFile(filePath);
  const root = nodePath.resolve(destinationRoot);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const file = await open(filePath, "r");
  try {
    const size = (await file.stat()).size; let offset = MAGIC.length;
    const indexHeader = await readFileHeader(file, offset, size); offset = indexHeader.payloadOffset;
    const indexBytes = Buffer.alloc(indexHeader.header.byteLength); await readExactly(file, indexBytes, offset); offset += indexBytes.length;
    const index = JSON.parse(indexBytes.toString("utf8")) as BundleIndexV1;
    const declared = new Map(index.entries.map((entry) => [entry.path, entry]));
    while (offset < size) {
      const framed = await readFileHeader(file, offset, size); offset = framed.payloadOffset;
      const expected = declared.get(framed.header.path); if (!expected) throw new Error("MIGRATION_BUNDLE_UNDECLARED_ENTRY");
      const destination = materializedPath(root, expected.path); await mkdir(nodePath.dirname(destination.path), { recursive: true, mode: 0o700 });
      let output;
      try { output = await open(destination.path, destination.append ? "a" : "wx", 0o600); }
      catch (error) {
        if (!destination.append && errorCode(error) === "EEXIST") { await verifyExisting(destination.path, expected); offset += expected.byteLength; continue; }
        throw error;
      }
      const digest = createHash("sha256");
      try {
        let remaining = expected.byteLength; const chunk = Buffer.alloc(Math.min(1024 * 1024, Math.max(1, remaining)));
        while (remaining > 0) { const length = Math.min(chunk.length, remaining); const view = chunk.subarray(0, length); await readExactly(file, view, offset); digest.update(view); await output.write(view); offset += length; remaining -= length; }
      } finally { await output.close(); }
      if (digest.digest("hex") !== expected.sha256) throw new Error("MIGRATION_BUNDLE_ENTRY_MISMATCH");
    }
    return verification;
  } finally { await file.close(); }
}

function frame(path: string, kind: BundleEntryDeclaration["kind"], payload: Buffer, recordCount: number): Buffer {
  const header = Buffer.from(canonicalJson({ path, kind, byteLength: payload.length, recordCount }));
  if (header.length > TRANSPORT_LIMITS.entryHeaderBytes) throw new Error("MIGRATION_BUNDLE_HEADER_TOO_LARGE");
  const size = Buffer.alloc(4); size.writeUInt32BE(header.length);
  return Buffer.concat([size, header, payload]);
}

function readFrame(buffer: Buffer, offset: number): { header: { path: string; kind: BundleEntryDeclaration["kind"]; byteLength: number; recordCount: number }; payload: Buffer; next: number } {
  if (offset + 4 > buffer.length) throw new Error("MIGRATION_BUNDLE_TRUNCATED");
  const headerLength = buffer.readUInt32BE(offset); offset += 4;
  if (headerLength < 2 || headerLength > TRANSPORT_LIMITS.entryHeaderBytes || offset + headerLength > buffer.length) throw new Error("MIGRATION_BUNDLE_HEADER_INVALID");
  let header;
  try { header = JSON.parse(buffer.subarray(offset, offset + headerLength).toString("utf8")); } catch { throw new Error("MIGRATION_BUNDLE_HEADER_INVALID"); }
  offset += headerLength;
  if (!header || typeof header.path !== "string" || !["NORMALIZED", "ARTWORK", "REPORT"].includes(header.kind) || !Number.isSafeInteger(header.byteLength) || header.byteLength < 0 || !Number.isSafeInteger(header.recordCount) || header.recordCount < 0 || offset + header.byteLength > buffer.length) throw new Error("MIGRATION_BUNDLE_HEADER_INVALID");
  return { header, payload: buffer.subarray(offset, offset + header.byteLength), next: offset + header.byteLength };
}

function validatePath(value: string): void {
  if (!SAFE_PATH.test(value) || value.includes("..") || value.includes("\\") || value.startsWith("/") || value.split("/").some((segment) => !segment || segment === "." || segment === "..")) throw new Error("MIGRATION_BUNDLE_PATH_INVALID");
}

async function readFileHeader(file: Awaited<ReturnType<typeof open>>, offset: number, fileSize: number) {
  const sizeBytes = Buffer.alloc(4); await readExactly(file, sizeBytes, offset); const headerLength = sizeBytes.readUInt32BE(0); offset += 4;
  if (headerLength < 2 || headerLength > TRANSPORT_LIMITS.entryHeaderBytes || offset + headerLength > fileSize) throw new Error("MIGRATION_BUNDLE_HEADER_INVALID");
  const bytes = Buffer.alloc(headerLength); await readExactly(file, bytes, offset); offset += headerLength;
  let header: { path: string; kind: BundleEntryDeclaration["kind"]; byteLength: number; recordCount: number }; try { header = JSON.parse(bytes.toString("utf8")); } catch { throw new Error("MIGRATION_BUNDLE_HEADER_INVALID"); }
  if (!header || typeof header.path !== "string" || !["NORMALIZED", "ARTWORK", "REPORT"].includes(header.kind) || !Number.isSafeInteger(header.byteLength) || header.byteLength < 0 || !Number.isSafeInteger(header.recordCount) || header.recordCount < 0 || offset + header.byteLength > fileSize) throw new Error("MIGRATION_BUNDLE_HEADER_INVALID");
  return { header, payloadOffset: offset };
}
async function readExactly(file: Awaited<ReturnType<typeof open>>, buffer: Buffer, position: number): Promise<void> { let offset = 0; while (offset < buffer.length) { const result = await file.read(buffer, offset, buffer.length - offset, position + offset); if (result.bytesRead === 0) throw new Error("MIGRATION_BUNDLE_TRUNCATED"); offset += result.bytesRead; } }
function materializedPath(root: string, entryPath: string): { path: string; append: boolean } {
  let relative: string; let append = false;
  if (/^normalized\/characters-\d+\.jsonl$/u.test(entryPath)) { relative = "normalized/normalized-characters.jsonl"; append = true; }
  else if (/^normalized\/lorebooks-\d+\.jsonl$/u.test(entryPath)) { relative = "normalized/normalized-lorebooks.jsonl"; append = true; }
  else if (/^normalized\/links-\d+\.jsonl$/u.test(entryPath)) { relative = "normalized/character-lorebook-links.jsonl"; append = true; }
  else if (/^normalized\/export-skipped-\d+\.jsonl$/u.test(entryPath)) { relative = "normalized/export-skipped.jsonl"; append = true; }
  else if (entryPath === "reports/validation-report.json" || entryPath === "reports/reconciliation-report.json") relative = `normalized/${entryPath.slice("reports/".length)}`;
  else if (/^artwork\/[0-9a-f]{64}\.(?:png|webp|jpg)$/u.test(entryPath)) relative = `objects/${entryPath.slice("artwork/".length)}`;
  else throw new Error("MIGRATION_BUNDLE_ENTRY_NOT_PERSISTABLE");
  const resolved = nodePath.resolve(root, ...relative.split("/")); if (!resolved.startsWith(`${root}${nodePath.sep}`)) throw new Error("MIGRATION_BUNDLE_PATH_INVALID");
  return { path: resolved, append };
}
async function verifyExisting(filePath: string, expected: BundleEntryDeclaration): Promise<void> { const info = await stat(filePath); if (info.size !== expected.byteLength) throw new Error("MIGRATION_BUNDLE_MATERIALIZATION_CONFLICT"); const hash = createHash("sha256"); for await (const chunk of createReadStream(filePath)) hash.update(chunk); if (hash.digest("hex") !== expected.sha256) throw new Error("MIGRATION_BUNDLE_MATERIALIZATION_CONFLICT"); }
function errorCode(error: unknown): string | undefined { return error && typeof error === "object" && "code" in error ? String((error as { code: unknown }).code) : undefined; }
