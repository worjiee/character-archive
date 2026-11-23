import { describe, expect, it } from "vitest";
import { validateBatchManifest } from "./validation";

describe("migration batch manifest validation", () => {
  it("accepts the versioned V1 control manifest", () => {
    expect(validateBatchManifest(manifest())).toMatchObject({
      protocolVersion: 1,
      sourceContract: "JANITOR_AI_SQLITE_CONTRACT",
      records: { total: 4 },
    });
  });

  it("rejects unsupported versions and undeclared fields", () => {
    expect(() => validateBatchManifest({ ...manifest(), protocolVersion: 2 })).toThrow("MIGRATION_PROTOCOL_VERSION_UNSUPPORTED");
    expect(() => validateBatchManifest({ ...manifest(), creativeContent: "must not be here" })).toThrow("MIGRATION_MANIFEST_FIELDS_INVALID");
  });

  it("rejects oversized manifests before processing their fields", () => {
    const value = manifest();
    value.cursor.endInclusive = "x".repeat(129 * 1024);
    expect(() => validateBatchManifest(value)).toThrow("MIGRATION_MANIFEST_TOO_LARGE");
  });

  it("rejects inconsistent counts and oversized batches", () => {
    const badCounts = manifest();
    badCounts.records.total = 3;
    expect(() => validateBatchManifest(badCounts)).toThrow("MIGRATION_RECORD_COUNTS_INVALID");
    const tooLarge = manifest();
    tooLarge.payload.byteLength = 1024 * 1024 * 1024;
    expect(() => validateBatchManifest(tooLarge)).toThrow("MIGRATION_BATCH_TOO_LARGE");
  });
});

export function manifest() {
  return {
    protocolVersion: 1,
    sourceContract: "JANITOR_AI_SQLITE_CONTRACT",
    sourceContractVersion: 1,
    sessionId: "session-00000001",
    clientBatchId: "batch-00000001",
    sequence: 0,
    cursor: { startExclusive: null as string | null, endInclusive: "character:0004" },
    records: { characters: 2, lorebooks: 1, characterLorebookLinks: 1, exportSkipped: 0, total: 4 },
    payload: { sha256: "a".repeat(64), byteLength: 2048 },
    artwork: { objectCount: 2, byteLength: 4096, manifestSha256: "b".repeat(64) },
  };
}
