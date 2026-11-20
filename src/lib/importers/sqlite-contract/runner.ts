import { createRequire } from "node:module";
import { stat } from "node:fs/promises";
import path from "node:path";
import { normalizeStrictUuid } from "../source-identifiers";
import { inspectArtwork, resolveArtworkRoot, uncheckedArtwork, validateAvatarRelativePath } from "./artwork";
import { IssueCollector } from "./issues";
import { integerValue, normalizeCharacterRow, normalizeLorebookRow, stringValue } from "./normalization";
import { AtomicOutputDirectory, type JsonlWriter } from "./output";
import type {
  CharacterLorebookLinkOutput,
  ContractRunOptions,
  ContractRunResult,
  ReconciliationReport,
  SqlitePrimitive,
  SqliteRow,
  ValidationReport,
} from "./types";

const SUPPORTED_FORMAT_VERSION = 1;
const DEFAULT_BATCH_SIZE = 500;
const MAX_BATCH_SIZE = 10_000;

const REQUIRED_COLUMNS = {
  characters: [
    "id", "name", "chat_name", "description", "creator_id", "creator_name", "creator_verified",
    "creator_plusbadge", "creator_display_prefs", "avatar", "raw_avatar", "avatar_file", "personality",
    "scenario", "example_dialogs", "first_message", "first_messages", "tags", "custom_tags", "token_counts",
    "scripts", "created_at", "updated_at", "first_published_at", "is_public", "is_deleted", "is_force_remove",
    "is_nsfw", "showdefinition", "export_version", "exported_at",
  ],
  lorebooks: [
    "id", "type", "title", "description", "theme", "image_url", "user_id", "user_name", "user_verified",
    "user_plusbadge", "user_display_prefs", "script", "settings", "original_script", "message_count", "is_public",
    "is_code_public", "is_comment_allowed", "created_at", "updated_at", "export_version", "exported_at",
  ],
  character_lorebooks: ["character_id", "script_id"],
  export_skipped: ["kind", "id", "reason", "checked_at"],
  export_meta: ["key", "value"],
} as const;

interface StatementSyncLike {
  get(...anonymousParameters: SqlitePrimitive[]): SqliteRow | undefined;
  all(...anonymousParameters: SqlitePrimitive[]): SqliteRow[];
  iterate(...anonymousParameters: SqlitePrimitive[]): IterableIterator<SqliteRow>;
}

interface DatabaseSyncLike {
  close(): void;
  exec(sql: string): void;
  prepare(sql: string): StatementSyncLike;
}

interface DatabaseSyncConstructor {
  new(filename: string, options?: { readOnly?: boolean }): DatabaseSyncLike;
}

interface RunCounters {
  maximumBatchRowsObserved: number;
  outputCharacters: number;
  outputLorebooks: number;
  outputLinks: number;
  invalidCharacters: number;
  invalidLorebooks: number;
  invalidLinks: number;
  rights: Map<string, number>;
  artwork: Map<string, number>;
  resolvedLinks: number;
  missingCharacterLinks: number;
  missingLorebookLinks: number;
}

