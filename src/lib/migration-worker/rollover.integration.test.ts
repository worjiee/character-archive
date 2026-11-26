import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Pool } from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PrismaClient } from "../../../generated/prisma/client";
import { ingestNormalizedSqliteExport } from "../importers/sqlite-ingestion";
import type { CharacterLorebookLinkOutput, NormalizedCharacterOutput, NormalizedLorebookOutput } from "../importers/sqlite-contract";
import { requiresSessionRollover } from "../migration-transport";
import { createIsolatedPostgresDatabase, type IsolatedPostgresDatabase } from "../testing/isolated-postgres";

const connectionString = process.env.MIGRATION_WORKER_TEST_DATABASE_URL;
const suite = connectionString ? describe : describe.skip;

suite("V3.4B multi-session rollover integrity", () => {
  let pool: Pool; let client: PrismaClient; let root: string; let actorUserId: string;
  let database: IsolatedPostgresDatabase;
  beforeAll(async () => { database = await createIsolatedPostgresDatabase(connectionString!, "worker-rollover"); pool = new Pool({ connectionString: database.connectionString, max: 4 }); client = new PrismaClient({ adapter: new PrismaPg(pool, { disposeExternalPool: false }) }); root = await mkdtemp(path.join(os.tmpdir(), "rollover-integrity-")); });
  afterAll(async () => { await client.$disconnect(); await pool.end(); await database.dispose(); await rm(root, { recursive: true, force: true }); });
  beforeEach(async () => {
    await client.ingestionDeferredLink.deleteMany(); await client.ingestionRecord.deleteMany(); await client.ingestionSourceLedger.deleteMany(); await client.ingestionRun.deleteMany(); await client.characterVersion.deleteMany(); await client.characterLorebook.deleteMany(); await client.sourceTag.deleteMany(); await client.characterTag.deleteMany(); await client.greeting.deleteMany(); await client.characterSource.deleteMany(); await client.character.deleteMany(); await client.lorebook.deleteMany(); await client.artworkAsset.deleteMany(); await client.user.deleteMany();
    actorUserId = (await client.user.create({ data: { id: "rollover-actor", username: "Rollover Actor", normalizedUsername: "rollover actor", passwordHash: "synthetic", role: "ADMIN" } })).id;
  });

  it("reconciles shared lorebooks, baselines, interruption, duplicates, rights holds, and a repeated import across sessions", async () => {
    expect(requiresSessionRollover({ records: 1, bytes: 100, batches: 1, finalized: false }, { records: 1, bytes: 100 }, { records: 1, bytes: BigInt(1_000), batches: 2 })).toBe(true);
    const first = await contractDirectory("session-one", [character("char-1", false)], [], [link("char-1", "lore-1")]);
    await ingestNormalizedSqliteExport(options(first));
    expect(await client.characterVersion.count()).toBe(0);
    expect(await client.ingestionDeferredLink.count({ where: { resolvedAt: null } })).toBe(1);

    const second = await contractDirectory("session-two", [], [lorebook("lore-1")], []);
    await ingestNormalizedSqliteExport(options(second));
    expect(await client.characterLorebook.count()).toBe(1);
    expect(await client.characterVersion.count()).toBe(1);

    const third = await contractDirectory("session-three", [character("char-1", false), character("char-held", true), character("char-2", false)], [], [link("char-held", "lore-1"), link("char-2", "lore-1")]);
    const interrupted = await ingestNormalizedSqliteExport({ ...options(third), stopAfterCharacters: 1 }); expect(interrupted.interrupted).toBe(true);
    const resumed = await ingestNormalizedSqliteExport({ ...options(third), runId: interrupted.runId }); expect(resumed.interrupted).toBe(false);
    expect(await client.character.count()).toBe(2);
    expect(await client.characterSource.count()).toBe(2);
    expect(await client.characterLorebook.count()).toBe(2);
    expect(await client.characterVersion.count()).toBe(2);
    expect(await client.ingestionSourceLedger.count({ where: { disposition: "RIGHTS_HOLD" } })).toBe(1);
    expect(await client.ingestionDeferredLink.count({ where: { rightsHeld: true } })).toBe(1);
    expect(await client.character.findMany({ where: { status: "ACTIVE" } })).toEqual([]);

    for (const directory of [first, second, third]) await ingestNormalizedSqliteExport(options(directory));
    expect(await client.character.count()).toBe(2); expect(await client.characterSource.count()).toBe(2); expect(await client.characterVersion.count()).toBe(2); expect(await client.characterLorebook.count()).toBe(2); expect(await client.lorebook.count()).toBe(1);
    const snapshots = await client.characterVersion.findMany({ select: { snapshot: true } });
    expect(snapshots.every(({ snapshot }) => JSON.stringify(snapshot).includes("lore-1"))).toBe(true);
  });

  function options(normalizedDirectory: string) { return { client, normalizedDirectory, avatarsDirectory: path.join(root, "avatars"), artworkDirectory: path.join(root, "artwork"), actorUserId, artworkConcurrency: 1 }; }
  async function contractDirectory(name: string, characters: NormalizedCharacterOutput[], lorebooks: NormalizedLorebookOutput[], links: CharacterLorebookLinkOutput[]): Promise<string> {
    const directory = path.join(root, name); await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, "normalized-characters.jsonl"), jsonl(characters)); await writeFile(path.join(directory, "normalized-lorebooks.jsonl"), jsonl(lorebooks)); await writeFile(path.join(directory, "character-lorebook-links.jsonl"), jsonl(links));
    await writeFile(path.join(directory, "reconciliation-report.json"), JSON.stringify({ exportSkipped: { byReason: {} } })); return directory;
  }
});

