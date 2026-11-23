import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { Prisma, type PrismaClient } from "../../../../generated/prisma/client";
import { LocalArtworkObjectStore } from "../../artwork/local-store";
import type { ArtworkObjectStore, PromotedArtwork } from "../../artwork/types";
import { prepareArtwork } from "../../artwork/validation";
import { buildVersionFingerprintPayload, canonicalStringify, computeVersionFingerprint } from "../../characters/versions/fingerprint";
import { buildCanonicalCharacterSnapshot } from "../../characters/versions/snapshot";
import { captureInitialVersionInTransaction } from "../../characters/versions/capture";
import type { CharacterLorebookLinkOutput, NormalizedCharacterOutput, NormalizedLorebookOutput, ReconciliationReport } from "../sqlite-contract";
import { readJsonLines } from "./jsonl";

const FILES = { characters: "normalized-characters.jsonl", lorebooks: "normalized-lorebooks.jsonl", links: "character-lorebook-links.jsonl" } as const;
const DEFAULT_CONCURRENCY = 1;
const DEFAULT_MEMORY_BUDGET_BYTES = 256 * 1024 * 1024;
const MAX_CONCURRENCY = 16;
const CHECKPOINT_INTERVAL = 10;

export interface IngestionOptions {
  client: PrismaClient;
  normalizedDirectory: string;
  avatarsDirectory: string;
  artworkDirectory?: string;
  artworkStore?: ArtworkObjectStore;
  actorUserId: string;
  runId?: string;
  stopAfterCharacters?: number;
  failCharacterExternalId?: string;
  artworkConcurrency?: number;
  memoryBudgetBytes?: number;
  signal?: AbortSignal;
}

export interface IngestionSummary {
  runId: string;
  resumed: boolean;
  characters: { processed: number; created: number; existing: number; rightsHeld: number; invalid: number };
  lorebooks: { processed: number; created: number; existing: number; rightsHeld: number; invalid: number };
  links: { processed: number; created: number; existing: number; rightsHeld: number; invalid: number };
  greetingsCreated: number;
  tagsLinked: number;
  artwork: { prepared: number; reused: number; shared: number; missing: number };
  versionsCreated: number;
  exportSkipped: number;
  durationMs: number;
  peakRssBytes: number;
  cpuMs: number;
  cpuUtilizationPercent: number;
  worker: { concurrency: number; memoryBudgetBytes: number; peakEstimatedBytes: number; errors: number; retries: number };
  timingsMs: { artwork: number; database: number; reconciliation: number };
  interrupted: boolean;
}

interface PreparedArtworkResult { promoted: PromotedArtwork | null; shared: boolean; artworkMs: number }

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

export async function computeNormalizedContractFingerprint(directory: string): Promise<string> {
  const digest = createHash("sha256");
  for (const name of [FILES.characters, FILES.lorebooks, FILES.links, "reconciliation-report.json"]) {
    digest.update(`${name}\0`, "utf8");
    for await (const chunk of createReadStream(path.join(directory, name))) digest.update(chunk);
    digest.update("\0", "utf8");
  }
  return digest.digest("hex");
}

function dateOrNull(value: string | null): Date | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
}

function sourceIdentityValid(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 512;
}

function json(value: unknown): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
}

function sourceFilename(root: string, relativePath: string): string {
  if (path.isAbsolute(relativePath) || relativePath.includes("\0")) throw new Error("UNSAFE_ARTWORK_PATH");
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(resolvedRoot, relativePath);
  if (!resolved.startsWith(`${resolvedRoot}${path.sep}`)) throw new Error("UNSAFE_ARTWORK_PATH");
  return resolved;
}

function boundedInteger(value: number | undefined, fallback: number, minimum: number, maximum: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) throw new Error("INVALID_INGESTION_LIMIT");
  return value;
}

function estimateArtworkBytes(value: NormalizedCharacterOutput): number {
  const encoded = value.artwork.byteLength ?? 0;
  const pixels = (value.artwork.width ?? 0) * (value.artwork.height ?? 0);
  return Math.max(8 * 1024 * 1024, encoded * 3 + pixels * 8);
}

export class WeightedMemoryBudget {
  private used = 0;
  private peak = 0;
  private readonly waiters: Array<{ weight: number; resolve: () => void }> = [];

  constructor(readonly capacity: number) {
    if (!Number.isSafeInteger(capacity) || capacity < 32 * 1024 * 1024) throw new Error("INVALID_MEMORY_BUDGET");
  }

  get peakBytes(): number { return this.peak; }