export async function runSqliteMigrationContract(options: ContractRunOptions): Promise<ContractRunResult> {
  const batchSize = normalizeBatchSize(options.batchSize);
  const databasePath = path.resolve(options.databasePath);
  const databaseStats = await stat(databasePath);
  if (!databaseStats.isFile()) throw new Error("The configured SQLite export is not a regular file.");

  const output = await AtomicOutputDirectory.create(options.outputDirectory);
  const issues = new IssueCollector();
  const counters: RunCounters = {
    maximumBatchRowsObserved: 0,
    outputCharacters: 0,
    outputLorebooks: 0,
    outputLinks: 0,
    invalidCharacters: 0,
    invalidLorebooks: 0,
    invalidLinks: 0,
    rights: new Map(),
    artwork: new Map(),
    resolvedLinks: 0,
    missingCharacterLinks: 0,
    missingLorebookLinks: 0,
  };
  let database: DatabaseSyncLike | null = null;
  let characterWriter: JsonlWriter | null = null;
  let lorebookWriter: JsonlWriter | null = null;
  let linkWriter: JsonlWriter | null = null;

  try {
    database = openReadOnlyDatabase(databasePath);
    validateSchema(database);
    const sourceMeta = readSourceMeta(database, issues);
    const sourceFormatVersion = parseFormatVersion(sourceMeta);
    const sourceCounts = readSourceCounts(database);
    const artworkRoot = options.avatarsDirectory ? await resolveArtworkRoot(options.avatarsDirectory) : null;

    characterWriter = await output.createJsonl("normalized-characters.jsonl");
    lorebookWriter = await output.createJsonl("normalized-lorebooks.jsonl");
    linkWriter = await output.createJsonl("character-lorebook-links.jsonl");

    await streamCharacters(database, characterWriter, issues, counters, batchSize, artworkRoot);
    await streamLorebooks(database, lorebookWriter, issues, counters, batchSize);
    await streamLinks(database, linkWriter, issues, counters, batchSize);
    const skipped = streamExportSkipped(database, counters, batchSize);

    await characterWriter.close(); characterWriter = null;
    await lorebookWriter.close(); lorebookWriter = null;
    await linkWriter.close(); linkWriter = null;

    const validationReport: ValidationReport = {
      contractVersion: 1,
      sourceFormatVersion,
      batchSize,
      maximumBatchRowsObserved: counters.maximumBatchRowsObserved,
      issueCounts: issues.counts(),
      severityCounts: issues.severities(),
      sampledIssues: issues.samples,
    };
    const reconciliationReport: ReconciliationReport = {
      contractVersion: 1,
      sourceFormatVersion,
      sourceCounts,
      outputCounts: {
        characters: counters.outputCharacters,
        lorebooks: counters.outputLorebooks,
        characterLorebookLinks: counters.outputLinks,
      },
      invalidCounts: {
        characters: counters.invalidCharacters,
        lorebooks: counters.invalidLorebooks,
        characterLorebookLinks: counters.invalidLinks,
      },
      rightsDispositions: sortedRecord(counters.rights),
      artworkStates: sortedRecord(counters.artwork),
      exportSkipped: skipped,
      relationshipCounts: {
        resolved: counters.resolvedLinks,
        missingCharacter: counters.missingCharacterLinks,
        missingLorebook: counters.missingLorebookLinks,
      },
      sourceMeta: Object.fromEntries([...sourceMeta].filter(([key]) => key === "format_version" || key === "last_export_at")),
    };
    await output.writeReport("validation-report.json", validationReport);
    await output.writeReport("reconciliation-report.json", reconciliationReport);
    database.close(); database = null;
    await output.finalize();
    return { outputDirectory: output.finalPath, validationReport, reconciliationReport };
  } catch (error) {
    await closeQuietly(characterWriter);
    await closeQuietly(lorebookWriter);
    await closeQuietly(linkWriter);
    database?.close();
    await output.cleanup();
    throw error;
  }
}

function openReadOnlyDatabase(databasePath: string): DatabaseSyncLike {
  const require = createRequire(import.meta.url);
  const sqlite = require("node:sqlite") as { DatabaseSync: DatabaseSyncConstructor };
  const database = new sqlite.DatabaseSync(databasePath, { readOnly: true });
  database.exec("PRAGMA query_only = ON; PRAGMA trusted_schema = OFF; PRAGMA foreign_keys = ON;");
  return database;
}

function validateSchema(database: DatabaseSyncLike): void {
  const tables = new Set(
    database.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
      .map((row) => stringValue(row.name))
      .filter((value): value is string => value !== null),
  );
  for (const [table, required] of Object.entries(REQUIRED_COLUMNS)) {
    if (!tables.has(table)) throw new Error(`SQLite export is missing required table ${table}.`);
    const columns = new Set(
      database.prepare(`PRAGMA table_info(\"${table}\")`).all()
        .map((row) => stringValue(row.name))
        .filter((value): value is string => value !== null),
    );
    for (const column of required) {
      if (!columns.has(column)) throw new Error(`SQLite table ${table} is missing required column ${column}.`);
    }
  }
}

function readSourceMeta(database: DatabaseSyncLike, issues: IssueCollector): Map<string, string> {
  const result = new Map<string, string>();
  for (const row of database.prepare("SELECT key, value FROM export_meta ORDER BY key").iterate()) {
    const key = stringValue(row.key);
    const value = stringValue(row.value);
    if (!key || value === null) {
      issues.add("export_meta", null, "INVALID_META_ROW", null);
      continue;
    }
    if (result.has(key)) throw new Error(`SQLite export_meta contains duplicate key ${key}.`);
    result.set(key, value);
  }
  return result;
}

function parseFormatVersion(meta: Map<string, string>): number {
  const raw = meta.get("format_version");
  const value = raw && /^\d+$/u.test(raw) ? Number(raw) : Number.NaN;
  if (value !== SUPPORTED_FORMAT_VERSION) {
    throw new Error(`Unsupported or missing SQLite export format_version; expected ${SUPPORTED_FORMAT_VERSION}.`);
  }
  return value;
}

