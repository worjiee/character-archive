import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { link, mkdir, mkdtemp, readFile, rm, stat, statfs, writeFile } from "node:fs/promises";
import path from "node:path";
import { Prisma, type PrismaClient } from "../../../generated/prisma/client";
import { prepareArtwork } from "../artwork/validation";
import type { ArtworkObjectStore } from "../artwork/types";
import { readJsonLines } from "../importers/sqlite-ingestion/jsonl";
import { computeNormalizedContractFingerprint, ingestNormalizedSqliteExport, type IngestionSummary } from "../importers/sqlite-ingestion";
import { validateAvatarRelativePath, type NormalizedCharacterOutput, type ReconciliationReport } from "../importers/sqlite-contract";
import { materializeVerifiedBundle } from "../migration-transport/bundle";
import type { MigrationStagingStorage } from "../migration-transport/staging";
import type { BatchManifestV1 } from "../migration-protocol";

const DEFAULT_LEASE_MS = 30_000;
const DEFAULT_HEARTBEAT_MS = 5_000;

export interface MigrationPersistenceWorkerOptions {
  client: PrismaClient;
  staging: MigrationStagingStorage;
  sessionId: string;
  actorUserId: string;
  workRoot: string;
  artworkDirectory?: string;
  artworkStore?: ArtworkObjectStore;
  workerId?: string;
  leaseMs?: number;
  heartbeatMs?: number;
  artworkConcurrency?: number;
  memoryBudgetBytes?: number;
  memoryHardLimitBytes?: number;
  temporaryDiskBudgetBytes?: number;
  minimumFreeDiskBytes?: number;
  batchLeaseWindow?: number;
  maximumSessionRecords?: number;
  maximumSessionBytes?: number;
  maximumSessionBatches?: number;
  signal?: AbortSignal;
  failAfterIngestion?: boolean;
}

export interface MigrationWorkerResult {
  sessionId: string;
  runId: string;
  batchCount: number;
  resumed: boolean;
  summary: IngestionSummary;
  durationMs: number;
  retries: number;
}

export class MigrationWorkerError extends Error {
  constructor(readonly code: string) { super(code); this.name = "MigrationWorkerError"; }
}

export function enforceMemoryThreshold(currentRssBytes: number, hardLimitBytes: number): void {
  if (!Number.isSafeInteger(hardLimitBytes) || hardLimitBytes < 128 * 1024 * 1024) throw new MigrationWorkerError("MIGRATION_WORKER_LIMIT_INVALID");
  if (currentRssBytes > hardLimitBytes) throw new MigrationWorkerError("MIGRATION_MEMORY_LIMIT_EXCEEDED");
}

