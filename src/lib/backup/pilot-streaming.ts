import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import type { Readable } from "node:stream";
import type { BackupArtworkObject } from "./types";
import { validateStoredArtwork } from "../artwork/validation";

export interface PaginatedArtworkInventory {
  page(cursor: string | null, limit: number): Promise<{ objects: BackupArtworkObject[]; nextCursor: string | null }>;
  open(object: BackupArtworkObject): Promise<Readable>;
}

export interface PilotBackupManifest {
  format: "character-archive-pilot-backup";
  formatVersion: 1;
  createdAt: string;
  database: { fileName: "database.dump"; bytes: number; sha256: string };
  artwork: { objectCount: number; totalBytes: number; shardSize: number; shards: Array<{ fileName: string; objectCount: number; sha256: string }> };
}

export async function createPilotStreamingBackup(input: { databaseDumpPath: string; outputDirectory: string; inventory: PaginatedArtworkInventory; shardSize?: number }): Promise<PilotBackupManifest> {
  const shardSize = bounded(input.shardSize ?? 250, 1, 1_000);
  const target = path.resolve(input.outputDirectory);
  const staging = `${target}.incomplete-${process.pid}`;
  await rm(staging, { recursive: true, force: true });
  await mkdir(path.join(staging, "artwork"), { recursive: true, mode: 0o700 });
  await mkdir(path.join(staging, "manifests"), { recursive: true, mode: 0o700 });
  try {
    const database = await copyAndHash(input.databaseDumpPath, path.join(staging, "database.dump"));
    let cursor: string | null = null;
    let objectCount = 0;
    let totalBytes = 0;
    let shard: BackupArtworkObject[] = [];
    const shards: PilotBackupManifest["artwork"]["shards"] = [];
    const seen = new Set<string>();
    do {
      const page = await input.inventory.page(cursor, Math.min(250, shardSize));
      for (const object of page.objects) {
        if (seen.has(object.storageKey)) throw new Error("PILOT_BACKUP_DUPLICATE_ARTWORK");
        seen.add(object.storageKey);
        const targetFile = path.join(staging, object.fileName);
        await mkdir(path.dirname(targetFile), { recursive: true, mode: 0o700 });
        const copied = await streamAndHash(await input.inventory.open(object), targetFile);
        if (copied.bytes !== object.bytes || copied.sha256 !== object.sha256) throw new Error("PILOT_BACKUP_ARTWORK_INTEGRITY_FAILED");
        objectCount += 1; totalBytes += copied.bytes; shard.push(object);
        if (shard.length >= shardSize) { shards.push(await writeShard(staging, shards.length, shard)); shard = []; }
      }
      cursor = page.nextCursor;
    } while (cursor !== null);
    if (shard.length > 0) shards.push(await writeShard(staging, shards.length, shard));
    const manifest: PilotBackupManifest = { format: "character-archive-pilot-backup", formatVersion: 1, createdAt: new Date().toISOString(), database: { fileName: "database.dump", ...database }, artwork: { objectCount, totalBytes, shardSize, shards } };
    await atomicJson(path.join(staging, "pilot-manifest.json"), manifest);
    await rename(staging, target);
    return manifest;
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
}

export async function verifyPilotStreamingBackup(directory: string): Promise<{ databaseVerified: boolean; artworkVerified: number; artworkBytes: number }> {
  const root = path.resolve(directory);
  const manifest = JSON.parse(await readFile(path.join(root, "pilot-manifest.json"), "utf8")) as PilotBackupManifest;
  assertManifest(manifest);
  const database = await hashFile(path.join(root, manifest.database.fileName));
  if (database.bytes !== manifest.database.bytes || database.sha256 !== manifest.database.sha256) throw new Error("PILOT_BACKUP_DATABASE_INTEGRITY_FAILED");
  let artworkVerified = 0; let artworkBytes = 0;
  for (const shard of manifest.artwork.shards) {
    const shardPath = path.join(root, shard.fileName); const digest = await hashFile(shardPath);
    if (digest.sha256 !== shard.sha256) throw new Error("PILOT_BACKUP_MANIFEST_SHARD_INTEGRITY_FAILED");
    const objects = JSON.parse(await readFile(shardPath, "utf8")) as BackupArtworkObject[];
    if (objects.length !== shard.objectCount) throw new Error("PILOT_BACKUP_MANIFEST_SHARD_COUNT_FAILED");
    for (const object of objects) {
      const bytes = new Uint8Array(await readFile(path.join(root, object.fileName)));
      await validateStoredArtwork(bytes, { sha256: object.sha256, mediaType: object.mime, byteLength: object.bytes, width: object.width, height: object.height });
      artworkVerified += 1; artworkBytes += bytes.byteLength;
    }
  }
  if (artworkVerified !== manifest.artwork.objectCount || artworkBytes !== manifest.artwork.totalBytes) throw new Error("PILOT_BACKUP_ARTWORK_RECONCILIATION_FAILED");
  return { databaseVerified: true, artworkVerified, artworkBytes };
}

export async function restorePilotStreamingBackup(input: { backupDirectory: string; restoreDirectory: string }): Promise<void> {
  await verifyPilotStreamingBackup(input.backupDirectory);
  const source = path.resolve(input.backupDirectory); const target = path.resolve(input.restoreDirectory);
  await mkdir(target, { recursive: true, mode: 0o700 });
  const manifest = JSON.parse(await readFile(path.join(source, "pilot-manifest.json"), "utf8")) as PilotBackupManifest;
  await copyAndHash(path.join(source, manifest.database.fileName), path.join(target, manifest.database.fileName));
  for (const shard of manifest.artwork.shards) {
    const objects = JSON.parse(await readFile(path.join(source, shard.fileName), "utf8")) as BackupArtworkObject[];
    for (const object of objects) { const destination = path.join(target, object.fileName); await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 }); await copyAndHash(path.join(source, object.fileName), destination); }
  }
  await atomicJson(path.join(target, "pilot-manifest.json"), manifest);
  for (const shard of manifest.artwork.shards) { const destination = path.join(target, shard.fileName); await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 }); await copyAndHash(path.join(source, shard.fileName), destination); }
  await verifyPilotStreamingBackup(target);
}