function readSourceCounts(database: DatabaseSyncLike): ReconciliationReport["sourceCounts"] {
  return {
    characters: count(database, "characters"),
    lorebooks: count(database, "lorebooks"),
    characterLorebooks: count(database, "character_lorebooks"),
    exportSkipped: count(database, "export_skipped"),
  };
}

async function streamCharacters(
  database: DatabaseSyncLike,
  writer: JsonlWriter,
  issues: IssueCollector,
  counters: RunCounters,
  batchSize: number,
  artworkRoot: string | null,
): Promise<void> {
  const firstPage = database.prepare("SELECT * FROM characters ORDER BY id LIMIT ?");
  const nextPage = database.prepare("SELECT * FROM characters WHERE id > ? ORDER BY id LIMIT ?");
  let cursor: string | null = null;
  while (true) {
    let batchRows = 0;
    const rows = cursor === null ? firstPage.iterate(batchSize) : nextPage.iterate(cursor, batchSize);
    for (const row of rows) {
      batchRows += 1;
      const rawId = stringValue(row.id);
      if (rawId === null) throw new Error("SQLite characters primary key unexpectedly contains NULL.");
      cursor = rawId;
      const normalizedId = normalizeStrictUuid(rawId);
      const sourceAvatar = stringValue(row.avatar);
      const sourceRawAvatar = stringValue(row.raw_avatar);
      const rawRelativePath = stringValue(row.avatar_file);
      const safeRelativePath = validateAvatarRelativePath(rawRelativePath);
      const artwork = artworkRoot && normalizedId
        ? await inspectArtwork(artworkRoot, sourceAvatar, sourceRawAvatar, rawRelativePath)
        : uncheckedArtwork(sourceAvatar, sourceRawAvatar, safeRelativePath);
      if (artwork.errorCode) {
        issues.add("artwork", normalizedId, artwork.errorCode, "avatar_file", artwork.state === "MISSING" ? "WARNING" : "ERROR");
      }
      if (artwork.warningCode) {
        issues.add("artwork", normalizedId, artwork.warningCode, "avatar_file", "WARNING");
      }
      increment(counters.artwork, artwork.state);
      const normalized = normalizeCharacterRow(row, issues, artwork);
      if (!normalized) {
        counters.invalidCharacters += 1;
        continue;
      }
      await writer.write(normalized);
      counters.outputCharacters += 1;
      increment(counters.rights, `CHARACTER_${normalized.disposition.rights}`);
    }
    observeBatch(counters, batchRows);
    if (batchRows < batchSize) break;
  }
}

async function streamLorebooks(
  database: DatabaseSyncLike,
  writer: JsonlWriter,
  issues: IssueCollector,
  counters: RunCounters,
  batchSize: number,
): Promise<void> {
  const firstPage = database.prepare("SELECT * FROM lorebooks ORDER BY id LIMIT ?");
  const nextPage = database.prepare("SELECT * FROM lorebooks WHERE id > ? ORDER BY id LIMIT ?");
  let cursor: string | null = null;
  while (true) {
    let batchRows = 0;
    const rows = cursor === null ? firstPage.iterate(batchSize) : nextPage.iterate(cursor, batchSize);
    for (const row of rows) {
      batchRows += 1;
      const rawId = stringValue(row.id);
      if (rawId === null) throw new Error("SQLite lorebooks primary key unexpectedly contains NULL.");
      cursor = rawId;
      const normalized = normalizeLorebookRow(row, issues);
      if (!normalized) {
        counters.invalidLorebooks += 1;
        continue;
      }
      await writer.write(normalized);
      counters.outputLorebooks += 1;
      increment(counters.rights, `LOREBOOK_${normalized.disposition.rights}`);
    }
    observeBatch(counters, batchRows);
    if (batchRows < batchSize) break;
  }
}

