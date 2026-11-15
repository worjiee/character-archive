import type { BackupArtworkObject } from "./types";
import { validateStoredArtwork } from "../artwork/validation";

export interface ArtworkRestoreOperations {
  create(storageKey: string, bytes: Uint8Array, mediaType: BackupArtworkObject["mime"]): Promise<"created" | "exists">;
  read(storageKey: string): Promise<Uint8Array | null>;
}

export async function restoreArtworkObject(
  object: BackupArtworkObject,
  bytes: Uint8Array,
  operations: ArtworkRestoreOperations,
): Promise<"created" | "reused"> {
  await validateStoredArtwork(bytes, {
    sha256: object.sha256.toLowerCase(),
    mediaType: object.mime,
    byteLength: object.bytes,
    width: object.width,
    height: object.height,
  });
  if (await operations.create(object.storageKey, bytes, object.mime) === "created") return "created";
  const existing = await operations.read(object.storageKey);
  if (!existing) throw new Error(`Existing artwork ${object.storageKey} could not be verified.`);
  await validateStoredArtwork(existing, {
    sha256: object.sha256.toLowerCase(),
    mediaType: object.mime,
    byteLength: object.bytes,
    width: object.width,
    height: object.height,
  });
  if (!Buffer.from(existing).equals(Buffer.from(bytes))) {
    throw new Error(`Existing artwork ${object.storageKey} conflicts with the backup.`);
  }
  return "reused";
}
