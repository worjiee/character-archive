import { createHash } from "node:crypto";
import { normalizeJanitorCharacter } from "../janitor/normalize";
import { canonicalJanitorCharacterUrl } from "../janitor/parse-url";
import type { JanitorScript, JanitorTag } from "../janitor/types";
import { normalizeStrictUuid } from "../source-identifiers";
import { normalizeSourceProse } from "../../source-prose";
import type { IssueCollector } from "./issues";
import type {
  NormalizedCharacterOutput,
  NormalizedGreetingRecord,
  NormalizedLorebookOutput,
  NormalizedTagRecord,
  SqlitePrimitive,
  SqliteRow,
} from "./types";

const SUPPORTED_EXPORT_VERSION = 1;
const MIB = 1024 * 1024;
const MAX_CHARACTER_FIELD_BYTES = 2 * MIB;
const MAX_JSON_FIELD_BYTES = 2 * MIB;
const MAX_LOREBOOK_SCRIPT_BYTES = 32 * MIB;
const MAX_GREETINGS = 100;
const MAX_TAGS = 500;
const MAX_CUSTOM_TAGS = 200;
const MAX_CUSTOM_TAG_BYTES = 128;

export function normalizeCharacterRow(
  row: SqliteRow,
  issues: IssueCollector,
  artwork: NormalizedCharacterOutput["artwork"],
): NormalizedCharacterOutput | null {
  const rawId = stringValue(row.id);
  const externalId = rawId ? normalizeStrictUuid(rawId) : null;
  if (!externalId) {
    issues.add("characters", safeIssueId(rawId), "INVALID_SOURCE_ID", "id");
    return null;
  }

  const exportVersion = integerValue(row.export_version);
  if (exportVersion !== SUPPORTED_EXPORT_VERSION) {
    issues.add("characters", externalId, "UNSUPPORTED_EXPORT_VERSION", "export_version");
    return null;
  }
  if (!validateCharacterFieldSizes(row, externalId, issues)) return null;

  const isPublic = parseFlag(row.is_public, "characters", externalId, "is_public", issues);
  const isDeleted = parseFlag(row.is_deleted, "characters", externalId, "is_deleted", issues);
  const isForceRemoved = parseFlag(row.is_force_remove, "characters", externalId, "is_force_remove", issues);
  const isNsfw = parseFlag(row.is_nsfw, "characters", externalId, "is_nsfw", issues);
  const showDefinition = parseFlag(row.showdefinition, "characters", externalId, "showdefinition", issues);
  const rightsReasons = [
    ...(isDeleted.value === true ? ["SOURCE_DELETED"] : []),
    ...(isForceRemoved.value === true ? ["SOURCE_FORCE_REMOVED"] : []),
    ...(isPublic.value !== true ? ["SOURCE_PRIVATE_OR_UNKNOWN"] : []),
    ...(showDefinition.value !== true ? ["DEFINITION_HIDDEN_OR_UNKNOWN"] : []),
    ...(!isPublic.valid || !isDeleted.valid || !isForceRemoved.valid || !showDefinition.valid
      ? ["INVALID_RIGHTS_FLAG"]
      : []),
  ];
  const creativeTextAllowed = rightsReasons.length === 0;

  const firstMessages = parseStringArray(
    row.first_messages, "characters", externalId, "first_messages", issues, MAX_GREETINGS, MAX_CHARACTER_FIELD_BYTES,
  );
  const tags = parseTagArray(row.tags, externalId, issues);
  const customTags = parseCustomTagArray(row.custom_tags, externalId, issues);
  const scriptSummaries = parseObjectArray(row.scripts, "characters", externalId, "scripts", issues);
  const creatorPreferences = parseObject(row.creator_display_prefs, "characters", externalId, "creator_display_prefs", issues);
  const sourceTokenCounts = parseObject(row.token_counts, "characters", externalId, "token_counts", issues);
  const sourceUrl = canonicalJanitorCharacterUrl(externalId);
  if (!normalizeSourceProse(stringValue(row.name))) {
    issues.add("characters", externalId, "MISSING_REQUIRED_NAME", "name");
    return null;
  }
  const normalized = normalizeJanitorCharacter({
    id: externalId,
    name: stringValue(row.name),
    description: stringValue(row.description),
    personality: stringValue(row.personality),
    scenario: stringValue(row.scenario),
    example_dialogs: stringValue(row.example_dialogs),
    avatar: stringValue(row.avatar),
    creator_id: stringValue(row.creator_id),
    creator_name: stringValue(row.creator_name),
    created_at: stringValue(row.created_at),
    updated_at: stringValue(row.updated_at),
    first_message: stringValue(row.first_message),
    first_messages: firstMessages,
    tags,
    custom_tags: customTags,
    scripts: scriptSummaries,
  }, sourceUrl);

  const name = normalized.name;
  const personality = normalized.personality;
  if (creativeTextAllowed && (!name || !personality)) {
    if (!personality) issues.add("characters", externalId, "MISSING_REQUIRED_PERSONALITY", "personality");
    return null;
  }

  const normalizedTags = normalizeTagOrigins(tags, customTags, normalized.tags);
  const greetings: NormalizedGreetingRecord[] = normalized.greetings.map((greeting) => ({
    externalId: `janitor-content-sha256:${sha256(greeting.content)}`,
    position: greeting.position,
    content: greeting.content,
  }));
  const lorebookExternalIds = uniqueStrings(
    scriptSummaries
      .filter((script) => script.type === "lorebook")
      .map((script) => stringValue(script.id))
      .filter((value): value is string => value !== null),
  );

  return {
    contractVersion: 1,
    source: {
      platform: "JANITOR_AI",
      externalId,
      sourceUrl,
      payloadSha256: sourcePayloadSha256(row),
      sourceCreatedAt: parseTimestamp(row.created_at, "characters", externalId, "created_at", issues),
      sourceUpdatedAt: parseTimestamp(row.updated_at, "characters", externalId, "updated_at", issues),
      sourceFirstPublishedAt: parseTimestamp(row.first_published_at, "characters", externalId, "first_published_at", issues),
      exportVersion,
      exportedAt: parseTimestamp(row.exported_at, "characters", externalId, "exported_at", issues),
      flags: {
        isPublic: isPublic.value,
        isDeleted: isDeleted.value,
        isForceRemoved: isForceRemoved.value,
        isNsfw: isNsfw.value,
        showDefinition: showDefinition.value,
      },
    },
    creator: {
      externalId: normalized.creator.externalId,
      name: normalized.creator.name,
      verified: parseFlag(row.creator_verified, "characters", externalId, "creator_verified", issues).value,
      plusBadge: parseFlag(row.creator_plusbadge, "characters", externalId, "creator_plusbadge", issues).value,
      displayPreferences: creatorPreferences,
    },
    creativeContent: creativeTextAllowed ? {
      name,
      chatName: normalizeSourceProse(stringValue(row.chat_name)),
      description: normalized.description,
      personality: personality!,
      scenario: normalized.scenario,
      exampleDialogs: normalized.exampleDialogs,
      greetings,
      tags: normalizedTags,
      sourceTokenCounts,
      lorebookExternalIds,
    } : null,
    artwork,
    disposition: {
      unpublished: true,
      creativeTextEmitted: creativeTextAllowed,
      rights: creativeTextAllowed ? "STAGED" : "RIGHTS_HOLD",
      reasons: rightsReasons,
      moderationReviewRequired: isNsfw.value === true,
    },
  };
}

