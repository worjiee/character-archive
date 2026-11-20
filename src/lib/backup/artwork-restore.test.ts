import { createHash } from "node:crypto";
import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";
import { restoreArtworkObject, type ArtworkRestoreOperations } from "./artwork-restore";

async function fixture() {
  const bytes = new Uint8Array(await sharp({
    create: { width: 2, height: 2, channels: 4, background: { r: 5, g: 15, b: 25, alpha: 0.5 } },
  }).webp({ lossless: true }).toBuffer());
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return {
    bytes,
    object: {
      sha256,
      storageKey: `artwork/sha256/${sha256}.webp`,
      fileName: `artwork/${sha256}.webp`,
      bytes: bytes.byteLength,
      mime: "image/webp" as const,
      width: 2,
      height: 2,
    },
  };
}

async function jpegFixture() {
  const bytes = new Uint8Array(await sharp({
    create: { width: 3, height: 2, channels: 3, background: { r: 30, g: 20, b: 10 } },
  }).jpeg({ progressive: true }).toBuffer());
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return {
    bytes,
    object: {
      sha256,
      storageKey: `artwork/sha256/${sha256}.jpg`,
      fileName: `artwork/${sha256}.jpg`,
      bytes: bytes.byteLength,
      mime: "image/jpeg" as const,
      width: 3,
      height: 2,
    },
  };
}

describe("backup artwork restoration", () => {
  it("creates a missing validated object without overwrite", async () => {
    const { bytes, object } = await fixture();
    const operations: ArtworkRestoreOperations = { create: vi.fn(async (): Promise<"created"> => "created"), read: vi.fn() };
    await expect(restoreArtworkObject(object, bytes, operations)).resolves.toBe("created");
    expect(operations.create).toHaveBeenCalledWith(object.storageKey, bytes, "image/webp");
    expect(operations.read).not.toHaveBeenCalled();
  });

  it("reuses an exact existing object after authoritative verification", async () => {
    const { bytes, object } = await fixture();
    const operations: ArtworkRestoreOperations = {
      create: vi.fn(async (): Promise<"exists"> => "exists"),
      read: vi.fn(async () => bytes.slice()),
    };
    await expect(restoreArtworkObject(object, bytes, operations)).resolves.toBe("reused");
  });

  it("rejects an existing-object integrity conflict", async () => {
    const { bytes, object } = await fixture();
    const conflicting = bytes.slice();
    conflicting[conflicting.length - 1] ^= 0xff;
    const operations: ArtworkRestoreOperations = {
      create: vi.fn(async (): Promise<"exists"> => "exists"),
      read: vi.fn(async () => conflicting),
    };
    await expect(restoreArtworkObject(object, bytes, operations)).rejects.toThrow();
  });

  it("restores preserved JPEG bytes using the canonical key and MIME", async () => {
    const { bytes, object } = await jpegFixture();
    const operations: ArtworkRestoreOperations = { create: vi.fn(async (): Promise<"created"> => "created"), read: vi.fn() };
    await expect(restoreArtworkObject(object, bytes, operations)).resolves.toBe("created");
    expect(operations.create).toHaveBeenCalledWith(object.storageKey, bytes, "image/jpeg");
  });
});