  async acquire(requested: number): Promise<() => void> {
    const weight = Math.min(this.capacity, Math.max(1, Math.ceil(requested)));
    if (this.used + weight > this.capacity) await new Promise<void>((resolve) => this.waiters.push({ weight, resolve }));
    else {
      this.used += weight;
      this.peak = Math.max(this.peak, this.used);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.used -= weight;
      this.drain();
    };
  }

  private drain(): void {
    for (let index = 0; index < this.waiters.length;) {
      const waiter = this.waiters[index];
      if (this.used + waiter.weight > this.capacity) { index += 1; continue; }
      this.waiters.splice(index, 1);
      this.used += waiter.weight;
      this.peak = Math.max(this.peak, this.used);
      waiter.resolve();
    }
  }
}

class ArtworkCoordinator {
  private readonly pending = new Map<string, { sourceSha256: string | null; promise: Promise<{ promoted: PromotedArtwork; artworkMs: number }> }>();

  constructor(private readonly store: ArtworkObjectStore, private readonly avatarsDirectory: string, private readonly memory: WeightedMemoryBudget) {}

  async prepare(value: NormalizedCharacterOutput): Promise<PreparedArtworkResult> {
    if (value.artwork.state !== "VALID" || !value.artwork.relativePath || !value.artwork.detectedMediaType) return { promoted: null, shared: false, artworkMs: 0 };
    const key = value.artwork.relativePath;
    const existing = this.pending.get(key);
    if (existing) {
      if (existing.sourceSha256 !== value.artwork.sourceSha256) throw new Error("SHARED_ARTWORK_SOURCE_CONFLICT");
      return { ...(await existing.promise), shared: true };
    }
    const promise = this.prepareUnique(value).catch((error) => { this.pending.delete(key); throw error; });
    this.pending.set(key, { sourceSha256: value.artwork.sourceSha256, promise });
    return { ...(await promise), shared: false };
  }

  private async prepareUnique(value: NormalizedCharacterOutput): Promise<{ promoted: PromotedArtwork; artworkMs: number }> {
    const release = await this.memory.acquire(estimateArtworkBytes(value));
    const started = performance.now();
    try {
      const bytes = new Uint8Array(await readFile(sourceFilename(this.avatarsDirectory, value.artwork.relativePath!)));
      if (value.artwork.sourceSha256 && sha256(bytes) !== value.artwork.sourceSha256) throw new Error("SOURCE_ARTWORK_SHA_MISMATCH");
      const prepared = await prepareArtwork(bytes, value.artwork.detectedMediaType!);
      const binding = await this.store.putPending({ userSessionId: `sqlite-ingestion:${value.source.externalId}`, bytes: prepared.bytes, metadata: prepared.metadata, expiresAt: new Date(Date.now() + 60 * 60 * 1000) });
      try {
        return { promoted: await this.store.promotePending(binding), artworkMs: performance.now() - started };
      } finally {
        await this.store.deletePending(binding.pendingKey);
      }
    } finally {
      release();
    }
  }
}

function emptySummary(runId: string, resumed: boolean, concurrency: number, memoryBudgetBytes: number): IngestionSummary {
  return {
    runId, resumed,
    characters: { processed: 0, created: 0, existing: 0, rightsHeld: 0, invalid: 0 },
    lorebooks: { processed: 0, created: 0, existing: 0, rightsHeld: 0, invalid: 0 },
    links: { processed: 0, created: 0, existing: 0, rightsHeld: 0, invalid: 0 },
    greetingsCreated: 0, tagsLinked: 0,
    artwork: { prepared: 0, reused: 0, shared: 0, missing: 0 },
    versionsCreated: 0, exportSkipped: 0, durationMs: 0, peakRssBytes: 0, cpuMs: 0, cpuUtilizationPercent: 0,
    worker: { concurrency, memoryBudgetBytes, peakEstimatedBytes: 0, errors: 0, retries: 0 },
    timingsMs: { artwork: 0, database: 0, reconciliation: 0 },
    interrupted: false,
  };
}

async function ensureRecord(client: PrismaClient, data: Prisma.IngestionRecordUncheckedCreateInput): Promise<void> {
  await client.ingestionRecord.upsert({ where: { runId_kind_externalId: { runId: data.runId, kind: data.kind, externalId: data.externalId } }, create: data, update: {} });
}