export function normalizeLorebookRow(row: SqliteRow, issues: IssueCollector): NormalizedLorebookOutput | null {
  const externalId = cleanString(row.id);
  if (!externalId) {
    issues.add("lorebooks", safeIssueId(stringValue(row.id)), "INVALID_SOURCE_ID", "id");
    return null;
  }
  const exportVersion = integerValue(row.export_version);
  if (exportVersion !== SUPPORTED_EXPORT_VERSION) {
    issues.add("lorebooks", externalId, "UNSUPPORTED_EXPORT_VERSION", "export_version");
    return null;
  }
  if (!validateLorebookFieldSizes(row, externalId, issues)) return null;

  const isPublic = parseFlag(row.is_public, "lorebooks", externalId, "is_public", issues);
  const isCodePublic = parseFlag(row.is_code_public, "lorebooks", externalId, "is_code_public", issues);
  const isCommentAllowed = parseFlag(row.is_comment_allowed, "lorebooks", externalId, "is_comment_allowed", issues);
  const rightsReasons = [
    ...(isPublic.value !== true ? ["SOURCE_PRIVATE_OR_UNKNOWN"] : []),
    ...(isCodePublic.value !== true ? ["SOURCE_CODE_PRIVATE_OR_UNKNOWN"] : []),
    ...(!isPublic.valid || !isCodePublic.valid ? ["INVALID_RIGHTS_FLAG"] : []),
  ];
  const creativeTextAllowed = rightsReasons.length === 0;
  const rawScript = stringValue(row.script);
  const scriptKind = rawScript === null ? null : parseJsonWithoutIssue(rawScript) === undefined ? "TEXT" : "JSON";
  const title = normalizeSourceProse(stringValue(row.title));
  if (!title) issues.add("lorebooks", externalId, "MISSING_TITLE", "title", "WARNING");

  return {
    contractVersion: 1,
    source: {
      platform: "JANITOR_AI",
      externalId,
      exportVersion,
      exportedAt: parseTimestamp(row.exported_at, "lorebooks", externalId, "exported_at", issues),
      sourceCreatedAt: parseTimestamp(row.created_at, "lorebooks", externalId, "created_at", issues),
      sourceUpdatedAt: parseTimestamp(row.updated_at, "lorebooks", externalId, "updated_at", issues),
      flags: {
        isPublic: isPublic.value,
        isCodePublic: isCodePublic.value,
        isCommentAllowed: isCommentAllowed.value,
      },
    },
    creator: {
      externalId: cleanString(row.user_id),
      name: normalizeSourceProse(stringValue(row.user_name)),
      verified: parseFlag(row.user_verified, "lorebooks", externalId, "user_verified", issues).value,
      plusBadge: parseFlag(row.user_plusbadge, "lorebooks", externalId, "user_plusbadge", issues).value,
      displayPreferences: parseObject(row.user_display_prefs, "lorebooks", externalId, "user_display_prefs", issues),
    },
    metadata: {
      type: cleanString(row.type),
      title: creativeTextAllowed ? title : null,
      description: creativeTextAllowed ? normalizeSourceProse(stringValue(row.description)) : null,
      theme: creativeTextAllowed ? cleanString(row.theme) : null,
      imageUrl: creativeTextAllowed ? cleanString(row.image_url) : null,
      messageCount: nullableInteger(row.message_count, "lorebooks", externalId, "message_count", issues),
      originalScript: creativeTextAllowed
        ? parseObject(row.original_script, "lorebooks", externalId, "original_script", issues)
        : null,
    },
    script: creativeTextAllowed ? rawScript : null,
    scriptKind: creativeTextAllowed ? scriptKind : null,
    settings: creativeTextAllowed
      ? parseAnyJson(row.settings, "lorebooks", externalId, "settings", issues)
      : null,
    disposition: {
      unpublished: true,
      creativeTextEmitted: creativeTextAllowed,
      rights: creativeTextAllowed ? "STAGED" : "RIGHTS_HOLD",
      reasons: rightsReasons,
    },
  };
}

