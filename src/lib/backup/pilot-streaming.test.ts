import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import { artworkFileExtension, prepareArtwork } from "../artwork/validation";
import { finalArtworkStorageKey } from "../artwork/local-store";
import type { BackupArtworkObject } from "./types";
import { createPilotStreamingBackup, restorePilotStreamingBackup, verifyPilotStreamingBackup } from "./pilot-streaming";

describe("pilot streaming backup", () => {
  let root = "";
  afterEach(async () => { if (root) await rm(root, { recursive: true, force: true }); });
  it("streams a dump, paginates mixed artwork into bounded shards, and restores offline", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "pilot-backup-"));
    const dump = path.join(root, "source.dump"); await writeFile(dump, Buffer.alloc(2 * 1024 * 1024, 7));
    const formats = ["png", "webp", "jpeg"] as const; const objects: BackupArtworkObject[] = []; const files = new Map<string, string>();
    for (const format of formats) {
      const source = await sharp({ create: { width: 4, height: 4, channels: 4, background: { r: 20, g: 30, b: 40, alpha: 1 } } })[format]().toBuffer();
      const prepared = await prepareArtwork(source); const extension = artworkFileExtension(prepared.metadata.mediaType); const fileName = `artwork/${prepared.metadata.sha256}.${extension}`; const file = path.join(root, `${format}.bin`); await writeFile(file, prepared.bytes); files.set(prepared.metadata.sha256, file);
      objects.push({ sha256: prepared.metadata.sha256, storageKey: finalArtworkStorageKey(prepared.metadata.sha256, prepared.metadata.mediaType), fileName, bytes: prepared.metadata.byteLength, mime: prepared.metadata.mediaType, width: prepared.metadata.width, height: prepared.metadata.height });
    }
    const inventory = { page: async (cursor: string | null, limit: number) => { const start = cursor ? Number(cursor) : 0; const page = objects.slice(start, start + limit); const next = start + page.length < objects.length ? String(start + page.length) : null; return { objects: page, nextCursor: next }; }, open: async (object: BackupArtworkObject) => createReadStream(files.get(object.sha256)!) };
    const backup = path.join(root, "backup"); const restore = path.join(root, "restore"); const manifest = await createPilotStreamingBackup({ databaseDumpPath: dump, outputDirectory: backup, inventory, shardSize: 2 });
    expect(manifest.artwork.shards.map((item) => item.objectCount)).toEqual([2, 1]);
    await expect(verifyPilotStreamingBackup(backup)).resolves.toMatchObject({ databaseVerified: true, artworkVerified: 3 });
    await restorePilotStreamingBackup({ backupDirectory: backup, restoreDirectory: restore });
    expect(createHash("sha256").update(await readFile(path.join(restore, "database.dump"))).digest("hex")).toBe(manifest.database.sha256);
  });
});
