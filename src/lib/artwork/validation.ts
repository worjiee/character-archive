import { createHash } from "node:crypto";
import sharp, { type Metadata } from "sharp";
import { ARTIFACT_LIMITS } from "../importers/artifacts/limits";
import { ArtworkPreparationError, prepareCanonicalLosslessArtwork, type PreparedCanonicalArtwork } from "./optimizer";
import type { ArtworkMediaType, ArtworkMetadata } from "./types";

const PNG_SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const RIFF_SIGNATURE = Uint8Array.of(82, 73, 70, 70);
const WEBP_FORM_TYPE = Uint8Array.of(87, 69, 66, 80);
const JPEG_SIGNATURE = Uint8Array.of(255, 216, 255);

export function artworkFileExtension(mediaType: ArtworkMediaType): "png" | "webp" | "jpg" {
  if (mediaType === "image/png") return "png";
  return mediaType === "image/webp" ? "webp" : "jpg";
}

export function isArtworkMediaType(value: unknown): value is ArtworkMediaType {
  return value === "image/png" || value === "image/webp" || value === "image/jpeg";
}

export function detectArtworkMediaType(bytes: Uint8Array): ArtworkMediaType {
  if (startsWith(bytes, PNG_SIGNATURE)) return "image/png";
  if (startsWith(bytes, RIFF_SIGNATURE) && startsWithAt(bytes, WEBP_FORM_TYPE, 8)) {
    if (bytes.byteLength < 12) throw invalid("WEBP_INVALID", "WebP container is truncated.");
    const declaredLength = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(4, true) + 8;
    if (declaredLength !== bytes.byteLength) {
      throw invalid("WEBP_INVALID", "WebP RIFF length does not match the file length.");
    }
    return "image/webp";
  }
  if (startsWith(bytes, JPEG_SIGNATURE)) return "image/jpeg";
  throw invalid("ARTWORK_UNSUPPORTED", "Artwork must be a PNG, WebP, or JPEG image.", 415);
}

export async function prepareArtwork(
  bytes: Uint8Array,
  claimedMediaType?: ArtworkMediaType,
): Promise<PreparedCanonicalArtwork> {
  assertEncodedByteLength(bytes);
  const detected = detectArtworkMediaType(bytes);
  if (claimedMediaType && detected !== claimedMediaType) {
    throw invalid("ARTWORK_MIME_MISMATCH", "Artwork MIME type does not match its bytes.");
  }
  if (detected === "image/png") return prepareCanonicalLosslessArtwork(bytes);
  return validateExactEncodedArtwork(bytes, detected);
}

export async function validateStoredArtwork(
  bytes: Uint8Array,
  expected: Pick<ArtworkMetadata, "sha256" | "mediaType" | "byteLength"> & Partial<Pick<ArtworkMetadata, "width" | "height">>,
): Promise<void> {
  assertEncodedByteLength(bytes);
  const detected = detectArtworkMediaType(bytes);
  if (detected !== expected.mediaType) {
    throw invalid("ARTWORK_MIME_MISMATCH", "Stored artwork MIME type does not match its bytes.");
  }
  if (bytes.byteLength !== expected.byteLength) {
    throw invalid("ARTWORK_INVALID", "Stored artwork byte length does not match its metadata.");
  }
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (digest !== expected.sha256) {
    throw invalid("ARTWORK_INVALID", "Stored artwork SHA-256 does not match its metadata.");
  }
  const decoded = await decodeArtwork(bytes, detected);
  if (
    (expected.width !== undefined && decoded.width !== expected.width)
    || (expected.height !== undefined && decoded.height !== expected.height)
  ) {
    throw invalid("ARTWORK_INVALID", "Stored artwork dimensions do not match its metadata.");
  }
}

async function validateExactEncodedArtwork(
  bytes: Uint8Array,
  mediaType: Exclude<ArtworkMediaType, "image/png">,
): Promise<PreparedCanonicalArtwork> {
  const metadata = await decodeArtwork(bytes, mediaType);
  const exactBytes = new Uint8Array(bytes);
  return {
    bytes: exactBytes,
    metadata: {
      sha256: createHash("sha256").update(exactBytes).digest("hex"),
      mediaType,
      byteLength: exactBytes.byteLength,
      width: metadata.width,
      height: metadata.height,
    },
  };
}

async function decodeArtwork(bytes: Uint8Array, expectedMediaType: ArtworkMediaType): Promise<{ width: number; height: number }> {
  let metadata: Metadata;
  try {
    const decoder = sharp(Buffer.from(bytes), {
      animated: true,
      failOn: "error",
      limitInputPixels: ARTIFACT_LIMITS.artworkMaxPixels,
      sequentialRead: true,
    });
    metadata = await decoder.metadata();
    const expectedFormat = expectedMediaType === "image/png"
      ? "png"
      : expectedMediaType === "image/webp" ? "webp" : "jpeg";
    if (metadata.format !== expectedFormat || !metadata.width || !metadata.height) {
      throw new Error("invalid artwork metadata");
    }
    if (expectedMediaType === "image/webp" && (metadata.pages ?? 1) !== 1) {
      throw invalid("WEBP_ANIMATED_UNSUPPORTED", "Animated WebP artwork is not supported.");
    }
    const invalidCode = expectedMediaType === "image/png"
      ? "PNG_INVALID"
      : expectedMediaType === "image/webp" ? "WEBP_INVALID" : "JPEG_INVALID";
    assertDimensions(metadata.width, metadata.height, invalidCode);
    const decoded = await decoder.clone().raw().toBuffer({ resolveWithObject: true });
    if (decoded.info.width !== metadata.width || decoded.info.height !== metadata.height) {
      throw new Error("decoded artwork dimensions changed");
    }
  } catch (error) {
    if (error instanceof ArtworkPreparationError) throw error;
    const label = expectedMediaType === "image/png" ? "PNG" : expectedMediaType === "image/webp" ? "WebP" : "JPEG";
    throw invalid(`${label.toUpperCase()}_INVALID`, `Failed to decode ${label} image data.`);
  }
  return { width: metadata.width!, height: metadata.height! };
}

function assertEncodedByteLength(bytes: Uint8Array): void {
  if (bytes.byteLength <= 0 || bytes.byteLength > ARTIFACT_LIMITS.artworkBytes) {
    throw invalid("ARTWORK_TOO_LARGE", "Artwork exceeds the supported file-size limit.", 413);
  }
}

function assertDimensions(width: number, height: number, code: string): void {
  if (
    !Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0
    || width > ARTIFACT_LIMITS.artworkDimension || height > ARTIFACT_LIMITS.artworkDimension
    || width * height > ARTIFACT_LIMITS.artworkMaxPixels
  ) {
    throw invalid(code, "Artwork dimensions are outside the supported bounds.");
  }
}

function startsWith(value: Uint8Array, prefix: Uint8Array): boolean {
  return startsWithAt(value, prefix, 0);
}

function startsWithAt(value: Uint8Array, prefix: Uint8Array, offset: number): boolean {
  return value.byteLength >= offset + prefix.byteLength
    && prefix.every((byte, index) => value[offset + index] === byte);
}

function invalid(code: string, message: string, status = 422): ArtworkPreparationError {
  return new ArtworkPreparationError(code, message, status);
}