async function ledgerRightsHold(options: IngestionOptions, summary: IngestionSummary, input: { kind: "CHARACTER" | "LOREBOOK"; externalId: string; payloadSha256: string | null; reasons: string[]; metadata: unknown }): Promise<void> {
  const started = performance.now();
  await options.client.$transaction([
    options.client.ingestionSourceLedger.upsert({
      where: { platform_recordKind_externalId: { platform: "JANITOR_AI", recordKind: input.kind, externalId: input.externalId } },
      create: { platform: "JANITOR_AI", recordKind: input.kind, externalId: input.externalId, payloadSha256: input.payloadSha256, disposition: "RIGHTS_HOLD", restrictionReasons: json(input.reasons), sourceMetadata: json(input.metadata), lastRunId: summary.runId },
      update: { payloadSha256: input.payloadSha256, disposition: "RIGHTS_HOLD", restrictionReasons: json(input.reasons), sourceMetadata: json(input.metadata), lastRunId: summary.runId, lastSeenAt: new Date() },
    }),
    options.client.ingestionRecord.upsert({
      where: { runId_kind_externalId: { runId: summary.runId, kind: input.kind, externalId: input.externalId } },
      create: { runId: summary.runId, kind: input.kind, externalId: input.externalId, payloadSha256: input.payloadSha256, disposition: "RIGHTS_HOLD", detailCode: "RIGHTS_HOLD_LEDGER_ONLY" }, update: {},
    }),
  ]);
  summary.timingsMs.reconciliation += performance.now() - started;
}

async function ingestExportSkipped(options: IngestionOptions, summary: IngestionSummary): Promise<void> {
  let report: ReconciliationReport;
  try { report = JSON.parse(await readFile(path.join(options.normalizedDirectory, "reconciliation-report.json"), "utf8")) as ReconciliationReport; }
  catch { return; }
  const records: Prisma.IngestionRecordCreateManyInput[] = [];
  for (const [reason, count] of Object.entries(report.exportSkipped.byReason)) {
    for (let index = 0; index < count; index += 1) records.push({ runId: summary.runId, kind: "EXPORT_SKIPPED", externalId: `${reason}:${index + 1}`, disposition: "SKIPPED", detailCode: reason.slice(0, 96) });
  }
  const started = performance.now();
  if (records.length > 0) await options.client.ingestionRecord.createMany({ data: records, skipDuplicates: true });
  summary.timingsMs.reconciliation += performance.now() - started;
  summary.exportSkipped = records.length;
}

async function ingestLorebooks(options: IngestionOptions, summary: IngestionSummary): Promise<void> {
  for await (const { line, value } of readJsonLines<NormalizedLorebookOutput>(path.join(options.normalizedDirectory, FILES.lorebooks))) {
    summary.lorebooks.processed += 1;
    const externalId = value?.source?.externalId;
    if (value?.contractVersion !== 1 || !sourceIdentityValid(externalId)) {
      summary.lorebooks.invalid += 1;
      await ensureRecord(options.client, { runId: summary.runId, kind: "LOREBOOK", externalId: externalId || `line:${line}`, disposition: "INVALID", detailCode: "INVALID_NORMALIZED_RECORD" });
      continue;
    }
    if (value.disposition.rights === "RIGHTS_HOLD") {
      await ledgerRightsHold(options, summary, { kind: "LOREBOOK", externalId, payloadSha256: sha256(canonicalStringify(value.source)), reasons: value.disposition.reasons, metadata: { source: value.source, creator: value.creator, disposition: value.disposition } });
      summary.lorebooks.rightsHeld += 1;
      continue;
    }
    const existing = await options.client.lorebook.findUnique({ where: { sourcePlatform_externalId: { sourcePlatform: "JANITOR_AI", externalId } } });
    if (existing) {
      summary.lorebooks.existing += 1;
      await ensureRecord(options.client, { runId: summary.runId, kind: "LOREBOOK", externalId, disposition: "EXISTING", lorebookId: existing.id });
      continue;
    }
    const payloadHash = sha256(canonicalStringify(value));
    const created = await options.client.lorebook.create({ data: { title: value.metadata.title?.trim() || externalId, description: value.metadata.description, externalId, sourcePlatform: "JANITOR_AI", sourceUrl: `https://janitorai.com/lorebooks/${encodeURIComponent(externalId)}`, sourcePayloadSha256: payloadHash, sourceMetadata: json({ creator: value.creator, metadata: value.metadata, script: value.script, scriptKind: value.scriptKind, settings: value.settings, disposition: value.disposition, source: value.source }), rawData: json({ contractVersion: value.contractVersion }), lastSyncedAt: new Date() } });
    summary.lorebooks.created += 1;
    await ensureRecord(options.client, { runId: summary.runId, kind: "LOREBOOK", externalId, payloadSha256: payloadHash, disposition: "CREATED", lorebookId: created.id });
  }
}