export function parseTimestamp(
  value: SqlitePrimitive | undefined,
  table: "characters" | "lorebooks",
  sourceId: string,
  field: string,
  issues: IssueCollector,
): string | null {
  const raw = stringValue(value);
  if (raw === null || raw.trim() === "") return null;
  const trimmed = raw.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|([+-])(\d{2}):(\d{2}))$/u.exec(trimmed);
  if (!match || !validTimestampParts(match)) {
    issues.add(table, sourceId, "INVALID_TIMESTAMP", field, "WARNING");
    return null;
  }
  const date = new Date(trimmed);
  if (!Number.isFinite(date.getTime())) {
    issues.add(table, sourceId, "INVALID_TIMESTAMP", field, "WARNING");
    return null;
  }
  return date.toISOString();
}

function validTimestampParts(match: RegExpExecArray): boolean {
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const offsetHour = match[8] === undefined ? 0 : Number(match[8]);
  const offsetMinute = match[9] === undefined ? 0 : Number(match[9]);
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59 || offsetHour > 23 || offsetMinute > 59) return false;
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return day >= 1 && day <= daysInMonth;
}

export function stringValue(value: SqlitePrimitive | undefined): string | null {
  return typeof value === "string" ? value : null;
}

export function integerValue(value: SqlitePrimitive | undefined): number | null {
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  if (typeof value === "bigint" && value <= BigInt(Number.MAX_SAFE_INTEGER) && value >= BigInt(Number.MIN_SAFE_INTEGER)) return Number(value);
  return null;
}

