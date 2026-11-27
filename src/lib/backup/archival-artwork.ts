import { createHash } from "node:crypto";
import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import sharp from "sharp";
import { ARTIFACT_LIMITS } from "../importers/artifacts/limits";
import { detectArtworkMediaType, validateStoredArtwork } from "../artwork/validation";
import type { ArtworkMetadata } from "../artwork/types";

export const ARCHIVAL_MAX_PIXELS = 17_469_440;
export const ARCHIVAL_INVENTORY_DIGEST = "62f6f2c18af0f6d06cd0d462f3bd872a9c96bec48c6db18d49cc228ec67aca08";
const APPROVED = new Map([
  ["0350ccc58c2bee98e2b5c511d02f47c0056b4398fd5052e4b82c8169e99574eb", { width: 3412, height: 5120, byteLength: 5_491_222 }],
  ["f2eb8c74966e5c707861f442b5a37158c3b3fcd0b2616a8615a0bd548bde9728", { width: 3372, height: 5120, byteLength: 8_776_915 }],
]);
type Asset = ArtworkMetadata & { storageKey: string };
export interface ArchivalWarning { code: "APPROVED_LEGACY_PIXEL_EXCEPTION"; sha256: string; width: number; height: number; pixels: number; ingestionEligible: false }
const invalid = () => new Error("ARCHIVAL_ARTWORK_INVALID");

/** Bounded full decode only. No re-encoding, metadata rewriting, or upload eligibility. */
export async function inspectArchivalPng(bytes: Uint8Array, expected: { width: number; height: number }): Promise<void> {
  if (!bytes.length || bytes.length > ARTIFACT_LIMITS.artworkBytes || detectArtworkMediaType(bytes) !== "image/png" || !Number.isSafeInteger(expected.width) || !Number.isSafeInteger(expected.height) || expected.width < 1 || expected.height < 1 || expected.width > ARTIFACT_LIMITS.artworkDimension || expected.height > ARTIFACT_LIMITS.artworkDimension || expected.width * expected.height > ARCHIVAL_MAX_PIXELS) throw invalid();
  try {
    const decoder = sharp(Buffer.from(bytes), { animated: false, failOn: "warning", limitInputPixels: ARCHIVAL_MAX_PIXELS, sequentialRead: true }).timeout({ seconds: 30 });
    const metadata = await decoder.metadata();
    if (metadata.format !== "png" || metadata.width !== expected.width || metadata.height !== expected.height || (metadata.pages ?? 1) !== 1) throw invalid();
    // Force a fixed 8-bit RGBA output; discard streamed pixels rather than retaining a raw image.
    let decodedBytes = 0; const maximum = expected.width * expected.height * 4;
    await pipeline(decoder.clone().toColourspace("srgb").ensureAlpha().raw({ depth: "uchar" }), new Writable({ write(chunk: Buffer, _enc, callback) { decodedBytes += chunk.length; callback(decodedBytes > maximum ? invalid() : null); } }));
    if (decodedBytes !== maximum) throw invalid();
  } catch { throw invalid(); }
}

export async function validateArchivalArtwork(bytes: Uint8Array, asset: Asset, inventory: { digest: string; objects: Asset[] }): Promise<ArchivalWarning | null> {
  if (asset.width * asset.height <= ARTIFACT_LIMITS.artworkMaxPixels) { await validateStoredArtwork(bytes, asset); return null; }
  const approved = APPROVED.get(asset.sha256); const pinned = inventory.objects.find(a => a.sha256 === asset.sha256);
  if (inventory.digest !== ARCHIVAL_INVENTORY_DIGEST || !approved || !pinned || asset.mediaType !== "image/png" || asset.storageKey !== `artwork/sha256/${asset.sha256}.png` || ["width", "height", "byteLength", "mediaType", "storageKey"].some(k => asset[k as keyof Asset] !== pinned[k as keyof Asset]) || asset.width !== approved.width || asset.height !== approved.height || asset.byteLength !== approved.byteLength || bytes.length !== asset.byteLength || bytes.length > ARTIFACT_LIMITS.artworkBytes || createHash("sha256").update(bytes).digest("hex") !== asset.sha256 || detectArtworkMediaType(bytes) !== asset.mediaType) throw invalid();
  await inspectArchivalPng(bytes, asset);
  return { code: "APPROVED_LEGACY_PIXEL_EXCEPTION", sha256: asset.sha256, width: asset.width, height: asset.height, pixels: asset.width * asset.height, ingestionEligible: false };
}
