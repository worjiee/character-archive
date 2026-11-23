import { readFile, readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { Prisma, type PrismaClient } from "../../../generated/prisma/client";
import type { MigrationStagingStorage } from "../migration-transport/staging";
import { MigrationWorkerError } from "./worker";

export interface MigrationCleanupOptions {
  client: PrismaClient;
  staging: MigrationStagingStorage;
  workRoot: string;
  owner: string;
  now?: Date;
  leaseMs?: number;
  workspaceRetentionMs?: number;
  limit?: number;
}

export interface MigrationCleanupResult { uploadsRemoved: number; workspacesRemoved: number; failures: number; }

export async function cleanupAbandonedMigrationData(options: MigrationCleanupOptions): Promise<MigrationCleanupResult> {
  const now = options.now ?? new Date(); const leaseMs = bounded(options.leaseMs ?? 60_000, 5_000, 10 * 60_000); const limit = bounded(options.limit ?? 100, 1, 500);
  await acquireCleanupLease(options.client, options.owner, now, leaseMs);
  const result: MigrationCleanupResult = { uploadsRemoved: 0, workspacesRemoved: 0, failures: 0 };
  try {
    const uploads = await options.client.migrationUpload.findMany({ where: { authorizationExpiresAt: { lt: now }, state: { in: ["REGISTERED", "UPLOADING", "FAILED", "CANCELLED"] }, batch: { state: { notIn: ["COMMITTED"] } } }, take: limit, orderBy: { updatedAt: "asc" }, select: { id: true, stagingKey: true, providerUploadId: true, state: true } });
    for (const upload of uploads) {
      try {
        await options.staging.cleanupUncommitted(upload.stagingKey, upload.providerUploadId);
        await options.client.migrationUpload.updateMany({ where: { id: upload.id, state: { in: ["REGISTERED", "UPLOADING", "FAILED", "CANCELLED"] }, batch: { state: { not: "COMMITTED" } } }, data: { state: "FAILED", failureCode: "MIGRATION_STAGING_CLEANED" } });
        result.uploadsRemoved += 1;
      } catch { result.failures += 1; }
    }
    result.workspacesRemoved = await cleanupWorkspaces(options.client, path.resolve(options.workRoot), now, options.workspaceRetentionMs ?? 24 * 60 * 60 * 1_000, limit);
    return result;
  } finally {
    await options.client.migrationCleanupLease.deleteMany({ where: { leaseKey: "staging-v1", leaseOwner: options.owner } });
  }
}

async function acquireCleanupLease(client: PrismaClient, owner: string, now: Date, leaseMs: number): Promise<void> {
  if (!/^[A-Za-z0-9._:-]{8,128}$/u.test(owner)) throw new MigrationWorkerError("MIGRATION_CLEANUP_OWNER_INVALID");
  const expiresAt = new Date(now.getTime() + leaseMs);
  const rows = await client.$queryRaw<Array<{ leaseKey: string }>>(Prisma.sql`
    INSERT INTO "MigrationCleanupLease" ("leaseKey", "leaseOwner", "attempt", "acquiredAt", "heartbeatAt", "expiresAt")
    VALUES ('staging-v1', ${owner}, 1, ${now}, ${now}, ${expiresAt})
    ON CONFLICT ("leaseKey") DO UPDATE SET "leaseOwner" = EXCLUDED."leaseOwner", "attempt" = "MigrationCleanupLease"."attempt" + 1, "acquiredAt" = EXCLUDED."acquiredAt", "heartbeatAt" = EXCLUDED."heartbeatAt", "expiresAt" = EXCLUDED."expiresAt"
    WHERE "MigrationCleanupLease"."expiresAt" <= ${now}
    RETURNING "leaseKey"
  `);
  if (rows.length !== 1) throw new MigrationWorkerError("MIGRATION_CLEANUP_LEASE_UNAVAILABLE");
}

async function cleanupWorkspaces(client: PrismaClient, root: string, now: Date, retentionMs: number, limit: number): Promise<number> {
  let entries; try { entries = await readdir(root, { withFileTypes: true }); } catch (error) { if (code(error) === "ENOENT") return 0; throw error; }
  let removed = 0;
  for (const entry of entries) {
    if (removed >= limit || !entry.isDirectory() || !entry.name.startsWith("session-")) continue;
    const directory = path.join(root, entry.name); const marker = path.join(directory, ".migration-workspace.json");
    try {
      const markerValue = JSON.parse(await readFile(marker, "utf8")) as { sessionId?: unknown; createdAt?: unknown };
      if (typeof markerValue.sessionId !== "string" || typeof markerValue.createdAt !== "string") continue;
      const age = now.getTime() - new Date(markerValue.createdAt).getTime(); if (!Number.isFinite(age) || age < retentionMs) continue;
      const active = await client.migrationSessionLease.findFirst({ where: { sessionId: markerValue.sessionId, expiresAt: { gt: now } }, select: { sessionId: true } }); if (active) continue;
      const info = await stat(directory); if (now.getTime() - info.mtimeMs < retentionMs) continue;
      await rm(directory, { recursive: true, force: true }); removed += 1;
    } catch (error) { if (code(error) !== "ENOENT") continue; }
  }
  return removed;
}

function bounded(value: number, minimum: number, maximum: number): number { if (!Number.isSafeInteger(value) || value < minimum || value > maximum) throw new MigrationWorkerError("MIGRATION_CLEANUP_LIMIT_INVALID"); return value; }
function code(error: unknown): string | undefined { return error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code) : undefined; }
