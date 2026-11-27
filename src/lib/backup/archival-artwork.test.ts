import { createHash } from "node:crypto";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { ARTIFACT_LIMITS } from "../importers/artifacts/limits";
import { prepareArtwork } from "../artwork/validation";
import { ARCHIVAL_INVENTORY_DIGEST, ARCHIVAL_MAX_PIXELS, inspectArchivalPng, validateArchivalArtwork } from "./archival-artwork";

describe("inventory-pinned archival artwork", () => {
  it.each([[3412, 5120], [3372, 5120]])("fully decodes %i x %i within the archival budget while normal ingestion rejects it", async (width, height) => {
    const bytes = await sharp({ create: { width, height, channels: 4, background: "red" } }).png().toBuffer();
    await expect(inspectArchivalPng(bytes, { width, height })).resolves.toBeUndefined();
    await expect(prepareArtwork(bytes)).rejects.toThrow();
    expect(ARTIFACT_LIMITS.artworkMaxPixels).toBe(16_777_216); expect(ARCHIVAL_MAX_PIXELS).toBe(17_469_440);
  });
  it("rejects unexpected dimensions, corruption, truncation, encoded oversize, and excessive decoded size", async () => {
    const bytes = await sharp({ create: { width: 4, height: 4, channels: 4, background: "blue" } }).png().toBuffer();
    await expect(inspectArchivalPng(bytes, { width: 3, height: 4 })).rejects.toThrow();
    await expect(inspectArchivalPng(bytes.subarray(0, 40), { width: 4, height: 4 })).rejects.toThrow();
    const corrupted = Buffer.from(bytes); corrupted.fill(255, 40, 48);
    await expect(inspectArchivalPng(corrupted, { width: 4, height: 4 })).rejects.toThrow();
    await expect(inspectArchivalPng(Buffer.alloc(ARTIFACT_LIMITS.artworkBytes + 1), { width: 4, height: 4 })).rejects.toThrow();
    await expect(inspectArchivalPng(bytes, { width: 3413, height: 5120 })).rejects.toThrow();
  });
  it("rejects unapproved hashes, missing inventory, metadata changes, and hash mismatch", async () => {
    const bytes = Buffer.from("synthetic-not-png");
    const digest = "0350ccc58c2bee98e2b5c511d02f47c0056b4398fd5052e4b82c8169e99574eb";
    const asset = { sha256: digest, storageKey: `artwork/sha256/${digest}.png`, mediaType: "image/png" as const, width: 3412, height: 5120, byteLength: 5_491_222 };
    const inventory = { digest: ARCHIVAL_INVENTORY_DIGEST, objects: [asset] };
    await expect(validateArchivalArtwork(bytes, asset, inventory)).rejects.toThrow();
    await expect(validateArchivalArtwork(bytes, asset, { ...inventory, objects: [] })).rejects.toThrow();
    await expect(validateArchivalArtwork(bytes, { ...asset, width: 3411 }, inventory)).rejects.toThrow();
    const otherSha = createHash("sha256").update(bytes).digest("hex"); const other = { ...asset, sha256: otherSha, storageKey: `artwork/sha256/${otherSha}.png` };
    await expect(validateArchivalArtwork(bytes, other, { ...inventory, objects: [other] })).rejects.toThrow();
    await expect(validateArchivalArtwork(bytes, asset, { ...inventory, digest: "0".repeat(64) })).rejects.toThrow();
  });
});