async function streamLinks(
  database: DatabaseSyncLike,
  writer: JsonlWriter,
  issues: IssueCollector,
  counters: RunCounters,
  batchSize: number,
): Promise<void> {
  const selectRelationships = `
    SELECT cl.character_id, cl.script_id,
           CASE WHEN c.id IS NULL THEN 0 ELSE 1 END AS character_exists,
           CASE WHEN l.id IS NULL THEN 0 ELSE 1 END AS lorebook_exists
    FROM character_lorebooks cl
    LEFT JOIN characters c ON c.id = cl.character_id
    LEFT JOIN lorebooks l ON l.id = cl.script_id
  `;
  const firstPage = database.prepare(`${selectRelationships} ORDER BY cl.character_id, cl.script_id LIMIT ?`);
  const nextPage = database.prepare(`${selectRelationships}
    WHERE cl.character_id > ? OR (cl.character_id = ? AND cl.script_id > ?)
    ORDER BY cl.character_id, cl.script_id LIMIT ?
  `);
  let characterCursor: string | null = null;
  let scriptCursor = "";
  while (true) {
    let batchRows = 0;
    const rows = characterCursor === null
      ? firstPage.iterate(batchSize)
      : nextPage.iterate(characterCursor, characterCursor, scriptCursor, batchSize);
    for (const row of rows) {
      batchRows += 1;
      const rawCharacterId = stringValue(row.character_id);
      const rawScriptId = stringValue(row.script_id);
      if (rawCharacterId !== null) {
        characterCursor = rawCharacterId;
        scriptCursor = rawScriptId ?? "";
      }
      const scriptId = cleanIdentity(row.script_id);
      if (rawCharacterId === null || scriptId === null) {
        counters.invalidLinks += 1;
        issues.add("character_lorebooks", null, "INVALID_RELATIONSHIP_ID", null);
        continue;
      }
      const characterId = normalizeStrictUuid(rawCharacterId);
      const characterExists = integerValue(row.character_exists) === 1;
      const lorebookExists = integerValue(row.lorebook_exists) === 1;
      if (!characterId) {
        counters.invalidLinks += 1;
        issues.add("character_lorebooks", null, "INVALID_CHARACTER_ID", "character_id");
        continue;
      }
      if (!characterExists) {
        counters.missingCharacterLinks += 1;
        counters.invalidLinks += 1;
        issues.add("character_lorebooks", characterId, "MISSING_CHARACTER", "character_id");
        continue;
      }
      if (!lorebookExists) {
        counters.missingLorebookLinks += 1;
        counters.invalidLinks += 1;
        issues.add("character_lorebooks", characterId, "MISSING_LOREBOOK", "script_id");
        continue;
      }
      const output: CharacterLorebookLinkOutput = {
        contractVersion: 1,
        character: { platform: "JANITOR_AI", externalId: characterId },
        lorebook: { platform: "JANITOR_AI", externalId: scriptId },
      };
      await writer.write(output);
      counters.outputLinks += 1;
      counters.resolvedLinks += 1;
    }
    observeBatch(counters, batchRows);
    if (batchRows < batchSize) break;
  }
}

function streamExportSkipped(
  database: DatabaseSyncLike,
  counters: RunCounters,
  batchSize: number,
): ReconciliationReport["exportSkipped"] {
  const byKind = new Map<string, number>();
  const byReason = new Map<string, number>();
  const statement = database.prepare("SELECT rowid, kind, reason FROM export_skipped WHERE rowid > ? ORDER BY rowid LIMIT ?");
  let cursor = 0;
  while (true) {
    let batchRows = 0;
    for (const row of statement.iterate(cursor, batchSize)) {
      batchRows += 1;
      cursor = integerValue(row.rowid) ?? cursor;
      increment(byKind, cleanIdentity(row.kind) ?? "<invalid>");
      increment(byReason, cleanIdentity(row.reason) ?? "<invalid>");
    }
    observeBatch(counters, batchRows);
    if (batchRows < batchSize) break;
  }
  return { byKind: sortedRecord(byKind), byReason: sortedRecord(byReason) };
}

function count(database: DatabaseSyncLike, table: keyof typeof REQUIRED_COLUMNS): number {
  const row = database.prepare(`SELECT COUNT(*) AS count FROM \"${table}\"`).get();
  const value = integerValue(row?.count);
  if (value === null || value < 0) throw new Error(`Could not count SQLite table ${table}.`);
  return value;
}

function normalizeBatchSize(value: number | undefined): number {
  if (value === undefined) return DEFAULT_BATCH_SIZE;
  if (!Number.isSafeInteger(value) || value <= 0 || value > MAX_BATCH_SIZE) {
    throw new Error(`Batch size must be an integer between 1 and ${MAX_BATCH_SIZE}.`);
  }
  return value;
}

function observeBatch(counters: RunCounters, count: number): void {
  counters.maximumBatchRowsObserved = Math.max(counters.maximumBatchRowsObserved, count);
}

function increment(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}

function sortedRecord(map: Map<string, number>): Record<string, number> {
  return Object.fromEntries([...map].sort(([left], [right]) => left.localeCompare(right)));
}

function cleanIdentity(value: SqlitePrimitive | undefined): string | null {
  const raw = stringValue(value);
  if (raw === null) return null;
  const normalized = raw.normalize("NFKC").trim();
  return normalized || null;
}

async function closeQuietly(writer: JsonlWriter | null): Promise<void> {
  if (!writer) return;
  try { await writer.close(); }
  catch { /* Cleanup still removes the unfinalized directory. */ }
}