async function ingestEligibleCharacter(options: IngestionOptions, summary: IngestionSummary, value: NormalizedCharacterOutput, artwork: ArtworkCoordinator): Promise<void> {
  const externalId = value.source.externalId;
  const existing = await options.client.characterSource.findUnique({ where: { platform_externalId: { platform: "JANITOR_AI", externalId } } });
  if (existing) {
    summary.characters.existing += 1;
    const started = performance.now();
    await ensureRecord(options.client, { runId: summary.runId, kind: "CHARACTER", externalId, payloadSha256: value.source.payloadSha256, disposition: "EXISTING", characterSourceId: existing.id });
    summary.timingsMs.reconciliation += performance.now() - started;
    return;
  }
  const prepared = await artwork.prepare(value);
  summary.timingsMs.artwork += prepared.artworkMs;
  if (prepared.shared) summary.artwork.shared += 1;
  else if (prepared.promoted?.created) summary.artwork.prepared += 1;
  else if (prepared.promoted) summary.artwork.reused += 1;
  else summary.artwork.missing += 1;
  const promoted = prepared.promoted;
  const content = value.creativeContent;
  if (!content) throw new Error("ELIGIBLE_CHARACTER_CONTENT_MISSING");

  const databaseStarted = performance.now();
  let result: { greetingCount: number; tagCount: number } | undefined;
  for (let attempt = 0; attempt < 3; attempt += 1) {
   try {
    result = await options.client.$transaction(async (tx) => {
    if (promoted) {
      const asset = await tx.artworkAsset.upsert({ where: { sha256: promoted.sha256 }, create: { sha256: promoted.sha256, mediaType: promoted.mediaType, byteLength: promoted.byteLength, width: promoted.width, height: promoted.height, storageKey: promoted.storageKey }, update: {} });
      if (asset.mediaType !== promoted.mediaType || asset.byteLength !== promoted.byteLength || asset.width !== promoted.width || asset.height !== promoted.height || asset.storageKey !== promoted.storageKey) throw new Error("ARTWORK_ASSET_CONFLICT");
    }
    const character = await tx.character.create({ data: { name: content.name, normalizedName: content.name.normalize("NFKC").trim().toLocaleLowerCase("en-US"), description: content.description, personality: content.personality, scenario: content.scenario, exampleDialogs: content.exampleDialogs, artworkSha256: promoted?.sha256, status: "QUARANTINED", publishedAt: null, blockedReason: "SQLite migration moderation and publication review required", firstAddedByUserId: options.actorUserId } });
    const source = await tx.characterSource.create({ data: { characterId: character.id, platform: "JANITOR_AI", externalId, externalCreatorId: value.creator.externalId, creatorName: value.creator.name, sourceUrl: value.source.sourceUrl, sourcePayloadSha256: value.source.payloadSha256, sourceCreatedAt: dateOrNull(value.source.sourceCreatedAt), sourceUpdatedAt: dateOrNull(value.source.sourceUpdatedAt), sourceFirstPublishedAt: dateOrNull(value.source.sourceFirstPublishedAt), sourceExportedAt: dateOrNull(value.source.exportedAt), sourceExportVersion: value.source.exportVersion, sourceIsPublic: value.source.flags.isPublic, sourceIsDeleted: value.source.flags.isDeleted, sourceIsForceRemoved: value.source.flags.isForceRemoved, sourceIsNsfw: value.source.flags.isNsfw, sourceShowDefinition: value.source.flags.showDefinition, sourceAvatar: value.artwork.sourceAvatar, sourceRawAvatar: value.artwork.sourceRawAvatar, sourceAvatarFile: value.artwork.relativePath, sourceArtworkSha256: value.artwork.sourceSha256, rawData: json({ creator: value.creator, disposition: value.disposition, chatName: content.chatName, sourceTokenCounts: content.sourceTokenCounts, artworkState: value.artwork.state, artworkWarningCode: value.artwork.warningCode }), firstAddedByUserId: options.actorUserId, lastSyncedAt: new Date(), lastSuccessfulSyncAt: new Date() } });
    if (content.greetings.length > 0) await tx.greeting.createMany({ data: content.greetings.map((greeting) => ({ characterId: character.id, characterSourceId: source.id, externalId: greeting.externalId, sourceKey: greeting.externalId, content: greeting.content, position: greeting.position })) });
    if (content.tags.length > 0) {
      await tx.tag.createMany({ data: content.tags.map((tag) => ({ name: tag.name, slug: tag.slug, normalizedLabel: tag.name.normalize("NFKC").trim().toLocaleLowerCase("en-US") })), skipDuplicates: true });
      const tags = await tx.tag.findMany({ where: { slug: { in: content.tags.map((tag) => tag.slug) } }, select: { id: true, slug: true } });
      const tagIds = new Map(tags.map((tag) => [tag.slug, tag.id]));
      if (tagIds.size !== new Set(content.tags.map((tag) => tag.slug)).size) throw new Error("TAG_RESOLUTION_CONFLICT");
      await tx.characterTag.createMany({ data: content.tags.map((tag) => ({ characterId: character.id, tagId: tagIds.get(tag.slug)! })), skipDuplicates: true });
      await tx.sourceTag.createMany({ data: content.tags.map((tag) => ({ characterSourceId: source.id, tagId: tagIds.get(tag.slug)!, rawLabel: tag.name, normalizedLabel: tag.name.normalize("NFKC").trim().toLocaleLowerCase("en-US"), externalId: tag.externalId, origin: tag.origin })), skipDuplicates: true });
    }
    if (options.failCharacterExternalId === externalId) throw new Error("SIMULATED_TRANSACTION_FAILURE");
    await tx.ingestionRecord.upsert({ where: { runId_kind_externalId: { runId: summary.runId, kind: "CHARACTER", externalId } }, create: { runId: summary.runId, kind: "CHARACTER", externalId, payloadSha256: value.source.payloadSha256, disposition: "CREATED", characterSourceId: source.id, detailCode: promoted ? null : "ARTWORK_UNAVAILABLE" }, update: {} });
    return { greetingCount: content.greetings.length, tagCount: content.tags.length };
    }, { maxWait: 30_000, timeout: 30_000 });
    break;
   } catch (error) {
    if (attempt >= 2 || !isTransientTransactionError(error)) throw error;
    summary.worker.retries += 1;
    await new Promise((resolve) => setTimeout(resolve, 100 * (attempt + 1)));
   }
  }
  if (!result) throw new Error("INGESTION_TRANSACTION_RETRY_EXHAUSTED");
  summary.timingsMs.database += performance.now() - databaseStarted;
  summary.characters.created += 1;
  summary.greetingsCreated += result.greetingCount;
  summary.tagsLinked += result.tagCount;
}

