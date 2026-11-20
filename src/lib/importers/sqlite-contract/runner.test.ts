import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { chmod, mkdtemp, mkdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { runSqliteMigrationContract } from "./runner";
import { OUTPUT_FILENAMES } from "./output";
import type { CharacterLorebookLinkOutput, NormalizedCharacterOutput, NormalizedLorebookOutput } from "./types";

interface WritableStatement {
  run(...values: unknown[]): unknown;
}

interface WritableDatabase {
  close(): void;
  exec(sql: string): void;
  prepare(sql: string): WritableStatement;
}

interface WritableDatabaseConstructor {
  new(filename: string): WritableDatabase;
}

const CHARACTER_COLUMNS = [
  "id", "name", "chat_name", "description", "creator_id", "creator_name", "creator_verified",
  "creator_plusbadge", "creator_display_prefs", "avatar", "raw_avatar", "avatar_file", "personality",
  "scenario", "example_dialogs", "first_message", "first_messages", "tags", "custom_tags", "token_counts",
  "scripts", "created_at", "updated_at", "first_published_at", "is_public", "is_deleted", "is_force_remove",
  "is_nsfw", "showdefinition", "export_version", "exported_at",
] as const;

const LOREBOOK_COLUMNS = [
  "id", "type", "title", "description", "theme", "image_url", "user_id", "user_name", "user_verified",
  "user_plusbadge", "user_display_prefs", "script", "settings", "original_script", "message_count", "is_public",
  "is_code_public", "is_comment_allowed", "created_at", "updated_at", "export_version", "exported_at",
] as const;

describe("SQLite migration contract prototype", () => {
  it("streams a deterministic synthetic export with rights filtering and artwork verification", async () => {
    const fixtureRoot = await mkdtemp(path.join(tmpdir(), "character-archive-sqlite-contract-"));
    try {
      const fixture = await createSyntheticExport(fixtureRoot);
      const databaseBefore = await stat(fixture.databasePath);
      const firstOutput = path.join(fixtureRoot, "output-a");
      const secondOutput = path.join(fixtureRoot, "output-b");

      const first = await runSqliteMigrationContract({
        databasePath: fixture.databasePath,
        outputDirectory: firstOutput,
        avatarsDirectory: fixture.avatarsDirectory,
        batchSize: 2,
      });
      const second = await runSqliteMigrationContract({
        databasePath: fixture.databasePath,
        outputDirectory: secondOutput,
        avatarsDirectory: fixture.avatarsDirectory,
        batchSize: 2,
      });

      expect(first.validationReport.maximumBatchRowsObserved).toBeLessThanOrEqual(2);
      expect(first.reconciliationReport.sourceCounts).toEqual({
        characters: 10,
        lorebooks: 2,
        characterLorebooks: 3,
        exportSkipped: 2,
      });
      expect(first.reconciliationReport.outputCounts).toEqual({
        characters: 9,
        lorebooks: 2,
        characterLorebookLinks: 3,
      });
      expect(first.reconciliationReport.invalidCounts.characters).toBe(1);
      expect(first.reconciliationReport.relationshipCounts).toEqual({
        resolved: 3,
        missingCharacter: 0,
        missingLorebook: 0,
      });
      expect(first.reconciliationReport.exportSkipped).toEqual({
        byKind: { character: 1, lorebook: 1 },
        byReason: { avatar_file_missing: 1, invalid_script: 1 },
      });
      expect(first.reconciliationReport.artworkStates).toMatchObject({
        VALID: 7,
        MISSING: 1,
        INVALID_PATH: 1,
      });
      expect(first.validationReport.issueCounts).toMatchObject({
        "artwork:ARTWORK_MISSING": 1,
        "artwork:ARTWORK_PATH_INVALID": 1,
        "artwork:ARTWORK_SOURCE_EXTENSION_MISMATCH": 1,
        "characters:INVALID_SOURCE_ID": 1,
        "characters:INVALID_TIMESTAMP": 1,
        "characters:MALFORMED_JSON": 1,
      });

      const characters = await readJsonl(firstOutput, "normalized-characters.jsonl") as NormalizedCharacterOutput[];
      const byId = new Map(characters.map((record) => [record.source.externalId as string, record]));
      const valid = byId.get(id(1))!;
      expect(valid.disposition).toMatchObject({ unpublished: true, rights: "STAGED", creativeTextEmitted: true });
      expect(valid.creativeContent!.greetings).toEqual([
        expect.objectContaining({ position: 0, content: "Hello" }),
        expect.objectContaining({ position: 1, content: "Welcome" }),
      ]);
      expect(valid.creativeContent!.tags).toEqual(expect.arrayContaining([
        expect.objectContaining({ origin: "SOURCE", externalId: "tag-1", slug: "fantasy" }),
        expect.objectContaining({ origin: "CUSTOM", externalId: null, slug: "slow-burn" }),
      ]));
      expect(valid.artwork).toMatchObject({
        state: "VALID",
        relativePath: "aa/misnamed.webp",
        detectedMediaType: "image/png",
        canonicalExtension: "png",
        warningCode: "ARTWORK_SOURCE_EXTENSION_MISMATCH",
      });

      const noGreeting = byId.get(id(2))!;
      expect(noGreeting.creativeContent!.greetings).toEqual([]);
      expect(noGreeting.artwork).toMatchObject({
        state: "VALID",
        detectedMediaType: "image/webp",
        sourceSha256: createHash("sha256").update(fixture.webpBytes).digest("hex"),
      });
      for (const restrictedId of [id(3), id(4), id(5), id(6)]) {
        expect(byId.get(restrictedId)).toMatchObject({
          creativeContent: null,
          disposition: { unpublished: true, rights: "RIGHTS_HOLD", creativeTextEmitted: false },
        });
      }
      expect(byId.get(id(7))!.artwork.state).toBe("MISSING");
      expect(byId.get(id(8))!.artwork).toMatchObject({ state: "INVALID_PATH", relativePath: null });
      expect(byId.get(id(9))!.source.sourceUpdatedAt).toBeNull();
      expect(byId.get(id(9))!.artwork).toMatchObject({
        state: "VALID",
        relativePath: "cc/three.jpeg",
        detectedMediaType: "image/jpeg",
        canonicalExtension: "jpg",
        warningCode: null,
      });

      const lorebooks = await readJsonl(firstOutput, "normalized-lorebooks.jsonl") as NormalizedLorebookOutput[];
      const lorebooksById = new Map(lorebooks.map((record) => [record.source.externalId as string, record]));
      expect(lorebooksById.get("lore-shared")).toMatchObject({
        script: "[{\"id\":1,\"content\":\"World\"}]",
        disposition: { rights: "STAGED" },
      });
      expect(lorebooksById.get("lore-private")).toMatchObject({
        script: null,
        metadata: { title: null, description: null },
        disposition: { rights: "RIGHTS_HOLD", creativeTextEmitted: false },
      });

      const links = await readJsonl(firstOutput, "character-lorebook-links.jsonl") as CharacterLorebookLinkOutput[];
      expect(links).toHaveLength(3);
      expect(new Set(links.map((link) => link.lorebook.externalId))).toEqual(new Set(["lore-shared", "lore-private"]));

      const validationText = await readFile(path.join(firstOutput, "validation-report.json"), "utf8");
      expect(validationText).not.toContain("Secret personality text");
      expect(validationText).not.toContain("Hello");

      for (const filename of OUTPUT_FILENAMES) {
        expect(await readFile(path.join(firstOutput, filename), "utf8"))
          .toBe(await readFile(path.join(secondOutput, filename), "utf8"));
      }
      expect(second.reconciliationReport).toEqual(first.reconciliationReport);

      const databaseAfter = await stat(fixture.databasePath);
      expect(databaseAfter.size).toBe(databaseBefore.size);
      expect(databaseAfter.mtimeMs).toBe(databaseBefore.mtimeMs);
      await expect(stat(`${fixture.databasePath}-wal`)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(stat(`${fixture.databasePath}-shm`)).rejects.toMatchObject({ code: "ENOENT" });

      if (process.platform !== "win32") {
        expect((await stat(firstOutput)).mode & 0o777).toBe(0o700);
        for (const filename of OUTPUT_FILENAMES) {
          expect((await stat(path.join(firstOutput, filename))).mode & 0o777).toBe(0o600);
        }
      }
    } finally {
      await chmod(fixtureRoot, 0o700).catch(() => undefined);
      await rm(fixtureRoot, { recursive: true, force: true });
    }
  });

  it("refuses to write output inside the repository", async () => {
    const fixtureRoot = await mkdtemp(path.join(tmpdir(), "character-archive-output-boundary-"));
    const output = path.join(process.cwd(), ".sqlite-contract-forbidden-test");
    try {
      const fixture = await createSyntheticExport(fixtureRoot);
      await expect(runSqliteMigrationContract({
        databasePath: fixture.databasePath,
        outputDirectory: output,
        batchSize: 2,
      })).rejects.toThrow("outside the repository");
      await expect(stat(output)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(fixtureRoot, { recursive: true, force: true });
    }
  });

  it("rejects an unsupported export version without finalizing partial output", async () => {
    const fixtureRoot = await mkdtemp(path.join(tmpdir(), "character-archive-version-check-"));
    const output = path.join(fixtureRoot, "output");
    try {
      const fixture = await createSyntheticExport(fixtureRoot);
      const database = openWritableDatabase(fixture.databasePath);
      database.exec("UPDATE export_meta SET value = '2' WHERE key = 'format_version'");
      database.close();
      await expect(runSqliteMigrationContract({
        databasePath: fixture.databasePath,
        outputDirectory: output,
      })).rejects.toThrow("format_version");
      await expect(stat(output)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(fixtureRoot, { recursive: true, force: true });
    }
  });
});

async function createSyntheticExport(root: string): Promise<{
  databasePath: string;
  avatarsDirectory: string;
  webpBytes: Buffer;
  jpegBytes: Buffer;
}> {
  const databasePath = path.join(root, "export.db");
  const avatarsDirectory = path.join(root, "avatars");
  await mkdir(path.join(avatarsDirectory, "aa"), { recursive: true });
  await mkdir(path.join(avatarsDirectory, "bb"), { recursive: true });
  await mkdir(path.join(avatarsDirectory, "cc"), { recursive: true });
  const pngBytes = await sharp({ create: { width: 2, height: 2, channels: 4, background: "#ff0000ff" } }).png().toBuffer();
  const webpBytes = await sharp({ create: { width: 3, height: 2, channels: 4, background: "#00ff00ff" } }).webp({ lossless: true }).toBuffer();
  const jpegBytes = await sharp({ create: { width: 4, height: 3, channels: 3, background: "#0000ff" } })
    .jpeg({ progressive: true }).toBuffer();
  await import("node:fs/promises").then(({ writeFile }) => Promise.all([
    writeFile(path.join(avatarsDirectory, "aa", "one.png"), pngBytes),
    writeFile(path.join(avatarsDirectory, "aa", "misnamed.webp"), pngBytes),
    writeFile(path.join(avatarsDirectory, "bb", "two.webp"), webpBytes),
    writeFile(path.join(avatarsDirectory, "cc", "three.jpeg"), jpegBytes),
  ]));

  const database = openWritableDatabase(databasePath);
  database.exec(`
    CREATE TABLE characters (
      id TEXT PRIMARY KEY, name TEXT, chat_name TEXT, description TEXT, creator_id TEXT, creator_name TEXT,
      creator_verified INTEGER, creator_plusbadge INTEGER, creator_display_prefs TEXT, avatar TEXT, raw_avatar TEXT,
      avatar_file TEXT, personality TEXT NOT NULL, scenario TEXT NOT NULL DEFAULT '', example_dialogs TEXT NOT NULL DEFAULT '',
      first_message TEXT, first_messages TEXT, tags TEXT, custom_tags TEXT, token_counts TEXT, scripts TEXT,
      created_at TEXT, updated_at TEXT, first_published_at TEXT, is_public INTEGER, is_deleted INTEGER,
      is_force_remove INTEGER, is_nsfw INTEGER, showdefinition INTEGER, export_version INTEGER NOT NULL, exported_at TEXT NOT NULL
    );
    CREATE TABLE lorebooks (
      id TEXT PRIMARY KEY, type TEXT, title TEXT, description TEXT, theme TEXT, image_url TEXT, user_id TEXT, user_name TEXT,
      user_verified INTEGER, user_plusbadge INTEGER, user_display_prefs TEXT, script TEXT, settings TEXT, original_script TEXT,
      message_count INTEGER, is_public INTEGER, is_code_public INTEGER, is_comment_allowed INTEGER, created_at TEXT,
      updated_at TEXT, export_version INTEGER NOT NULL, exported_at TEXT NOT NULL
    );
    CREATE TABLE character_lorebooks (character_id TEXT NOT NULL, script_id TEXT NOT NULL, PRIMARY KEY(character_id, script_id));
    CREATE INDEX character_lorebooks_script_id ON character_lorebooks(script_id);
    CREATE TABLE export_skipped (kind TEXT NOT NULL, id TEXT NOT NULL, reason TEXT NOT NULL, checked_at TEXT NOT NULL);
    CREATE TABLE export_meta (key TEXT PRIMARY KEY, value TEXT);
  `);

  insertCharacter(database, {
    id: id(1), avatar: "one.webp", avatar_file: "aa/misnamed.webp", first_message: "Hello",
    first_messages: JSON.stringify(["Hello", "Welcome", "Hello"]),
    tags: JSON.stringify([{ id: "tag-1", name: "Fantasy", slug: "fantasy" }]),
    custom_tags: JSON.stringify(["Slow Burn"]), scripts: JSON.stringify([{ id: "lore-shared", type: "lorebook", title: "World" }]),
  });
  insertCharacter(database, {
    id: id(2), avatar: "two.webp", avatar_file: "bb/two.webp", first_message: null, first_messages: null,
    scripts: JSON.stringify([{ id: "lore-shared", type: "lorebook", title: "World" }]), description: null,
  });
  insertCharacter(database, { id: id(3), is_deleted: 1 });
  insertCharacter(database, { id: id(4), is_public: 0 });
  insertCharacter(database, { id: id(5), showdefinition: 0 });
  insertCharacter(database, { id: id(6), is_force_remove: 1 });
  insertCharacter(database, { id: id(7), avatar: "missing.png", avatar_file: "zz/missing.png" });
  insertCharacter(database, { id: id(8), avatar: "escape.png", avatar_file: "../escape.png" });
  insertCharacter(database, {
    id: id(9), avatar: "three.jpeg", avatar_file: "cc/three.jpeg", tags: "{", updated_at: "yesterday",
  });
  insertCharacter(database, { id: "not-a-uuid" });

  insertLorebook(database, {
    id: "lore-shared", title: "Shared World", script: '[{"id":1,"content":"World"}]', settings: '{"depth":3}',
  });
  insertLorebook(database, {
    id: "lore-private", title: "Private World", description: "Restricted lore", script: "Secret lorebook script",
    is_public: 0, is_code_public: 0,
  });
  const link = database.prepare("INSERT INTO character_lorebooks(character_id, script_id) VALUES (?, ?)");
  link.run(id(1), "lore-shared");
  link.run(id(2), "lore-shared");
  link.run(id(1), "lore-private");
  const skipped = database.prepare("INSERT INTO export_skipped(kind, id, reason, checked_at) VALUES (?, ?, ?, ?)");
  skipped.run("character", "skipped-character", "avatar_file_missing", "2026-11-01T00:00:00Z");
  skipped.run("lorebook", "skipped-lorebook", "invalid_script", "2026-11-01T00:00:00Z");
  const meta = database.prepare("INSERT INTO export_meta(key, value) VALUES (?, ?)");
  meta.run("format_version", "1");
  meta.run("last_export_at", "2026-11-01T00:00:00Z");
  database.close();
  return { databasePath, avatarsDirectory, webpBytes, jpegBytes };
}

function openWritableDatabase(databasePath: string): WritableDatabase {
  const require = createRequire(import.meta.url);
  const { DatabaseSync } = require("node:sqlite") as { DatabaseSync: WritableDatabaseConstructor };
  return new DatabaseSync(databasePath);
}

function insertCharacter(database: WritableDatabase, overrides: Record<string, unknown>): void {
  const defaults: Record<(typeof CHARACTER_COLUMNS)[number], unknown> = {
    id: id(1), name: "Character", chat_name: null, description: "Description", creator_id: "creator-1",
    creator_name: "Creator", creator_verified: 1, creator_plusbadge: 0, creator_display_prefs: "{}",
    avatar: "one.png", raw_avatar: "raw-reference", avatar_file: "aa/one.png", personality: "Secret personality text",
    scenario: "", example_dialogs: "", first_message: null, first_messages: null, tags: "[]", custom_tags: "[]",
    token_counts: "{}", scripts: "[]", created_at: "2025-01-01T00:00:00Z", updated_at: "2025-02-01T00:00:00Z",
    first_published_at: "2025-01-02T00:00:00Z", is_public: 1, is_deleted: 0, is_force_remove: 0,
    is_nsfw: 0, showdefinition: 1, export_version: 1, exported_at: "2026-11-01T00:00:00Z",
  };
  const row = { ...defaults, ...overrides };
  const placeholders = CHARACTER_COLUMNS.map(() => "?").join(", ");
  database.prepare(`INSERT INTO characters(${CHARACTER_COLUMNS.join(", ")}) VALUES (${placeholders})`)
    .run(...CHARACTER_COLUMNS.map((column) => row[column]));
}

function insertLorebook(database: WritableDatabase, overrides: Record<string, unknown>): void {
  const defaults: Record<(typeof LOREBOOK_COLUMNS)[number], unknown> = {
    id: "lore", type: "lorebook", title: "Lorebook", description: "Description", theme: null, image_url: null,
    user_id: "creator-1", user_name: "Creator", user_verified: 1, user_plusbadge: 0, user_display_prefs: "{}",
    script: "[]", settings: "{}", original_script: null, message_count: 0, is_public: 1, is_code_public: 1,
    is_comment_allowed: 1, created_at: "2025-01-01T00:00:00Z", updated_at: "2025-02-01T00:00:00Z",
    export_version: 1, exported_at: "2026-11-01T00:00:00Z",
  };
  const row = { ...defaults, ...overrides };
  const placeholders = LOREBOOK_COLUMNS.map(() => "?").join(", ");
  database.prepare(`INSERT INTO lorebooks(${LOREBOOK_COLUMNS.join(", ")}) VALUES (${placeholders})`)
    .run(...LOREBOOK_COLUMNS.map((column) => row[column]));
}

async function readJsonl(directory: string, filename: string): Promise<unknown[]> {
  const text = await readFile(path.join(directory, filename), "utf8");
  return text.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as unknown);
}

function id(value: number): string {
  return `00000000-0000-4000-8000-${value.toString().padStart(12, "0")}`;
}
