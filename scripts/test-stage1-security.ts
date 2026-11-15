/** Opt-in integration check. Requires an empty disposable schema and explicit marker;
 * never uses DATABASE_URL, .env, migrations, or the client catalog.
 * Run: npx tsx scripts/test-stage1-security.ts
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/prisma/client";
import type { AuthenticatedPrincipal } from "../src/lib/auth";
import type { NormalizedCharacter, NormalizedLorebook } from "../src/lib/importers/types";
import { persistNormalizedCharacter } from "../src/lib/importers/persistence/persist-normalized-character";
import { createImportPreviewJob, saveImportPreviewJob } from "../src/lib/importers/preview-jobs";
import { presentImportResponse } from "../src/lib/importers/presentation";

const client = new PrismaClient({ adapter: new PrismaPg({ host: "127.0.0.1", port: 55439, user: "stage1_test", database: "postgres", password: "", connectionTimeoutMillis: 20000 }) });
const prefix = `stage1-${randomUUID()}`;
const member: AuthenticatedPrincipal = { userId: `${prefix}-member`, username: "member", displayName: null, role: "MEMBER" };
const admin: AuthenticatedPrincipal = { userId: `${prefix}-admin`, username: "admin", displayName: null, role: "ADMIN" };
const conflict = { code: "IMPORT_CONFLICT", status: 409 };
function candidate(label: string, overrides: Partial<NormalizedCharacter> = {}): NormalizedCharacter {
  const externalId = `${prefix}-${label}`;
  return { externalId, platform: "OTHER", sourceUrl: `https://example.invalid/${externalId}`, name: label,
    description: "Synthetic fixture", personality: "Friendly", scenario: null, exampleDialogs: null, avatarUrl: null,
    creator: { externalId: null, name: "Synthetic creator" }, greetings: [{ content: "Hello", position: 0 }],
    tags: [{ name: "Stage1", slug: "stage1" }], lorebookReferences: [], sourceCreatedAt: null, sourceUpdatedAt: null, rawData: {}, ...overrides };
}
async function snapshot() {
  return JSON.stringify(await Promise.all([
    client.character.findMany({ orderBy: { id: "asc" } }), client.characterSource.findMany({ orderBy: { id: "asc" } }),
    client.greeting.findMany({ orderBy: { id: "asc" } }), client.tag.findMany({ orderBy: { id: "asc" } }),
    client.sourceTag.findMany({ orderBy: [{ characterSourceId: "asc" }, { tagId: "asc" }] }), client.characterTag.findMany({}),
    client.lorebook.findMany({ orderBy: { id: "asc" } }), client.lorebookEntry.findMany({ orderBy: { id: "asc" } }),
    client.characterLorebook.findMany({}), client.characterVersion.findMany({ orderBy: { id: "asc" } }),
    client.artworkAsset.findMany({}),
  ]));
}

async function main() {
  const marker = await client.$queryRaw<Array<{ purpose: string }>>`SELECT purpose FROM stage1_fixture_marker`;
  assert.deepEqual(marker, [{ purpose: "disposable-stage1-security" }]);
  assert.equal(await client.user.count(), 0, "Use a fresh disposable fixture, never an existing catalog.");
  for (const principal of [member, admin]) await client.user.create({ data: {
    id: principal.userId, username: principal.username, normalizedUsername: principal.userId,
    passwordHash: "not-a-login-hash", role: principal.role,
  } });
  const original = candidate("original");
  const saved = await persistNormalizedCharacter(original, { principal: member, client });
  const before = await snapshot();
  // Even a forged ADMIN role and the original uploader cannot authorize replacement.
  await assert.rejects(persistNormalizedCharacter({ ...original, name: "overwrite" }, { principal: { ...member, role: "ADMIN" }, client }), conflict);
  await assert.rejects(persistNormalizedCharacter(candidate("attach"), { principal: member, client, targetCharacterId: saved.characterId }), conflict);
  assert.equal(await snapshot(), before);
  const initial = await client.character.findUniqueOrThrow({ where: { id: saved.characterId } });
  const updated = await persistNormalizedCharacter({ ...original, name: "Admin update" }, { principal: admin, client });
  assert.equal(updated.characterId, saved.characterId);
  const afterAdmin = await client.character.findUniqueOrThrow({ where: { id: saved.characterId } });
  assert.equal(afterAdmin.name, "Admin update");
  assert.equal(afterAdmin.firstAddedByUserId, member.userId);
  assert.deepEqual(afterAdmin.publishedAt, initial.publishedAt);
  assert.equal(await client.characterVersion.count({ where: { characterId: saved.characterId } }), 2);
  for (const status of ["BLOCKED", "QUARANTINED", "DELETED", "ACTIVE"] as const) {
    await client.character.update({ where: { id: saved.characterId }, data: { status, publishedAt: null } });
    const unchanged = await snapshot();
    await assert.rejects(persistNormalizedCharacter(original, { principal: member, client }), conflict);
    if (status === "DELETED") await assert.rejects(persistNormalizedCharacter(original, { principal: admin, client }), conflict);
    assert.equal(await snapshot(), unchanged);
    const receipt = { preview: { duplicateAnalysis: { classification: "EXACT_SOURCE", exactCharacterId: saved.characterId,
      candidates: [{ characterId: saved.characterId, name: "SECRET", creatorName: "SECRET", avatarUrl: "SECRET", sources: ["SECRET"] }] },
      moderation: { blocked: true, matches: [{ ruleId: "SECRET", value: "SECRET" }] } }, savedCharacterId: saved.characterId,
      profile: { items: [{ savedCharacterId: saved.characterId, duplicateClassification: "EXACT_SOURCE" }] } };
    const json = JSON.stringify(await presentImportResponse(receipt, member, client));
    assert(!json.includes(saved.characterId) && !json.includes("SECRET") && !json.includes("EXACT_SOURCE"));
  }
  console.log("PASS: create-only, authoritative role, ADMIN versions/attribution/publication, restricted receipts");

  const race = candidate("race");
  const results = await Promise.allSettled(["First", "Second"].map((name) => persistNormalizedCharacter({ ...race, name }, { principal: member, client })));
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  const loser = results.find((r) => r.status === "rejected");
  assert(loser?.status === "rejected"); assert.equal(loser.reason.code, "IMPORT_CONFLICT");
  assert.equal(await client.characterSource.count({ where: { externalId: race.externalId } }), 1);
  console.log("PASS: concurrent MEMBER imports produce one winner and one controlled conflict");

  const book: NormalizedLorebook = { externalId: `${prefix}-book`, platform: "OTHER", title: "Shared book", description: null,
    sourceUrl: "https://example.invalid/book", rawData: {}, entries: [{ externalEntryId: "entry", content: "Original", keys: ["world"],
      category: null, enabled: true, constant: false, insertionOrder: 0, comment: null, caseSensitive: null, activationMode: null,
      activationScript: null, groupWeight: null, rawData: {} }] };
  const withBook = (label: string, embedded = book) => candidate(label, { embeddedLorebooks: [embedded], lorebookReferences: [{ externalId: book.externalId, title: book.title }] });
  book.sourceUrl = `${candidate("book-owner").sourceUrl}#lorebook-${encodeURIComponent(book.externalId)}`;
  await persistNormalizedCharacter(withBook("book-owner"), { principal: admin, client });
  const storedBook = await client.lorebook.findFirstOrThrow({ where: { externalId: book.externalId }, include: { entries: true } });
  await persistNormalizedCharacter(withBook("book-reference"), { principal: member, client });
  await persistNormalizedCharacter(candidate("reference-only", { lorebookReferences: [{ externalId: book.externalId, title: "Untrusted replacement title" }] }), { principal: member, client });
  assert.deepEqual(await client.lorebook.findUnique({ where: { id: storedBook.id }, include: { entries: true } }), storedBook);
  const beforeConflict = await snapshot();
  await assert.rejects(persistNormalizedCharacter(withBook("book-conflict", { ...book, entries: [{ ...book.entries[0], content: "Overwrite" }] }), { principal: member, client }), conflict);
  assert.equal(await snapshot(), beforeConflict);
  console.log("PASS: eligible shared lorebooks are reused unchanged; conflicting content rolls back atomically");

  const session = await client.userSession.create({ data: { userId: member.userId, tokenHash: randomUUID(), expiresAt: new Date(Date.now() + 3600000) } });
  const stale = candidate("stale-preview");
  const preview = await createImportPreviewJob(session.id, stale, "manual-json", { client });
  await persistNormalizedCharacter(stale, { principal: admin, client });
  const beforeSave = await snapshot();
  await assert.rejects(saveImportPreviewJob(session.id, member, preview.previewJobId, { client }), conflict);
  const retained = await client.importPreviewJob.findUniqueOrThrow({ where: { id: preview.previewJobId } });
  assert.equal(retained.consumedAt, null); assert.equal(retained.savedCharacterId, null);
  assert.equal(await snapshot(), beforeSave);
  console.log("PASS: source appearing after preview rejects save without consumption or shared-content mutation");
}
main().finally(() => client.$disconnect()).catch((error: unknown) => { console.error(error); process.exitCode = 1; });