function isTransientTransactionError(error: unknown): boolean {
  const code = error && typeof error === "object" && "code" in error ? String((error as { code: unknown }).code) : "";
  const message = error instanceof Error ? error.message : "";
  return code === "P2028" || code === "P2034" || /Unable to start a transaction in the given time|write conflict|deadlock/i.test(message);
}

async function ingestRightsHeldCharacter(options: IngestionOptions, summary: IngestionSummary, value: NormalizedCharacterOutput): Promise<void> {
  await ledgerRightsHold(options, summary, { kind: "CHARACTER", externalId: value.source.externalId, payloadSha256: value.source.payloadSha256, reasons: value.disposition.reasons, metadata: { source: value.source, creator: value.creator, artwork: { sourceAvatar: value.artwork.sourceAvatar, sourceRawAvatar: value.artwork.sourceRawAvatar, relativePath: value.artwork.relativePath, sourceSha256: value.artwork.sourceSha256, detectedMediaType: value.artwork.detectedMediaType }, disposition: value.disposition } });
  summary.characters.rightsHeld += 1;
}

async function checkpoint(options: IngestionOptions, summary: IngestionSummary): Promise<void> {
  await options.client.ingestionRun.update({ where: { id: summary.runId }, data: { checkpoint: json({ phase: "CHARACTERS", processed: summary.characters.processed, created: summary.characters.created, rightsHeld: summary.characters.rightsHeld, invalid: summary.characters.invalid }) } });
}

