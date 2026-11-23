import { Buffer } from "node:buffer";
import { canonicalJson } from "./canonical";
import {
  MIGRATION_LIMITS,
  MIGRATION_PROTOCOL_VERSION,
  MIGRATION_SOURCE_CONTRACT,
  MIGRATION_SOURCE_CONTRACT_VERSION,
  type BatchManifestV1,
} from "./types";

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,95}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const TOP_LEVEL_KEYS = ["artwork", "clientBatchId", "cursor", "payload", "protocolVersion", "records", "sequence", "sessionId", "sourceContract", "sourceContractVersion"];

export class MigrationProtocolValidationError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "MigrationProtocolValidationError";
  }
}
export function validateBatchManifest(input: unknown): BatchManifestV1 {
  if (!isObject(input)) fail("MIGRATION_MANIFEST_INVALID");
  assertExactKeys(input, TOP_LEVEL_KEYS);
  if (Buffer.byteLength(canonicalJson(input), "utf8") > MIGRATION_LIMITS.manifestBytes) fail("MIGRATION_MANIFEST_TOO_LARGE");
  if (input.protocolVersion !== MIGRATION_PROTOCOL_VERSION) fail("MIGRATION_PROTOCOL_VERSION_UNSUPPORTED");
  if (input.sourceContract !== MIGRATION_SOURCE_CONTRACT || input.sourceContractVersion !== MIGRATION_SOURCE_CONTRACT_VERSION) {
    fail("MIGRATION_SOURCE_CONTRACT_UNSUPPORTED");
  }
  const sessionId = requiredId(input.sessionId, "MIGRATION_SESSION_ID_INVALID");
  const clientBatchId = requiredId(input.clientBatchId, "MIGRATION_BATCH_ID_INVALID");
  const sequence = safeInteger(input.sequence, 0, Number.MAX_SAFE_INTEGER, "MIGRATION_BATCH_SEQUENCE_INVALID");

  if (!isObject(input.cursor)) fail("MIGRATION_CURSOR_INVALID");
  assertExactKeys(input.cursor, ["endInclusive", "startExclusive"]);
  const startExclusive = input.cursor.startExclusive === null ? null : boundedString(input.cursor.startExclusive, 1, 512, "MIGRATION_CURSOR_INVALID");
  const endInclusive = boundedString(input.cursor.endInclusive, 1, 512, "MIGRATION_CURSOR_INVALID");
  if (startExclusive !== null && startExclusive === endInclusive) fail("MIGRATION_CURSOR_INVALID");

  if (!isObject(input.records)) fail("MIGRATION_RECORD_COUNTS_INVALID");
  assertExactKeys(input.records, ["characterLorebookLinks", "characters", "exportSkipped", "lorebooks", "total"]);
  const characters = count(input.records.characters);
  const lorebooks = count(input.records.lorebooks);
  const characterLorebookLinks = count(input.records.characterLorebookLinks);
  const exportSkipped = count(input.records.exportSkipped);
  const total = count(input.records.total);
  if (characters + lorebooks + characterLorebookLinks + exportSkipped !== total || total < 1 || total > MIGRATION_LIMITS.batchRecords) {
    fail("MIGRATION_RECORD_COUNTS_INVALID");
  }

  if (!isObject(input.payload)) fail("MIGRATION_PAYLOAD_INVALID");
  assertExactKeys(input.payload, ["byteLength", "sha256"]);
  const payloadSha256 = digest(input.payload.sha256, "MIGRATION_PAYLOAD_DIGEST_INVALID");
  const payloadByteLength = safeInteger(input.payload.byteLength, 1, MIGRATION_LIMITS.batchBytes, "MIGRATION_PAYLOAD_SIZE_INVALID");

  if (!isObject(input.artwork)) fail("MIGRATION_ARTWORK_MANIFEST_INVALID");
  assertExactKeys(input.artwork, ["byteLength", "manifestSha256", "objectCount"]);
  const objectCount = safeInteger(input.artwork.objectCount, 0, MIGRATION_LIMITS.batchRecords, "MIGRATION_ARTWORK_COUNT_INVALID");
  const artworkByteLength = safeInteger(input.artwork.byteLength, 0, MIGRATION_LIMITS.batchBytes, "MIGRATION_ARTWORK_SIZE_INVALID");
  const manifestSha256 = digest(input.artwork.manifestSha256, "MIGRATION_ARTWORK_DIGEST_INVALID");
  if (objectCount === 0 && artworkByteLength !== 0) fail("MIGRATION_ARTWORK_MANIFEST_INVALID");
  if (payloadByteLength + artworkByteLength > MIGRATION_LIMITS.batchBytes) fail("MIGRATION_BATCH_TOO_LARGE");

  return {
    protocolVersion: MIGRATION_PROTOCOL_VERSION,
    sourceContract: MIGRATION_SOURCE_CONTRACT,
    sourceContractVersion: MIGRATION_SOURCE_CONTRACT_VERSION,
    sessionId,
    clientBatchId,
    sequence,
    cursor: { startExclusive, endInclusive },
    records: { characters, lorebooks, characterLorebookLinks, exportSkipped, total },
    payload: { sha256: payloadSha256, byteLength: payloadByteLength },
    artwork: { objectCount, byteLength: artworkByteLength, manifestSha256 },
  };
}
function assertExactKeys(value: Record<string, unknown>, expected: string[]): void {
  const actual = Object.keys(value).sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) fail("MIGRATION_MANIFEST_FIELDS_INVALID");
}
function count(value: unknown): number {
  return safeInteger(value, 0, MIGRATION_LIMITS.batchRecords, "MIGRATION_RECORD_COUNTS_INVALID");
}
function digest(value: unknown, code: string): string {
  if (typeof value !== "string" || !SHA256_PATTERN.test(value)) fail(code);
  return value;
}
function requiredId(value: unknown, code: string): string {
  if (typeof value !== "string" || !ID_PATTERN.test(value)) fail(code);
  return value;
}
function boundedString(value: unknown, minimum: number, maximum: number, code: string): string {
  if (typeof value !== "string" || value.length < minimum || value.length > maximum || value.includes("\0")) fail(code);
  return value;
}
function safeInteger(value: unknown, minimum: number, maximum: number, code: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum || (value as number) > maximum) fail(code);
  return value as number;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function fail(code: string): never {
  throw new MigrationProtocolValidationError(code);
}
