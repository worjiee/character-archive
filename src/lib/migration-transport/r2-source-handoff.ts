import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { unzipSync } from "fflate";

export const VERIFIED_SOURCE_ARCHIVE = {
  bucket: "character-archive-staging", key: "larry-sample/export_test.zip",
  bytes: 60_155_727, sha256: "4122e1372580d624069369c065ba527f4fe4726719c7c6b02e74c42879cac0c2",
} as const;

/** Narrow source boundary: implementations may only issue a read for this object. */
export async function receiveMigrationSource(input: {
  bucket: string; key: string; outputDirectory: string;
  open(): Promise<Readable>;
}): Promise<{ databasePath: string; avatarsDirectory: string }> {
  if (input.bucket !== VERIFIED_SOURCE_ARCHIVE.bucket || input.key !== VERIFIED_SOURCE_ARCHIVE.key) throw new Error("SAMPLE_OBJECT_NOT_ALLOWED");
  const target = path.resolve(input.outputDirectory);
  const repository = path.resolve(process.cwd());
  if (target === repository || target.startsWith(repository + path.sep)) throw new Error("SAMPLE_OUTPUT_MUST_BE_OUTSIDE_REPOSITORY");
  // Nonrecursive mkdir reserves ownership and refuses existing operator data.
  await mkdir(target, { mode: 0o700 });
  try {
    const archive = path.join(target, "source.zip");
    const hash = createHash("sha256"); let bytes = 0;
    const limiter = new Transform({ transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.length;
      if (bytes > VERIFIED_SOURCE_ARCHIVE.bytes) return callback(new Error("SAMPLE_SIZE_MISMATCH"));
      hash.update(chunk); callback(null, chunk);
    } });
    await pipeline(await input.open(), limiter, createWriteStream(archive, { flags: "wx", mode: 0o600 }));
    if (bytes !== VERIFIED_SOURCE_ARCHIVE.bytes || hash.digest("hex") !== VERIFIED_SOURCE_ARCHIVE.sha256) throw new Error("SAMPLE_INTEGRITY_MISMATCH");
    const entries = validateSampleZip(new Uint8Array(await readFile(archive)));
    const pending = path.join(target, "extracted.incomplete"); await mkdir(pending, { mode: 0o700 });
    for (const [name, content] of Object.entries(entries)) {
      if (name.endsWith("/")) continue;
      const destination = path.join(pending, ...name.split("/"));
      await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
      await writeFile(destination, content, { flag: "wx", mode: 0o600 });
    }
    await rename(pending, path.join(target, "extracted"));
    return { databasePath: path.join(target, "extracted/export_test/export.db"), avatarsDirectory: path.join(target, "extracted/export_test/avatar_view/avatars") };
  } catch {
    await rm(target, { recursive: true, force: true });
    throw new Error("SAMPLE_HANDOFF_FAILED"); // Never surface provider errors containing signed URLs.
  }
}

export function validateSampleZip(bytes: Uint8Array): Record<string, Uint8Array> {
  if (bytes.length > VERIFIED_SOURCE_ARCHIVE.bytes) throw new Error("SAMPLE_ZIP_TOO_LARGE");
  const seen = new Set<string>(); let total = 0; let files = 0;
  const entries = unzipSync(bytes, { filter(entry) {
    const name = entry.name;
    if (seen.has(name) || name.includes("\\") || name.split("/").some(part => part === "." || part === "..") || !/^export_test\/(?:avatar_view\/(?:avatars\/(?:[A-Za-z0-9_-]+\/)*(?:[A-Za-z0-9_.-]+\.(?:png|webp|jpg|jpeg))?|manifest\.tsv)?|export\.db)?$/u.test(name)) throw new Error("SAMPLE_ZIP_ENTRY_INVALID");
    seen.add(name); files += 1; total += entry.originalSize;
    if (files > 512 || entry.originalSize > 32 * 1024 * 1024 || total > 96 * 1024 * 1024) throw new Error("SAMPLE_ZIP_LIMIT_EXCEEDED");
    return true;
  } });
  if (!entries["export_test/export.db"] || Object.keys(entries).filter(name => /\.(png|webp|jpg|jpeg)$/u.test(name)).length !== 201) throw new Error("SAMPLE_ZIP_CONTENT_INVALID");
  return entries;
}

export function localSampleStream(file: string): Readable { return createReadStream(file); }

export function validateMigrationSourceEndpoint(value: string): URL {
  let endpoint: URL;
  try { endpoint = new URL(value); } catch { throw new Error("SAMPLE_ENDPOINT_INVALID"); }
  if (!value.startsWith("https://") || endpoint.protocol !== "https:" || !/^[a-z0-9]+\.r2\.cloudflarestorage\.com$/u.test(endpoint.hostname) || endpoint.username || endpoint.password || endpoint.port || endpoint.search || endpoint.hash || endpoint.pathname !== "/") throw new Error("SAMPLE_ENDPOINT_INVALID");
  return endpoint;
}