export async function persistRemoteMigrationSession(options: MigrationPersistenceWorkerOptions): Promise<MigrationWorkerResult> {
  const started = performance.now();
  const workerId = options.workerId ?? `worker-${randomUUID()}`;
  const leaseMs = bounded(options.leaseMs, DEFAULT_LEASE_MS, 5_000, 10 * 60_000);
  const heartbeatMs = bounded(options.heartbeatMs, DEFAULT_HEARTBEAT_MS, 1_000, Math.max(1_000, Math.floor(leaseMs / 2)));
  const leaseWindow = bounded(options.batchLeaseWindow, 4, 1, 16);
  const workRoot = path.resolve(options.workRoot); const artworkDirectory = options.artworkDirectory ? path.resolve(options.artworkDirectory) : undefined;
  await mkdir(workRoot, { recursive: true, mode: 0o700 }); if (artworkDirectory) await mkdir(artworkDirectory, { recursive: true, mode: 0o700 });
  const session = await options.client.remoteMigrationSession.findUnique({ where: { id: options.sessionId }, include: { batches: { orderBy: { sequence: "asc" }, include: { uploads: true } }, ingestionRun: true } });
  if (!session || !session.sealedAt) throw new MigrationWorkerError("MIGRATION_SESSION_NOT_SEALED");
  if (session.status === "COMPLETED" && session.committedAt && session.ingestionRun?.status === "COMPLETED") {
    return { sessionId: session.id, runId: session.ingestionRun.id, batchCount: session.batches.length, resumed: true, summary: session.ingestionRun.summary as unknown as IngestionSummary, durationMs: Math.round(performance.now() - started), retries: 0 };
  }
  if (session.status !== "ACTIVE") throw new MigrationWorkerError("MIGRATION_SESSION_NOT_SEALED");
  if (session.batches.length < 1 || session.batches.some((batch, index) => batch.sequence !== index || !["PERSISTING", "RETRYABLE"].includes(batch.state))) throw new MigrationWorkerError("MIGRATION_BATCH_SET_NOT_READY");
  assertSessionBounds(session, options);
  await preflightDisk(workRoot, Number(session.bytesReserved), options);
  const memoryHardLimit = bounded(options.memoryHardLimitBytes, 1024 * 1024 * 1024, 128 * 1024 * 1024, 16 * 1024 * 1024 * 1024);
  enforceMemoryThreshold(process.memoryUsage().rss, memoryHardLimit);
  await acquireSessionLease(options.client, session.id, workerId, leaseMs);

  const controller = new AbortController(); let heartbeatError: unknown; let heartbeatRunning = false;
  if (options.signal?.aborted) controller.abort();
  const heartbeat = async () => { if (heartbeatRunning) return; heartbeatRunning = true; try { const updated = await options.client.migrationSessionLease.updateMany({ where: { sessionId: session.id, leaseOwner: workerId }, data: { heartbeatAt: new Date(), expiresAt: new Date(Date.now() + leaseMs) } }); if (updated.count !== 1) throw new MigrationWorkerError("MIGRATION_LEASE_LOST"); } catch (error) { heartbeatError = error; controller.abort(); } finally { heartbeatRunning = false; } };
  const timer = setInterval(() => void heartbeat(), heartbeatMs); timer.unref();
  const memoryTimer = setInterval(() => { try { enforceMemoryThreshold(process.memoryUsage().rss, memoryHardLimit); } catch (error) { heartbeatError = error; controller.abort(); } }, 500); memoryTimer.unref();
  const abort = () => controller.abort(); options.signal?.addEventListener("abort", abort, { once: true });
  let workspace: string | null = null;
  try {
    workspace = await mkdtemp(path.join(workRoot, `session-${session.id}-`));
    await writeFile(path.join(workspace, ".migration-workspace.json"), JSON.stringify({ sessionId: session.id, workerId, createdAt: new Date().toISOString() }), { mode: 0o600, flag: "wx" });
    const normalizedDirectory = path.join(workspace, "normalized"); const avatarsDirectory = path.join(workspace, "avatars");
    await mkdir(normalizedDirectory, { recursive: true, mode: 0o700 }); await mkdir(avatarsDirectory, { recursive: true, mode: 0o700 });
    for (const name of ["normalized-characters.jsonl", "normalized-lorebooks.jsonl", "character-lorebook-links.jsonl"]) await writeFile(path.join(normalizedDirectory, name), "", { mode: 0o600, flag: "wx" });
    for (let start = 0; start < session.batches.length; start += leaseWindow) {
      const window = session.batches.slice(start, start + leaseWindow); const acquired: string[] = [];
      try {
        for (const batch of window) {
          if (controller.signal.aborted) throw heartbeatError ?? new MigrationWorkerError("MIGRATION_WORKER_INTERRUPTED");
          await acquireLease(options.client, batch.id, workerId, leaseMs); acquired.push(batch.id);
        }
        for (const batch of window) {
          if (controller.signal.aborted) throw heartbeatError ?? new MigrationWorkerError("MIGRATION_WORKER_INTERRUPTED");
          const upload = batch.uploads.find((value) => value.kind === "BUNDLE" && value.state === "VERIFIED");
          if (!upload) throw new MigrationWorkerError("MIGRATION_VERIFIED_BUNDLE_MISSING");
          const bundlePath = path.join(workspace, `.bundle-${String(batch.sequence).padStart(6, "0")}`);
          await options.staging.materialize(upload.stagingKey, bundlePath); await verifyStagedUpload(bundlePath, upload.declaredSha256, Number(upload.declaredByteLength));
          const verification = await materializeVerifiedBundle(bundlePath, workspace); await rm(bundlePath, { force: true }); const manifest = batch.manifest as unknown as BatchManifestV1;
          if (verification.normalizedRecords !== manifest.records.total || verification.artworkObjects !== manifest.artwork.objectCount || verification.artworkBytes !== manifest.artwork.byteLength || verification.artworkManifestSha256 !== manifest.artwork.manifestSha256 || verification.payloadSha256 !== manifest.payload.sha256) throw new MigrationWorkerError("MIGRATION_BUNDLE_MANIFEST_MISMATCH");
        }
        await options.client.remoteMigrationSession.update({ where: { id: session.id }, data: { workerCheckpoint: { phase: "MATERIALIZED", throughSequence: window.at(-1)!.sequence, totalBatches: session.batches.length } } });
      } finally { await releaseLeases(options.client, acquired, workerId); }
    }
    const expected = expectedCounts(session.batches.map((batch) => batch.manifest as unknown as BatchManifestV1));
    await validateWorkspace(normalizedDirectory, avatarsDirectory, path.join(workspace, "objects"), expected);
    const fingerprint = await computeNormalizedContractFingerprint(normalizedDirectory);
    let runId = session.ingestionRunId; const resumed = !!runId;
    if (!runId) {
      const run = await options.client.$transaction(async (tx) => {
        const created = await tx.ingestionRun.create({ data: { sourceKind: "JANITOR_AI_REMOTE_BUNDLE_V1", sourceFingerprint: fingerprint, sourceFormatVersion: 1, checkpoint: { phase: "START", processed: 0 } } });
        const linked = await tx.remoteMigrationSession.updateMany({ where: { id: session.id, ingestionRunId: null }, data: { ingestionRunId: created.id } });
        if (linked.count !== 1) throw new MigrationWorkerError("MIGRATION_INGESTION_RUN_CONFLICT");
        return created;
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
      runId = run.id;
    }
    const summary = await ingestNormalizedSqliteExport({ client: options.client, normalizedDirectory, avatarsDirectory, artworkDirectory, artworkStore: options.artworkStore, actorUserId: options.actorUserId, runId, artworkConcurrency: options.artworkConcurrency, memoryBudgetBytes: options.memoryBudgetBytes, signal: controller.signal });
    if (summary.interrupted || heartbeatError) throw heartbeatError ?? new MigrationWorkerError("MIGRATION_WORKER_INTERRUPTED");
    await assertReconciled(options.client, runId, expected, summary);
    if (options.failAfterIngestion) throw new MigrationWorkerError("SIMULATED_POST_INGESTION_FAILURE");
    await options.client.$transaction(async (tx) => {
      const run = await tx.ingestionRun.findUnique({ where: { id: runId! }, select: { status: true } }); if (run?.status !== "COMPLETED") throw new MigrationWorkerError("MIGRATION_INGESTION_NOT_DURABLE");
      const ids = session.batches.map((batch) => batch.id); const updated = await tx.migrationBatch.updateMany({ where: { id: { in: ids }, state: { in: ["PERSISTING", "RETRYABLE"] } }, data: { state: "COMMITTED", resumeState: null, failureCode: null, committedAt: new Date() } }); if (updated.count !== ids.length) throw new MigrationWorkerError("MIGRATION_BATCH_COMMIT_CONFLICT");
      await tx.remoteMigrationSession.update({ where: { id: session.id }, data: { status: "COMPLETED", committedAt: new Date(), lastActivityAt: new Date(), workerCheckpoint: { phase: "COMMITTED", totalBatches: ids.length } } });
      await tx.migrationSessionLease.deleteMany({ where: { sessionId: session.id, leaseOwner: workerId } });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    await rm(workspace, { recursive: true, force: true }); workspace = null;
    return { sessionId: session.id, runId, batchCount: session.batches.length, resumed, summary, durationMs: Math.round(performance.now() - started), retries: summary.worker.retries };
  } catch (error) {
    await options.client.migrationBatch.updateMany({ where: { sessionId: session.id, state: { in: ["PERSISTING", "RETRYABLE"] } }, data: { state: "RETRYABLE", resumeState: "PERSISTING", failureCode: failureCode(error) } });
    throw error;
  } finally {
    clearInterval(timer); clearInterval(memoryTimer); options.signal?.removeEventListener("abort", abort); await options.client.migrationSessionLease.deleteMany({ where: { sessionId: session.id, leaseOwner: workerId } });
  }
}

async function acquireSessionLease(client: PrismaClient, sessionId: string, workerId: string, leaseMs: number): Promise<void> {
  const now = new Date(); const expiresAt = new Date(now.getTime() + leaseMs);
  const rows = await client.$queryRaw<Array<{ sessionId: string }>>(Prisma.sql`
    INSERT INTO "MigrationSessionLease" ("sessionId", "leaseOwner", "attempt", "acquiredAt", "heartbeatAt", "expiresAt")
    VALUES (${sessionId}, ${workerId}, 1, ${now}, ${now}, ${expiresAt})
    ON CONFLICT ("sessionId") DO UPDATE SET "leaseOwner" = EXCLUDED."leaseOwner", "attempt" = "MigrationSessionLease"."attempt" + 1, "acquiredAt" = EXCLUDED."acquiredAt", "heartbeatAt" = EXCLUDED."heartbeatAt", "expiresAt" = EXCLUDED."expiresAt"
    WHERE "MigrationSessionLease"."expiresAt" <= ${now}
    RETURNING "sessionId"
  `);
  if (rows.length !== 1) throw new MigrationWorkerError("MIGRATION_SESSION_LEASE_UNAVAILABLE");
}

async function acquireLease(client: PrismaClient, batchId: string, workerId: string, leaseMs: number): Promise<void> {
  const now = new Date(); const expiresAt = new Date(now.getTime() + leaseMs);
  const rows = await client.$queryRaw<Array<{ batchId: string }>>(Prisma.sql`
    INSERT INTO "MigrationBatchLease" ("batchId", "leaseOwner", "attempt", "acquiredAt", "heartbeatAt", "expiresAt")
    VALUES (${batchId}, ${workerId}, 1, ${now}, ${now}, ${expiresAt})
    ON CONFLICT ("batchId") DO UPDATE SET
      "leaseOwner" = EXCLUDED."leaseOwner", "attempt" = "MigrationBatchLease"."attempt" + 1,
      "acquiredAt" = EXCLUDED."acquiredAt", "heartbeatAt" = EXCLUDED."heartbeatAt", "expiresAt" = EXCLUDED."expiresAt"
    WHERE "MigrationBatchLease"."expiresAt" <= ${now}
    RETURNING "batchId"
  `);
  if (rows.length !== 1) throw new MigrationWorkerError("MIGRATION_BATCH_LEASE_UNAVAILABLE");
}

async function releaseLeases(client: PrismaClient, batchIds: string[], workerId: string): Promise<void> { if (batchIds.length) await client.migrationBatchLease.deleteMany({ where: { batchId: { in: batchIds }, leaseOwner: workerId } }); }

async function validateWorkspace(normalized: string, avatars: string, objects: string, expected: ExpectedCounts): Promise<void> {
  const actual = { characters: 0, lorebooks: 0, characterLorebookLinks: 0, exportSkipped: 0 };
  const identities = new Set<string>();
  for await (const { value } of readJsonLines<NormalizedCharacterOutput>(path.join(normalized, "normalized-characters.jsonl"))) {
    actual.characters += 1; const externalId = value?.source?.externalId;
    if (value?.contractVersion !== 1 || value.source?.platform !== "JANITOR_AI" || typeof externalId !== "string" || identities.has(`character:${externalId}`)) throw new MigrationWorkerError("MIGRATION_NORMALIZED_CHARACTER_INVALID"); identities.add(`character:${externalId}`);
    if (value.disposition.rights === "RIGHTS_HOLD") { if (value.creativeContent !== null || value.disposition.creativeTextEmitted) throw new MigrationWorkerError("MIGRATION_RESTRICTED_CONTENT_LEAK"); continue; }
    if (!value.creativeContent || !value.disposition.creativeTextEmitted) throw new MigrationWorkerError("MIGRATION_ELIGIBLE_CONTENT_MISSING");
    await materializeArtwork(value, avatars, objects);
  }
  for await (const { value } of readJsonLines<Record<string, unknown>>(path.join(normalized, "normalized-lorebooks.jsonl"))) { actual.lorebooks += 1; const source = value.source as { externalId?: unknown } | undefined; const id = source?.externalId; if (typeof id !== "string" || identities.has(`lorebook:${id}`)) throw new MigrationWorkerError("MIGRATION_NORMALIZED_LOREBOOK_INVALID"); identities.add(`lorebook:${id}`); }
  for await (const row of readJsonLines(path.join(normalized, "character-lorebook-links.jsonl"))) { if (row.line > 0) actual.characterLorebookLinks += 1; }
  let report: ReconciliationReport; try { report = JSON.parse(await readFile(path.join(normalized, "reconciliation-report.json"), "utf8")) as ReconciliationReport; } catch { throw new MigrationWorkerError("MIGRATION_RECONCILIATION_REPORT_MISSING"); }
  actual.exportSkipped = Object.values(report.exportSkipped.byReason).reduce((sum, count) => sum + count, 0);
  if (Object.keys(actual).some((key) => actual[key as keyof typeof actual] !== expected[key as keyof ExpectedCounts])) throw new MigrationWorkerError("MIGRATION_RECONCILIATION_COUNT_MISMATCH");
}

async function materializeArtwork(value: NormalizedCharacterOutput, avatars: string, objects: string): Promise<void> {
  const artwork = value.artwork; if (artwork.state !== "VALID") return;
  if (!artwork.relativePath || !artwork.sourceSha256 || !artwork.canonicalExtension || !artwork.detectedMediaType || !validateAvatarRelativePath(artwork.relativePath)) throw new MigrationWorkerError("MIGRATION_ARTWORK_REFERENCE_INVALID");
  const source = path.resolve(objects, `${artwork.sourceSha256}.${artwork.canonicalExtension}`); const bytes = new Uint8Array(await readFile(source));
  if (hash(bytes) !== artwork.sourceSha256 || bytes.byteLength !== artwork.byteLength) throw new MigrationWorkerError("MIGRATION_ARTWORK_DIGEST_MISMATCH");
  const prepared = await prepareArtwork(bytes); if (prepared.metadata.mediaType !== artwork.detectedMediaType || prepared.metadata.width !== artwork.width || prepared.metadata.height !== artwork.height) throw new MigrationWorkerError("MIGRATION_ARTWORK_METADATA_MISMATCH");
  if (prepared.metadata.mediaType !== "image/png" && !Buffer.from(prepared.bytes).equals(Buffer.from(bytes))) throw new MigrationWorkerError("MIGRATION_ARTWORK_PRESERVATION_FAILED");
  const target = path.resolve(avatars, ...artwork.relativePath.split("/")); if (!target.startsWith(`${avatars}${path.sep}`)) throw new MigrationWorkerError("MIGRATION_ARTWORK_PATH_INVALID"); await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  try { await link(source, target); } catch (error) { if (errorCode(error) !== "EEXIST") throw error; const existing = new Uint8Array(await readFile(target)); if (hash(existing) !== artwork.sourceSha256) throw new MigrationWorkerError("MIGRATION_ARTWORK_PATH_CONFLICT"); }
}

type ExpectedCounts = { characters: number; lorebooks: number; characterLorebookLinks: number; exportSkipped: number };
function expectedCounts(manifests: BatchManifestV1[]): ExpectedCounts { return manifests.reduce((sum, manifest) => ({ characters: sum.characters + manifest.records.characters, lorebooks: sum.lorebooks + manifest.records.lorebooks, characterLorebookLinks: sum.characterLorebookLinks + manifest.records.characterLorebookLinks, exportSkipped: sum.exportSkipped + manifest.records.exportSkipped }), { characters: 0, lorebooks: 0, characterLorebookLinks: 0, exportSkipped: 0 }); }
async function assertReconciled(client: PrismaClient, runId: string, expected: ExpectedCounts, summary: IngestionSummary): Promise<void> { if (summary.characters.processed !== expected.characters || summary.lorebooks.processed !== expected.lorebooks || summary.links.processed !== expected.characterLorebookLinks || summary.exportSkipped !== expected.exportSkipped) throw new MigrationWorkerError("MIGRATION_INGESTION_RECONCILIATION_MISMATCH"); const records = await client.ingestionRecord.count({ where: { runId } }); const total = Object.values(expected).reduce((sum, count) => sum + count, 0); if (records !== total) throw new MigrationWorkerError("MIGRATION_INGESTION_RECORD_COUNT_MISMATCH"); }
function hash(value: Uint8Array): string { return createHash("sha256").update(value).digest("hex"); }
function bounded(value: number | undefined, fallback: number, minimum: number, maximum: number): number { const result = value ?? fallback; if (!Number.isSafeInteger(result) || result < minimum || result > maximum) throw new MigrationWorkerError("MIGRATION_WORKER_LIMIT_INVALID"); return result; }
function failureCode(error: unknown): string { return error instanceof MigrationWorkerError ? error.code : error instanceof Error ? error.message.slice(0, 96) : "MIGRATION_WORKER_FAILED"; }
function errorCode(error: unknown): string | undefined { return error && typeof error === "object" && "code" in error ? String((error as { code: unknown }).code) : undefined; }
async function verifyStagedUpload(filePath: string, expectedSha256: string, expectedBytes: number): Promise<void> { const info = await statSafe(filePath); if (info !== expectedBytes) throw new MigrationWorkerError("MIGRATION_STAGED_UPLOAD_SIZE_MISMATCH"); const digest = createHash("sha256"); for await (const chunk of createReadStream(filePath, { highWaterMark: 1024 * 1024 })) digest.update(chunk); if (digest.digest("hex") !== expectedSha256) throw new MigrationWorkerError("MIGRATION_STAGED_UPLOAD_DIGEST_MISMATCH"); }
async function statSafe(filePath: string): Promise<number> { try { return (await stat(filePath)).size; } catch { throw new MigrationWorkerError("MIGRATION_STAGED_UPLOAD_MISSING"); } }

function assertSessionBounds(session: { recordsReserved: bigint; bytesReserved: bigint; batchesReserved: number; batchQuota: number; batches: unknown[] }, options: MigrationPersistenceWorkerOptions): void {
  const maximumRecords = options.maximumSessionRecords ?? 10_000;
  const maximumBytes = options.maximumSessionBytes ?? 2 * 1024 * 1024 * 1024;
  const maximumBatches = options.maximumSessionBatches ?? 64;
  if (session.recordsReserved > BigInt(maximumRecords) || session.bytesReserved > BigInt(maximumBytes) || session.batches.length > maximumBatches || session.batchesReserved !== session.batches.length || session.batchQuota > maximumBatches) throw new MigrationWorkerError("MIGRATION_SESSION_LIMIT_EXCEEDED");
}

async function preflightDisk(workRoot: string, declaredBytes: number, options: MigrationPersistenceWorkerOptions): Promise<void> {
  const budget = options.temporaryDiskBudgetBytes ?? 5 * 1024 * 1024 * 1024;
  const minimumFree = options.minimumFreeDiskBytes ?? 512 * 1024 * 1024;
  const required = Math.max(minimumFree, Math.ceil(declaredBytes * 2.25));
  if (!Number.isSafeInteger(budget) || budget < 64 * 1024 * 1024 || declaredBytes > budget || required > budget) throw new MigrationWorkerError("MIGRATION_TEMPORARY_DISK_QUOTA_EXCEEDED");
  const info = await statfs(workRoot); const available = Number(info.bavail) * Number(info.bsize);
  if (!Number.isFinite(available) || available < required) throw new MigrationWorkerError("MIGRATION_TEMPORARY_DISK_UNAVAILABLE");
}