async function writeShard(root: string, index: number, objects: BackupArtworkObject[]) {
  const fileName = `manifests/artwork-${String(index).padStart(6, "0")}.json`;
  await atomicJson(path.join(root, fileName), objects);
  const digest = await hashFile(path.join(root, fileName));
  return { fileName, objectCount: objects.length, sha256: digest.sha256 };
}
async function atomicJson(filePath: string, value: unknown): Promise<void> { const temporary = `${filePath}.${process.pid}.tmp`; await writeFile(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600, flag: "wx" }); await rename(temporary, filePath); }
async function copyAndHash(source: string, destination: string) { await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 }); return streamAndHash(createReadStream(source), destination); }
async function streamAndHash(source: Readable, destination: string): Promise<{ bytes: number; sha256: string }> { const hash = createHash("sha256"); let bytes = 0; const output = createWriteStream(destination, { flags: "wx", mode: 0o600 }); source.on("data", (chunk) => { const value = Buffer.from(chunk); bytes += value.length; hash.update(value); }); await pipeline(source, output); return { bytes, sha256: hash.digest("hex") }; }
async function hashFile(filePath: string): Promise<{ bytes: number; sha256: string }> { const hash = createHash("sha256"); let bytes = 0; for await (const chunk of createReadStream(filePath)) { const value = Buffer.from(chunk); bytes += value.length; hash.update(value); } return { bytes, sha256: hash.digest("hex") }; }
function assertManifest(value: PilotBackupManifest): void { if (value.format !== "character-archive-pilot-backup" || value.formatVersion !== 1 || !Array.isArray(value.artwork?.shards) || !/^[0-9a-f]{64}$/u.test(value.database?.sha256)) throw new Error("PILOT_BACKUP_MANIFEST_INVALID"); }
function bounded(value: number, minimum: number, maximum: number): number { if (!Number.isSafeInteger(value) || value < minimum || value > maximum) throw new Error("PILOT_BACKUP_SHARD_SIZE_INVALID"); return value; }