function jsonl(values: unknown[]): string { return values.map((value) => JSON.stringify(value)).join("\n") + (values.length ? "\n" : ""); }
function link(characterExternalId: string, lorebookExternalId: string): CharacterLorebookLinkOutput { return { contractVersion: 1, character: { platform: "JANITOR_AI", externalId: characterExternalId }, lorebook: { platform: "JANITOR_AI", externalId: lorebookExternalId } }; }
function lorebook(externalId: string): NormalizedLorebookOutput { return { contractVersion: 1, source: { platform: "JANITOR_AI", externalId, exportVersion: 1, exportedAt: null, sourceCreatedAt: null, sourceUpdatedAt: null, flags: { isPublic: true, isCodePublic: true, isCommentAllowed: true } }, creator: { externalId: "creator", name: "Synthetic", verified: false, plusBadge: false, displayPreferences: null }, metadata: { type: null, title: "Shared lore", description: "Synthetic", theme: null, imageUrl: null, messageCount: null, originalScript: null }, script: "{}", scriptKind: "JSON", settings: null, disposition: { unpublished: true, creativeTextEmitted: true, rights: "STAGED", reasons: [] } }; }
function character(externalId: string, held: boolean): NormalizedCharacterOutput { return { contractVersion: 1, source: { platform: "JANITOR_AI", externalId, sourceUrl: `https://janitorai.com/characters/${externalId}`, payloadSha256: Buffer.from(externalId).toString("hex").padEnd(64, "0").slice(0, 64), sourceCreatedAt: null, sourceUpdatedAt: null, sourceFirstPublishedAt: null, exportVersion: 1, exportedAt: null, flags: { isPublic: !held, isDeleted: false, isForceRemoved: false, isNsfw: false, showDefinition: !held } }, creator: { externalId: "creator", name: "Synthetic", verified: false, plusBadge: false, displayPreferences: null }, creativeContent: held ? null : { name: externalId, chatName: null, description: "Synthetic", personality: "Synthetic", scenario: null, exampleDialogs: null, greetings: [{ externalId: `${externalId}-greeting`, position: 0, content: "Hello" }], tags: [], sourceTokenCounts: null, lorebookExternalIds: ["lore-1"] }, artwork: { sourceAvatar: null, sourceRawAvatar: null, relativePath: null, state: "NOT_CHECKED", sourceSha256: null, detectedMediaType: null, canonicalExtension: null, byteLength: null, width: null, height: null, errorCode: null, warningCode: null }, disposition: { unpublished: true, creativeTextEmitted: !held, rights: held ? "RIGHTS_HOLD" : "STAGED", reasons: held ? ["DEFINITION_HIDDEN"] : [], moderationReviewRequired: true } }; }