function parseFlag(
  value: SqlitePrimitive | undefined,
  table: "characters" | "lorebooks",
  sourceId: string,
  field: string,
  issues: IssueCollector,
): { value: boolean | null; valid: boolean } {
  if (value === null || value === undefined) return { value: null, valid: true };
  const integer = integerValue(value);
  if (integer === 0) return { value: false, valid: true };
  if (integer === 1) return { value: true, valid: true };
  issues.add(table, sourceId, "INVALID_BOOLEAN", field);
  return { value: null, valid: false };
}

function parseStringArray(
  value: SqlitePrimitive | undefined,
  table: "characters",
  sourceId: string,
  field: string,
  issues: IssueCollector,
  maximumItems: number,
  maximumItemBytes: number,
): string[] | null {
  const parsed = parseJson(value, table, sourceId, field, issues);
  if (parsed === null) return null;
  if (!Array.isArray(parsed)) {
    issues.add(table, sourceId, "INVALID_JSON_SHAPE", field);
    return null;
  }
  if (parsed.length > maximumItems) {
    issues.add(table, sourceId, "ARRAY_TOO_LARGE", field);
    return null;
  }
  const output: string[] = [];
  parsed.forEach((item, index) => {
    if (typeof item === "string" && Buffer.byteLength(item, "utf8") <= maximumItemBytes) output.push(item);
    else issues.add(table, sourceId, "INVALID_ARRAY_ITEM", `${field}[${index}]`, "WARNING");
  });
  return output;
}

function parseTagArray(value: SqlitePrimitive | undefined, sourceId: string, issues: IssueCollector): JanitorTag[] | null {
  const parsed = parseJson(value, "characters", sourceId, "tags", issues);
  if (parsed === null) return null;
  if (!Array.isArray(parsed)) {
    issues.add("characters", sourceId, "INVALID_JSON_SHAPE", "tags");
    return null;
  }
  if (parsed.length > MAX_TAGS) {
    issues.add("characters", sourceId, "ARRAY_TOO_LARGE", "tags");
    return null;
  }
  return parsed.flatMap((item, index) => {
    if (isRecord(item)) return [item as JanitorTag];
    issues.add("characters", sourceId, "INVALID_ARRAY_ITEM", `tags[${index}]`, "WARNING");
    return [];
  });
}

function parseCustomTagArray(value: SqlitePrimitive | undefined, sourceId: string, issues: IssueCollector): string[] | null {
  return parseStringArray(
    value, "characters", sourceId, "custom_tags", issues, MAX_CUSTOM_TAGS, MAX_CUSTOM_TAG_BYTES,
  );
}

function parseObjectArray(
  value: SqlitePrimitive | undefined,
  table: "characters",
  sourceId: string,
  field: string,
  issues: IssueCollector,
): JanitorScript[] {
  const parsed = parseJson(value, table, sourceId, field, issues);
  if (parsed === null) return [];
  if (!Array.isArray(parsed)) {
    issues.add(table, sourceId, "INVALID_JSON_SHAPE", field);
    return [];
  }
  if (parsed.length > 5_000) {
    issues.add(table, sourceId, "ARRAY_TOO_LARGE", field);
    return [];
  }
  return parsed.flatMap((item, index) => {
    if (isRecord(item)) return [item as JanitorScript];
    issues.add(table, sourceId, "INVALID_ARRAY_ITEM", `${field}[${index}]`, "WARNING");
    return [];
  });
}

function parseObject(
  value: SqlitePrimitive | undefined,
  table: "characters" | "lorebooks",
  sourceId: string,
  field: string,
  issues: IssueCollector,
): Record<string, unknown> | null {
  const parsed = parseJson(value, table, sourceId, field, issues);
  if (parsed === null) return null;
  if (!isRecord(parsed)) {
    issues.add(table, sourceId, "INVALID_JSON_SHAPE", field);
    return null;
  }
  return parsed;
}

function parseAnyJson(
  value: SqlitePrimitive | undefined,
  table: "lorebooks",
  sourceId: string,
  field: string,
  issues: IssueCollector,
): unknown | null {
  return parseJson(value, table, sourceId, field, issues);
}

function parseJson(
  value: SqlitePrimitive | undefined,
  table: "characters" | "lorebooks",
  sourceId: string,
  field: string,
  issues: IssueCollector,
): unknown | null {
  const raw = stringValue(value);
  if (raw === null || raw.trim() === "") return null;
  if (Buffer.byteLength(raw, "utf8") > MAX_JSON_FIELD_BYTES) {
    issues.add(table, sourceId, "FIELD_TOO_LARGE", field);
    return null;
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    issues.add(table, sourceId, "MALFORMED_JSON", field);
    return null;
  }
}