async function ingestCharacters(options: IngestionOptions, summary: IngestionSummary, artwork: ArtworkCoordinator): Promise<void> {
  const file = path.join(options.normalizedDirectory, FILES.characters);
  let eligibleLimit = 0;
  for await (const { line, value } of readJsonLines<NormalizedCharacterOutput>(file)) {
    if (options.signal?.aborted || (options.stopAfterCharacters !== undefined && summary.characters.processed >= options.stopAfterCharacters)) { summary.interrupted = true; break; }
    summary.characters.processed += 1;
    const externalId = value?.source?.externalId;
    if (value?.contractVersion !== 1 || !sourceIdentityValid(externalId) || value.source.platform !== "JANITOR_AI") {
      summary.characters.invalid += 1;
      await ensureRecord(options.client, { runId: summary.runId, kind: "CHARACTER", externalId: externalId || `line:${line}`, disposition: "INVALID", detailCode: "INVALID_NORMALIZED_RECORD" });
      continue;
    }
    if (value.disposition.rights === "RIGHTS_HOLD") await ingestRightsHeldCharacter(options, summary, value);
    else eligibleLimit += 1;
    if (summary.characters.processed % CHECKPOINT_INTERVAL === 0) await checkpoint(options, summary);
  }
  if (summary.interrupted) { await checkpoint(options, summary); return; }

  const active = new Set<Promise<void>>();
  let completedSinceCheckpoint = 0;
  let fatalError: unknown;
  const schedule = (value: NormalizedCharacterOutput) => {
    const task = ingestEligibleCharacter(options, summary, value, artwork)
      .catch(async (error) => {
        if (options.failCharacterExternalId === value.source.externalId) { fatalError = error; return; }
        summary.characters.invalid += 1;
        summary.worker.errors += 1;
        const started = performance.now();
        await ensureRecord(options.client, { runId: summary.runId, kind: "CHARACTER", externalId: value.source.externalId, payloadSha256: value.source.payloadSha256, disposition: "INVALID", detailCode: error instanceof Error ? error.message.slice(0, 96) : "INGESTION_FAILED" });
        summary.timingsMs.reconciliation += performance.now() - started;
      })
      .finally(async () => {
        active.delete(task);
        completedSinceCheckpoint += 1;
        if (completedSinceCheckpoint >= CHECKPOINT_INTERVAL) { completedSinceCheckpoint = 0; await checkpoint(options, summary); }
      });
    active.add(task);
  };

  let eligibleScheduled = 0;
  for await (const { value } of readJsonLines<NormalizedCharacterOutput>(file)) {
    if (eligibleScheduled >= eligibleLimit) break;
    if (fatalError) break;
    if (options.signal?.aborted) { summary.interrupted = true; break; }
    if (value?.contractVersion !== 1 || !sourceIdentityValid(value.source?.externalId) || value.source.platform !== "JANITOR_AI" || value.disposition.rights === "RIGHTS_HOLD") continue;
    while (active.size >= summary.worker.concurrency) await Promise.race(active);
    if (fatalError) break;
    schedule(value);
    eligibleScheduled += 1;
  }
  await Promise.all(active);
  if (fatalError) throw fatalError;
  await checkpoint(options, summary);
}

async function ingestLinks(options: IngestionOptions, summary: IngestionSummary): Promise<void> {
  for await (const { line, value } of readJsonLines<CharacterLorebookLinkOutput>(path.join(options.normalizedDirectory, FILES.links))) {
    summary.links.processed += 1;
    const characterExternalId = value?.character?.externalId;
    const lorebookExternalId = value?.lorebook?.externalId;
    const recordId = `${characterExternalId || `line:${line}`}::${lorebookExternalId || "missing"}`;
    if (!sourceIdentityValid(characterExternalId) || !sourceIdentityValid(lorebookExternalId)) {
      summary.links.invalid += 1;
      await ensureRecord(options.client, { runId: summary.runId, kind: "CHARACTER_LOREBOOK", externalId: recordId, disposition: "INVALID", detailCode: "INVALID_RELATIONSHIP" });
      continue;
    }
    const deferred = await options.client.ingestionDeferredLink.upsert({
      where: { platform_characterExternalId_lorebookExternalId: { platform: "JANITOR_AI", characterExternalId, lorebookExternalId } },
      create: { platform: "JANITOR_AI", characterExternalId, lorebookExternalId, firstRunId: summary.runId, lastRunId: summary.runId },
      update: { lastRunId: summary.runId },
    });
    const [source, lorebook, held] = await Promise.all([
      options.client.characterSource.findUnique({ where: { platform_externalId: { platform: "JANITOR_AI", externalId: characterExternalId } } }),
      options.client.lorebook.findUnique({ where: { sourcePlatform_externalId: { sourcePlatform: "JANITOR_AI", externalId: lorebookExternalId } } }),
      options.client.ingestionSourceLedger.findUnique({ where: { platform_recordKind_externalId: { platform: "JANITOR_AI", recordKind: "CHARACTER", externalId: characterExternalId } }, select: { disposition: true } }),
    ]);
    if (source || lorebook) await options.client.ingestionDeferredLink.update({ where: { id: deferred.id }, data: { characterSourceId: source?.id, lorebookId: lorebook?.id, lastRunId: summary.runId } });
    if (!source && held?.disposition === "RIGHTS_HOLD") {
      summary.links.rightsHeld += 1;
      await options.client.ingestionDeferredLink.update({ where: { id: deferred.id }, data: { rightsHeld: true, resolvedAt: new Date(), lastRunId: summary.runId } });
      await ensureRecord(options.client, { runId: summary.runId, kind: "CHARACTER_LOREBOOK", externalId: recordId, disposition: "SKIPPED", detailCode: "RIGHTS_HOLD_CHARACTER", lorebookId: lorebook?.id });
      continue;
    }
    if (!source || !lorebook) {
      summary.links.invalid += 1;
      await ensureRecord(options.client, { runId: summary.runId, kind: "CHARACTER_LOREBOOK", externalId: recordId, disposition: "INVALID", detailCode: "BROKEN_RELATIONSHIP", characterSourceId: source?.id, lorebookId: lorebook?.id });
      continue;
    }
    const existing = await options.client.characterLorebook.findUnique({ where: { characterId_lorebookId: { characterId: source.characterId, lorebookId: lorebook.id } } });
    if (existing) summary.links.existing += 1;
    else { await options.client.characterLorebook.create({ data: { characterId: source.characterId, lorebookId: lorebook.id } }); summary.links.created += 1; }
    await options.client.ingestionDeferredLink.update({ where: { id: deferred.id }, data: { characterSourceId: source.id, lorebookId: lorebook.id, resolvedAt: new Date(), rightsHeld: false, lastRunId: summary.runId } });
    await ensureRecord(options.client, { runId: summary.runId, kind: "CHARACTER_LOREBOOK", externalId: recordId, disposition: existing ? "EXISTING" : "LINKED", characterSourceId: source.id, lorebookId: lorebook.id });
  }
}

