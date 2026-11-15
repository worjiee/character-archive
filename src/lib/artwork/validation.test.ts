import { createHash } from "node:crypto";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { ArtworkPreparationError } from "./optimizer";
import { detectArtworkMediaType, prepareArtwork, validateStoredArtwork } from "./validation";

async function webp(options: { lossless?: boolean; alpha?: number } = {}): Promise<Uint8Array> {
  const bytes = await sharp({
    create: {
      width: 4,
      height: 3,
      channels: 4,
      background: { r: 31, g: 93, b: 201, alpha: options.alpha ?? 1 },
    },
  }).webp({ lossless: options.lossless ?? false, quality: 80 }).toBuffer();
  return new Uint8Array(bytes);
}

async function animatedWebp(): Promise<Uint8Array> {
  const width = 2;
  const pageHeight = 2;
  const pages = 2;
  const pixels = Buffer.alloc(width * pageHeight * pages * 4);
  pixels.fill(255, 0, width * pageHeight * 4);
  pixels.fill(64, width * pageHeight * 4);
  const bytes = await sharp(pixels, {
    raw: { width, height: pageHeight * pages, channels: 4, pageHeight },
  }).webp({ lossless: true, loop: 0, delay: [100, 100] }).toBuffer();
  return new Uint8Array(bytes);
}

describe("artwork format validation", () => {
  it.each([
    ["lossy", { lossless: false }],
    ["lossless", { lossless: true }],
    ["alpha", { lossless: true, alpha: 0.4 }],
  ] as const)("preserves valid %s WebP bytes exactly", async (_label, options) => {
    const bytes = await webp(options);
    const prepared = await prepareArtwork(bytes, "image/webp");
    expect(prepared.bytes).toEqual(bytes);
    expect(prepared.metadata).toMatchObject({
      sha256: createHash("sha256").update(bytes).digest("hex"),
      mediaType: "image/webp",
      byteLength: bytes.byteLength,
      width: 4,
      height: 3,
    });
    expect(detectArtworkMediaType(bytes)).toBe("image/webp");
  });

  it("rejects corrupted WebP", async () => {
    const bytes = await webp({ lossless: true });
    const corrupted = bytes.slice(0, bytes.byteLength - 3);
    await expect(prepareArtwork(corrupted, "image/webp")).rejects.toMatchObject({ code: "WEBP_INVALID" });
  });

  it("rejects animated WebP", async () => {
    const bytes = await animatedWebp();
    await expect(prepareArtwork(bytes, "image/webp")).rejects.toMatchObject({ code: "WEBP_ANIMATED_UNSUPPORTED" });
  });

  it("rejects MIME mismatches and unsupported formats", async () => {
    const bytes = await webp();
    await expect(prepareArtwork(bytes, "image/png")).rejects.toMatchObject({ code: "ARTWORK_MIME_MISMATCH" });
    await expect(prepareArtwork(Uint8Array.of(255, 216, 255), "image/png")).rejects.toBeInstanceOf(ArtworkPreparationError);
  });

  it("rejects encoded artwork above the existing byte limit before decoding", async () => {
    const oversized = new Uint8Array(32 * 1024 * 1024 + 1);
    await expect(prepareArtwork(oversized, "image/webp")).rejects.toMatchObject({ code: "ARTWORK_TOO_LARGE", status: 413 });
  });

  it("rejects WebP above the existing decoded-pixel limit", async () => {
    const oversizedPixels = new Uint8Array(await sharp({
      create: { width: 4097, height: 4097, channels: 3, background: { r: 1, g: 2, b: 3 } },
    }).webp({ quality: 1 }).toBuffer());
    await expect(prepareArtwork(oversizedPixels, "image/webp")).rejects.toMatchObject({ code: "WEBP_INVALID" });
  });

  it("verifies stored WebP dimensions, digest, MIME, and byte length", async () => {
    const bytes = await webp({ lossless: true });
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    await expect(validateStoredArtwork(bytes, {
      sha256,
      mediaType: "image/webp",
      byteLength: bytes.byteLength,
      width: 4,
      height: 3,
    })).resolves.toBeUndefined();
    await expect(validateStoredArtwork(bytes, {
      sha256,
      mediaType: "image/webp",
      byteLength: bytes.byteLength,
      width: 5,
      height: 3,
    })).rejects.toMatchObject({ code: "ARTWORK_INVALID" });
  });
});