function parseJsonWithoutIssue(value: string): unknown | undefined {
  try { return JSON.parse(value) as unknown; }
  catch { return undefined; }
}

function nullableInteger(
  value: SqlitePrimitive | undefined,
  table: "lorebooks",
  sourceId: string,
  field: string,
  issues: IssueCollector,
): number | null {
  if (value === null || value === undefined) return null;
  const parsed = integerValue(value);
  if (parsed === null) issues.add(table, sourceId, "INVALID_INTEGER", field, "WARNING");
  return parsed;
}

function normalizeTagOrigins(
  sourceTags: JanitorTag[] | null,
  customTags: string[] | null,
  normalized: Array<{ externalId?: string; name: string; slug: string }>,
): NormalizedTagRecord[] {
  const sourceSlugs = new Set((sourceTags ?? []).flatMap((tag) => {
    const value = cleanString(tag.slug) ?? cleanString(tag.name);
    return value ? [slugify(value)] : [];
  }));
  const customSlugs = new Set((customTags ?? []).flatMap((tag) => {
    const value = cleanString(tag);
    return value ? [slugify(value)] : [];
  }));
  return normalized.map((tag) => ({
    origin: sourceSlugs.has(tag.slug) ? "SOURCE" : customSlugs.has(tag.slug) ? "CUSTOM" : "SOURCE",
    externalId: tag.externalId ?? null,
    name: tag.name,
    slug: tag.slug,
  }));
}

function sourcePayloadSha256(row: SqliteRow): string {
  const payload = Object.fromEntries(
    Object.entries(row)
      .filter(([key]) => key !== "exported_at")
      .sort(([left], [right]) => left.localeCompare(right)),
  );
  return sha256(stableJson(payload));
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    if (typeof value === "bigint") return JSON.stringify(value.toString());
    if (value instanceof Uint8Array) return JSON.stringify(Buffer.from(value).toString("base64"));
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(",")}}`;
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function cleanString(value: SqlitePrimitive | unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.normalize("NFKC").trim();
  return normalized || null;
}

function safeIssueId(value: string | null): string | null {
  if (!value) return null;
  return createHash("sha256").update(value, "utf8").digest("hex").slice(0, 16);
}

function slugify(value: string): string {
  return value.normalize("NFKC").toLowerCase().trim()
    .replace(/[^\p{Letter}\p{Number}]+/gu, "-")
    .replace(/^-+|-+$/g, "");
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values)];
}

function validateCharacterFieldSizes(row: SqliteRow, sourceId: string, issues: IssueCollector): boolean {
  const fields = [
    "name", "chat_name", "description", "creator_id", "creator_name", "avatar", "raw_avatar", "avatar_file",
    "personality", "scenario", "example_dialogs", "first_message", "created_at", "updated_at", "first_published_at",
    "exported_at",
  ];
  return validateFieldSizes(row, fields, MAX_CHARACTER_FIELD_BYTES, "characters", sourceId, issues);
}

function validateLorebookFieldSizes(row: SqliteRow, sourceId: string, issues: IssueCollector): boolean {
  const regularFields = [
    "type", "title", "description", "theme", "image_url", "user_id", "user_name", "created_at", "updated_at", "exported_at",
  ];
  const regularValid = validateFieldSizes(row, regularFields, MAX_CHARACTER_FIELD_BYTES, "lorebooks", sourceId, issues);
  const script = stringValue(row.script);
  if (script !== null && Buffer.byteLength(script, "utf8") > MAX_LOREBOOK_SCRIPT_BYTES) {
    issues.add("lorebooks", sourceId, "FIELD_TOO_LARGE", "script");
    return false;
  }
  return regularValid;
}

function validateFieldSizes(
  row: SqliteRow,
  fields: string[],
  maximumBytes: number,
  table: "characters" | "lorebooks",
  sourceId: string,
  issues: IssueCollector,
): boolean {
  let valid = true;
  for (const field of fields) {
    const value = stringValue(row[field]);
    if (value !== null && Buffer.byteLength(value, "utf8") > maximumBytes) {
      issues.add(table, sourceId, "FIELD_TOO_LARGE", field);
      valid = false;
    }
  }
  return valid;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
