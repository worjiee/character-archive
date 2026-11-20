import { describe, expect, it } from "vitest";
import { createImportPreviewSnapshot, ImportPreviewSnapshotError, restoreImportPreviewSnapshot } from "./preview-snapshot";
import type { PendingArtworkBinding } from "../artwork/types";
import type { NormalizedCharacter } from "./types";

const pngBinding: PendingArtworkBinding = {
  sha256: "a".repeat(64),
  mediaType: "image/png",
  byteLength: 42,
  width: 10,
  height: 20,
  pendingKey: "pending-artwork/1788224400000/aaaaaaaaaaaaaaaaaaaaaaaa/00000000-0000-4000-8000-000000000000.png",
  expiresAt: "2026-09-01T01:00:00.000Z",
};

const webpBinding: PendingArtworkBinding = {
  ...pngBinding,
  sha256: "b".repeat(64),
  mediaType: "image/webp",
  byteLength: 84,
  pendingKey: "pending-artwork/1788224400000/bbbbbbbbbbbbbbbbbbbbbbbb/00000000-0000-4000-8000-000000000001.webp",
};

const jpegBinding: PendingArtworkBinding = {
  ...pngBinding,
  sha256: "c".repeat(64),
  mediaType: "image/jpeg",
  byteLength: 96,
  pendingKey: "pending-artwork/1788224400000/cccccccccccccccccccccccc/00000000-0000-4000-8000-000000000002.jpg",
};

describe("immutable artwork preview snapshot", () => {
  it("round-trips PNG artwork metadata without changing existing behavior", () => {
    const snapshot = createImportPreviewSnapshot(character(), pngBinding);
    expect(snapshot).toMatchObject({ version: 2, artwork: pngBinding });
    expect(JSON.stringify(snapshot)).not.toContain("filesystem");
    expect(restoreImportPreviewSnapshot(snapshot).artwork).toEqual(pngBinding);
  });

  it("round-trips WebP pending artwork with its digest, dimensions, and byte length", () => {
    const snapshot = createImportPreviewSnapshot(character(), webpBinding);
    expect(restoreImportPreviewSnapshot(snapshot).artwork).toEqual(webpBinding);
  });

  it("round-trips JPEG pending artwork using the canonical jpg extension", () => {
    const snapshot = createImportPreviewSnapshot(character(), jpegBinding);
    expect(restoreImportPreviewSnapshot(snapshot).artwork).toEqual(jpegBinding);
  });

  it.each([
    ["image/png", webpBinding.pendingKey],
    ["image/webp", pngBinding.pendingKey],
    ["image/jpeg", webpBinding.pendingKey],
  ] as const)("rejects a %s binding whose pending key has the wrong extension", (mediaType, pendingKey) => {
    const snapshot = createImportPreviewSnapshot(character(), { ...pngBinding, mediaType, pendingKey });
    expect(() => restoreImportPreviewSnapshot(snapshot)).toThrow(ImportPreviewSnapshotError);
  });

  it("rejects a client-shaped replacement binding with an invalid digest", () => {
    const snapshot = createImportPreviewSnapshot(character(), pngBinding) as unknown as { artwork: { sha256: string } };
    snapshot.artwork.sha256 = "digest-b";
    expect(() => restoreImportPreviewSnapshot(snapshot)).toThrow(ImportPreviewSnapshotError);
  });

  it.each([
    { field: "mediaType", value: "image/gif" },
    { field: "byteLength", value: 0 },
    { field: "byteLength", value: 32 * 1024 * 1024 + 1 },
    { field: "width", value: 16_385 },
    { field: "height", value: 0 },
    { field: "expiresAt", value: "not-a-date" },
    { field: "expiresAt", value: "2026-09-01T02:00:00.000Z" },
    { field: "pendingKey", value: "pending-artwork/invalid.webp" },
  ])("rejects malformed or unsupported artwork metadata: $field", ({ field, value }) => {
    const snapshot = createImportPreviewSnapshot(character(), webpBinding) as unknown as {
      artwork: Record<string, unknown>;
    };
    snapshot.artwork[field] = value;
    expect(() => restoreImportPreviewSnapshot(snapshot)).toThrow(ImportPreviewSnapshotError);
  });

  it("rejects artwork whose decoded-pixel metadata exceeds the supported limit", () => {
    const snapshot = createImportPreviewSnapshot(character(), {
      ...webpBinding,
      width: 8_192,
      height: 8_192,
    });
    expect(() => restoreImportPreviewSnapshot(snapshot)).toThrow(ImportPreviewSnapshotError);
  });

  it("keeps version-one URL-only previews readable", () => {
    const current = createImportPreviewSnapshot(character());
    const legacy = { schema: current.schema, version: 1, character: current.character };
    expect(restoreImportPreviewSnapshot(legacy)).toMatchObject({ artwork: null, character: { avatarUrl: "https://images.example/source.png" } });
  });
});

function character(): NormalizedCharacter {
  return {
    externalId: "d7745ac8-8b75-48ec-aaf9-5699ad547cd7",
    platform: "JANITOR_AI",
    sourceUrl: "https://janitorai.com/characters/d7745ac8-8b75-48ec-aaf9-5699ad547cd7",
    name: "Artwork fixture",
    description: null,
    personality: null,
    scenario: null,
    exampleDialogs: null,
    avatarUrl: "https://images.example/source.png",
    creator: { externalId: null, name: "Creator" },
    greetings: [],
    tags: [],
    lorebookReferences: [],
    sourceCreatedAt: null,
    sourceUpdatedAt: null,
    rawData: { excluded: true },
  };
}
