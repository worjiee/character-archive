import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { artworkFileExtension, detectArtworkMediaType } from "../../artwork/validation";
import { ARTIFACT_LIMITS } from "../artifacts/limits";
import type { NormalizedArtworkRecord } from "./types";

export class ArtworkRootError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArtworkRootError";
  }
}

export async function resolveArtworkRoot(root: string): Promise<string> {
  const resolved = await realpath(path.resolve(root));
  const details = await stat(resolved);
  if (!details.isDirectory()) throw new ArtworkRootError("The configured avatars path is not a directory.");
  return resolved;
}

export function validateAvatarRelativePath(value: string | null): string | null {
  if (!value || value.length > 1_024 || value.includes("\0") || value.includes("\\")) return null;
  if (value.startsWith("/") || path.posix.isAbsolute(value) || path.win32.isAbsolute(value) || /^[A-Za-z]:/u.test(value)) return null;
  const parts = value.split("/");
  if (parts.length !== 2 || parts.some((part) => !part || part === "." || part === "..")) return null;
  if (!/\.(?:png|webp|jpe?g)$/iu.test(parts[1])) return null;
  return value;
}

export function uncheckedArtwork(
  sourceAvatar: string | null,
  sourceRawAvatar: string | null,
  relativePath: string | null,
): NormalizedArtworkRecord {
  return {
    sourceAvatar,
    sourceRawAvatar,
    relativePath,
    state: relativePath ? "NOT_CHECKED" : "INVALID_PATH",
    sourceSha256: null,
    detectedMediaType: null,
    canonicalExtension: null,
    byteLength: null,
    width: null,
    height: null,
    errorCode: relativePath ? null : "ARTWORK_PATH_INVALID",
    warningCode: null,
  };
}

export async function inspectArtwork(
  artworkRoot: string,
  sourceAvatar: string | null,
  sourceRawAvatar: string | null,
  relativePath: string | null,
): Promise<NormalizedArtworkRecord> {
  const safePath = validateAvatarRelativePath(relativePath);
  if (!safePath) return uncheckedArtwork(sourceAvatar, sourceRawAvatar, null);

  const candidate = path.resolve(artworkRoot, ...safePath.split("/"));
  if (!isWithin(artworkRoot, candidate)) return invalid(sourceAvatar, sourceRawAvatar, safePath, "INVALID_PATH", "ARTWORK_PATH_INVALID");

  let canonicalPath: string;
  let details;
  try {
    canonicalPath = await realpath(candidate);
    if (!isWithin(artworkRoot, canonicalPath)) {
      return invalid(sourceAvatar, sourceRawAvatar, safePath, "INVALID_PATH", "ARTWORK_PATH_ESCAPE");
    }
    details = await stat(canonicalPath);
  } catch (error) {
    if (isMissing(error)) return invalid(sourceAvatar, sourceRawAvatar, safePath, "MISSING", "ARTWORK_MISSING");
    return invalid(sourceAvatar, sourceRawAvatar, safePath, "INVALID_IMAGE", "ARTWORK_READ_FAILED");
  }

  if (!details.isFile()) return invalid(sourceAvatar, sourceRawAvatar, safePath, "INVALID_IMAGE", "ARTWORK_NOT_FILE");
  if (details.size <= 0 || details.size > ARTIFACT_LIMITS.artworkBytes) {
    return invalid(sourceAvatar, sourceRawAvatar, safePath, "INVALID_IMAGE", "ARTWORK_SIZE_INVALID");
  }

  try {
    const bytes = new Uint8Array(await readFile(canonicalPath));
    const detectedMediaType = detectArtworkMediaType(bytes);
    const canonicalExtension = artworkFileExtension(detectedMediaType);
    const sourceExtension = path.extname(safePath).toLowerCase();
    const sourceExtensionMatches = sourceExtension === `.${canonicalExtension}`
      || (detectedMediaType === "image/jpeg" && sourceExtension === ".jpeg");
    const decoder = sharp(Buffer.from(bytes), {
      animated: true,
      failOn: "error",
      limitInputPixels: ARTIFACT_LIMITS.artworkMaxPixels,
      sequentialRead: true,
    });
    const metadata = await decoder.metadata();
    const expectedFormat = detectedMediaType === "image/png"
      ? "png"
      : detectedMediaType === "image/webp" ? "webp" : "jpeg";
    if (metadata.format !== expectedFormat || !metadata.width || !metadata.height) throw new Error("invalid metadata");
    if (detectedMediaType === "image/webp" && (metadata.pages ?? 1) !== 1) {
      return invalid(sourceAvatar, sourceRawAvatar, safePath, "INVALID_IMAGE", "WEBP_ANIMATED_UNSUPPORTED");
    }
    if (
      metadata.width > ARTIFACT_LIMITS.artworkDimension
      || metadata.height > ARTIFACT_LIMITS.artworkDimension
      || metadata.width * metadata.height > ARTIFACT_LIMITS.artworkMaxPixels
    ) {
      return invalid(sourceAvatar, sourceRawAvatar, safePath, "INVALID_IMAGE", "ARTWORK_DIMENSIONS_INVALID");
    }
    const decoded = await decoder.clone().raw().toBuffer({ resolveWithObject: true });
    if (decoded.info.width !== metadata.width || decoded.info.height !== metadata.height) throw new Error("decode mismatch");
    return {
      sourceAvatar,
      sourceRawAvatar,
      relativePath: safePath,
      state: "VALID",
      sourceSha256: createHash("sha256").update(bytes).digest("hex"),
      detectedMediaType,
      canonicalExtension,
      byteLength: bytes.byteLength,
      width: metadata.width,
      height: metadata.height,
      errorCode: null,
      warningCode: sourceExtensionMatches ? null : "ARTWORK_SOURCE_EXTENSION_MISMATCH",
    };
  } catch {
    return invalid(sourceAvatar, sourceRawAvatar, safePath, "INVALID_IMAGE", "ARTWORK_DECODE_FAILED");
  }
}

function invalid(
  sourceAvatar: string | null,
  sourceRawAvatar: string | null,
  relativePath: string | null,
  state: "MISSING" | "INVALID_PATH" | "INVALID_IMAGE",
  errorCode: string,
): NormalizedArtworkRecord {
  return {
    sourceAvatar,
    sourceRawAvatar,
    relativePath,
    state,
    sourceSha256: null,
    detectedMediaType: null,
    canonicalExtension: null,
    byteLength: null,
    width: null,
    height: null,
    errorCode,
    warningCode: null,
  };
}

function isWithin(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative !== "" && !relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative);
}

function isMissing(error: unknown): boolean {
  return !!error && typeof error === "object" && "code" in error && (error as { code?: string }).code === "ENOENT";
}