async function reconcileDeferredLinks(options: IngestionOptions, summary: IngestionSummary): Promise<void> {
  let cursor: string | undefined;
  do {
    const pending = await options.client.ingestionDeferredLink.findMany({ where: { resolvedAt: null }, orderBy: { id: "asc" }, take: 500, ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}) });
    if (pending.length === 0) break;
    for (const deferred of pending) {
      const [source, lorebook, held] = await Promise.all([
        options.client.characterSource.findUnique({ where: { platform_externalId: { platform: "JANITOR_AI", externalId: deferred.characterExternalId } } }),
        options.client.lorebook.findUnique({ where: { sourcePlatform_externalId: { sourcePlatform: "JANITOR_AI", externalId: deferred.lorebookExternalId } } }),
        options.client.ingestionSourceLedger.findUnique({ where: { platform_recordKind_externalId: { platform: "JANITOR_AI", recordKind: "CHARACTER", externalId: deferred.characterExternalId } }, select: { disposition: true } }),
      ]);
      if (!source && held?.disposition === "RIGHTS_HOLD") {
        await options.client.ingestionDeferredLink.update({ where: { id: deferred.id }, data: { rightsHeld: true, resolvedAt: new Date(), lastRunId: summary.runId, lorebookId: lorebook?.id } });
      } else if (source && lorebook) {
        const created = await options.client.characterLorebook.createMany({ data: [{ characterId: source.characterId, lorebookId: lorebook.id }], skipDuplicates: true });
        summary.links.created += created.count;
        await options.client.ingestionDeferredLink.update({ where: { id: deferred.id }, data: { characterSourceId: source.id, lorebookId: lorebook.id, resolvedAt: new Date(), lastRunId: summary.runId } });
      }
    }
    cursor = pending.at(-1)?.id;
  } while (cursor);
}

async function captureBaselines(options: IngestionOptions, summary: IngestionSummary): Promise<void> {
  let cursor: string | undefined;
  do {
    const sources = await options.client.characterSource.findMany({ where: { platform: "JANITOR_AI", character: { status: "QUARANTINED" }, deferredLorebookLinks: { none: { resolvedAt: null } } }, take: 250, orderBy: { id: "asc" }, ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}), include: { character: { include: { greetings: true, tags: { include: { tag: true } }, lorebooks: { include: { lorebook: true } }, versions: { orderBy: { versionNumber: "asc" } } } } } });
    if (sources.length === 0) break;
    for (const source of sources) {
    const input = { name: source.character.name, description: source.character.description, personality: source.character.personality, scenario: source.character.scenario, exampleDialogs: source.character.exampleDialogs, artworkSha256: source.character.artworkSha256, tokenCount: source.character.tokenCount, permanentTokenCount: source.character.permanentTokenCount, createdAt: source.character.createdAt, greetings: source.character.greetings, tags: source.character.tags.map(({ tag }) => tag), lorebooks: source.character.lorebooks.map(({ lorebook }) => ({ externalId: lorebook.externalId, title: lorebook.title, description: lorebook.description, sourcePlatform: lorebook.sourcePlatform, sourceUrl: lorebook.sourceUrl, entries: [] })), sources: [{ platform: source.platform, externalId: source.externalId, sourceUrl: source.sourceUrl, externalCreatorId: source.externalCreatorId, creatorName: source.creatorName, sourceCreatedAt: source.sourceCreatedAt, sourceUpdatedAt: source.sourceUpdatedAt }] };
    const snapshot = buildCanonicalCharacterSnapshot(input);
    const fingerprint = computeVersionFingerprint(buildVersionFingerprintPayload(input));
    const started = performance.now();
    const existing = source.character.versions;
    if (existing.length === 0) {
      await options.client.$transaction(async (tx) => captureInitialVersionInTransaction(tx, { characterId: source.characterId, origin: "BASELINE", candidateSnapshot: snapshot, candidateFingerprint: fingerprint, changeSummary: "SQLite migration baseline", createdById: options.actorUserId }), { maxWait: 30_000, timeout: 30_000 });
      summary.versionsCreated += 1;
    } else if (existing.length === 1 && existing[0].origin === "BASELINE" && existing[0].changeSummary === "SQLite migration baseline" && existing[0].fingerprint !== fingerprint) {
      await options.client.characterVersion.update({ where: { id: existing[0].id }, data: { snapshot: json(snapshot), fingerprint, artworkSha256: source.character.artworkSha256, tokenCount: source.character.tokenCount, permanentTokenCount: source.character.permanentTokenCount } });
    }
    summary.timingsMs.database += performance.now() - started;
    }
    cursor = sources.at(-1)?.id;
  } while (cursor);
}

export async function ingestNormalizedSqliteExport(options: IngestionOptions): Promise<IngestionSummary> {
  const started = performance.now();
  const initialUsage = process.resourceUsage();
  const concurrency = boundedInteger(options.artworkConcurrency, DEFAULT_CONCURRENCY, 1, MAX_CONCURRENCY);
  const memoryBudgetBytes = boundedInteger(options.memoryBudgetBytes, DEFAULT_MEMORY_BUDGET_BYTES, 32 * 1024 * 1024, 4 * 1024 * 1024 * 1024);
  const actor = await options.client.user.findUnique({ where: { id: options.actorUserId }, select: { id: true } });
  if (!actor) throw new Error("INGESTION_ACTOR_NOT_FOUND");
  const fingerprint = await computeNormalizedContractFingerprint(options.normalizedDirectory);
  let resumed = false;
  let run;
  if (options.runId) {
    run = await options.client.ingestionRun.findUnique({ where: { id: options.runId } });
    if (!run) throw new Error("INGESTION_RUN_NOT_FOUND");
    if (run.sourceFingerprint !== fingerprint || run.sourceFormatVersion !== 1) throw new Error("INGESTION_SOURCE_FINGERPRINT_MISMATCH");
    resumed = true;
    await options.client.ingestionRun.update({ where: { id: run.id }, data: { status: "RUNNING", failureCode: null, completedAt: null } });
  } else {
    run = await options.client.ingestionRun.create({ data: { sourceKind: "JANITOR_AI_SQLITE_CONTRACT_V1", sourceFingerprint: fingerprint, sourceFormatVersion: 1, checkpoint: json({ phase: "START", processed: 0 }) } });
  }
  const summary = emptySummary(run.id, resumed, concurrency, memoryBudgetBytes);
  const memory = new WeightedMemoryBudget(memoryBudgetBytes);
  const artworkStore = options.artworkStore ?? new LocalArtworkObjectStore(options.artworkDirectory);
  const artwork = new ArtworkCoordinator(artworkStore, options.avatarsDirectory, memory);
  const finishMetrics = () => {
    const usage = process.resourceUsage();
    summary.durationMs = Math.round(performance.now() - started);
    summary.peakRssBytes = usage.maxRSS * 1024;
    summary.cpuMs = Math.round((usage.userCPUTime + usage.systemCPUTime - initialUsage.userCPUTime - initialUsage.systemCPUTime) / 1000);
    summary.cpuUtilizationPercent = summary.durationMs > 0 ? Math.round((summary.cpuMs / summary.durationMs) * 10_000) / 100 : 0;
  };
  try {
    await ingestExportSkipped(options, summary);
    await ingestLorebooks(options, summary);
    await ingestCharacters(options, summary, artwork);
    summary.worker.peakEstimatedBytes = memory.peakBytes;
    if (!summary.interrupted) {
      await ingestLinks(options, summary);
      await reconcileDeferredLinks(options, summary);
      await captureBaselines(options, summary);
      finishMetrics();
      await options.client.ingestionRun.update({ where: { id: run.id }, data: { status: "COMPLETED", completedAt: new Date(), checkpoint: json({ phase: "COMPLETED" }), summary: json(summary) } });
    } else {
      finishMetrics();
      await options.client.ingestionRun.update({ where: { id: run.id }, data: { checkpoint: json({ phase: "INTERRUPTED", processed: summary.characters.processed }), summary: json(summary) } });
    }
    return summary;
  } catch (error) {
    finishMetrics();
    summary.worker.peakEstimatedBytes = memory.peakBytes;
    await options.client.ingestionRun.update({ where: { id: run.id }, data: { status: "FAILED", failureCode: error instanceof Error ? error.message.slice(0, 96) : "UNKNOWN", summary: json(summary) } });
    throw error;
  }
}
