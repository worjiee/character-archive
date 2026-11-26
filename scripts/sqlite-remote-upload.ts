import "dotenv/config";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { runSqliteMigrationContract, type NormalizedCharacterOutput } from "../src/lib/importers/sqlite-contract";
import { canonicalJson, sha256Hex } from "../src/lib/migration-protocol";
import { createDeterministicBundle, MigrationTransportClient, readCheckpoint, requiresSessionRollover, writeCheckpoint, type BundleSourceEntry, type UploadAuthorization, type UploaderCheckpoint } from "../src/lib/migration-transport";
import { prepareNormalizedOutput } from "../src/lib/migration-transport/uploader-normalization";

async function main(): Promise<void> {
const args = parseArgs(process.argv.slice(2));
const databasePath = requiredArg(args, "database");
const avatarsDirectory = requiredArg(args, "avatars");
const workDirectory = path.resolve(requiredArg(args, "work-dir"));
const checkpointPath = path.join(workDirectory, "remote-upload-checkpoint.json");
const server = requiredArg(args, "server");
const credentialId = requiredArg(args, "credential-id");
const privateKey = await readFile(path.resolve(requiredArg(args, "private-key")), "utf8");
const batchSize = Math.min(100, Math.max(1, Number(args.get("batch-size") ?? "25")));
const sessionByteQuota = BigInt(requiredArg(args, "byte-quota"));
const sessionRecordQuota = boundedArg(args, "session-records", 10_000, 1, 10_000);
const sessionBatchLimit = boundedArg(args, "session-batches", 64, 1, 64);
await mkdir(workDirectory, { recursive: true, mode: 0o700 });
const normalizedDirectory = path.join(workDirectory, "normalized");
const sourceFingerprint = await hashFile(databasePath);
const checkpoint = await readCheckpoint(checkpointPath, sourceFingerprint);
const contract = await prepareNormalizedOutput({
  normalizedDirectory,
  metadataPath: path.join(workDirectory, "normalized-output.json"),
  checkpointPath,
  sourceFingerprint,
  checkpoint,
  generate: async () => await runSqliteMigrationContract({ databasePath, avatarsDirectory, outputDirectory: normalizedDirectory, batchSize: 500 }),
});
const client = new MigrationTransportClient(server, credentialId, privateKey);

let globalSequence = 0;
const datasets = [
  { name: "links", file: "character-lorebook-links.jsonl", countKey: "characterLorebookLinks" },
  { name: "lorebooks", file: "normalized-lorebooks.jsonl", countKey: "lorebooks" },
  { name: "characters", file: "normalized-characters.jsonl", countKey: "characters" },
] as const;
for (const dataset of datasets) {
 let datasetBatch = 0;
 for await (const records of readBatches(path.join(contract.outputDirectory, dataset.file), batchSize)) {
  const clientBatchId = `${dataset.name}-${String(datasetBatch).padStart(8, "0")}`; const batchCheckpointKey = `${String(globalSequence).padStart(10, "0")}:${clientBatchId}`;
  const saved = checkpoint.batches[batchCheckpointKey] ?? { offset: 0, sealed: false };
  if (saved.sealed) { globalSequence += 1; datasetBatch += 1; continue; }
  const normalizedPath = `normalized/${dataset.name}-${String(datasetBatch).padStart(8, "0")}.jsonl`;
  const normalizedBytes = Buffer.from(records.map((record) => JSON.stringify(record)).join("\n") + "\n");
  const entries: BundleSourceEntry[] = [{ path: normalizedPath, kind: "NORMALIZED", bytes: normalizedBytes, recordCount: records.length }];
  if (globalSequence === 0) {
    entries.push({ path: "reports/validation-report.json", kind: "REPORT", bytes: await readFile(path.join(contract.outputDirectory, "validation-report.json")) });
    entries.push({ path: "reports/reconciliation-report.json", kind: "REPORT", bytes: await readFile(path.join(contract.outputDirectory, "reconciliation-report.json")) });
    const skipped = Object.entries(contract.reconciliationReport.exportSkipped.byReason).flatMap(([reason, count]) => Array.from({ length: count }, (_, index) => JSON.stringify({ reason, ordinal: index + 1 })));
    if (skipped.length > 0) entries.push({ path: "normalized/export-skipped-00000000.jsonl", kind: "NORMALIZED", bytes: Buffer.from(`${skipped.join("\n")}\n`), recordCount: skipped.length });
  }
  const seenArtwork = new Set<string>();
  for (const record of records as NormalizedCharacterOutput[]) {
    if (dataset.name !== "characters") break;
    const artwork = record.artwork;
    if (!record.disposition.creativeTextEmitted || artwork.state !== "VALID" || !artwork.relativePath || !artwork.sourceSha256 || seenArtwork.has(artwork.sourceSha256)) continue;
    seenArtwork.add(artwork.sourceSha256);
    const artworkBytes = await readFile(path.resolve(avatarsDirectory, ...artwork.relativePath.split("/")));
    if (artworkBytes.byteLength !== artwork.byteLength || sha256Hex(artworkBytes) !== artwork.sourceSha256) throw new Error("MIGRATION_SOURCE_ARTWORK_CHANGED");
    entries.push({ path: `artwork/${artwork.sourceSha256}.${artwork.canonicalExtension}`, kind: "ARTWORK", bytes: artworkBytes });
  }
  const bundle = createDeterministicBundle(entries);
  const bundlePath = path.join(workDirectory, `${clientBatchId}.bundle`);
  await writeFile(bundlePath, bundle, { mode: 0o600 });
  const normalizedEntries = entries.filter((entry) => entry.kind === "NORMALIZED").sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
  const payloadDigest = createHash("sha256"); for (const entry of normalizedEntries) payloadDigest.update(entry.path).update("\0").update(entry.bytes); const payloadSha256 = payloadDigest.digest("hex");
  const artworkEntries = entries.filter((entry) => entry.kind === "ARTWORK").map((entry) => ({ path: entry.path, byteLength: entry.bytes.byteLength, sha256: sha256Hex(entry.bytes) })).sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
  const skippedCount = globalSequence === 0 ? contract.reconciliationReport.sourceCounts.exportSkipped : 0;
  const recordCounts = { characters: 0, lorebooks: 0, characterLorebookLinks: 0, exportSkipped: skippedCount, total: records.length + skippedCount }; recordCounts[dataset.countKey] = records.length;
  const payloadBytes = normalizedEntries.reduce((sum, entry) => sum + entry.bytes.byteLength, 0); const artworkBytes = artworkEntries.reduce((sum, item) => sum + item.byteLength, 0); const reservedBytes = payloadBytes + artworkBytes;
  const sessionKey = saved.sessionKey ?? await selectSession(checkpoint, client, sourceFingerprint, sessionRecordQuota, sessionByteQuota, sessionBatchLimit, recordCounts.total, reservedBytes, checkpointPath);
  const session = checkpoint.sessions[sessionKey]; if (!session?.sessionId) throw new Error("MIGRATION_SESSION_CHECKPOINT_INVALID"); saved.sessionKey = sessionKey;
  const manifest = { protocolVersion: 1, sourceContract: "JANITOR_AI_SQLITE_CONTRACT", sourceContractVersion: 1, sessionId: session.sessionId, clientBatchId, sequence: session.batches, cursor: { startExclusive: datasetBatch === 0 ? null : `${dataset.name}:${(datasetBatch * batchSize) - 1}`, endInclusive: `${dataset.name}:${(datasetBatch * batchSize) + records.length - 1}` }, records: recordCounts, payload: { sha256: payloadSha256, byteLength: payloadBytes }, artwork: { objectCount: artworkEntries.length, byteLength: artworkBytes, manifestSha256: sha256Hex(canonicalJson(artworkEntries)) } };
  if (!saved.batchId) { checkpoint.batches[batchCheckpointKey] = saved; await writeCheckpoint(checkpointPath, checkpoint); const registered = await client.control<{ batchId: string }>("POST", `/migration/v1/sessions/${session.sessionId}/batches`, "BATCH_REGISTER", manifest); saved.batchId = registered.batchId; session.records += recordCounts.total; session.bytes += reservedBytes; session.batches += 1; checkpoint.batches[batchCheckpointKey] = saved; await writeCheckpoint(checkpointPath, checkpoint); }
  const authorization = await client.control<UploadAuthorization>("POST", `/migration/v1/sessions/${session.sessionId}/batches/${saved.batchId}/uploads/authorize`, "UPLOAD_AUTHORIZE", { clientUploadId: `${clientBatchId}-bundle`, byteLength: bundle.length, sha256: sha256Hex(bundle) });
  saved.uploadId = authorization.uploadId;
  saved.offset = await client.uploadAuthorized(authorization, bundlePath, saved.offset, async (offset) => { saved.offset = offset; checkpoint.batches[batchCheckpointKey] = saved; await writeCheckpoint(checkpointPath, checkpoint); });
  await client.control("POST", `/migration/v1/sessions/${session.sessionId}/batches/${saved.batchId}/seal`, "BATCH_SEAL", {});
  saved.sealed = true; checkpoint.batches[batchCheckpointKey] = saved; await writeCheckpoint(checkpointPath, checkpoint);
  process.stdout.write(`Transferred ${clientBatchId}: ${records.length} records, ${artworkEntries.length} artwork objects.\n`);
  globalSequence += 1;
  datasetBatch += 1;
 }
}
for (const [sessionKey, session] of Object.entries(checkpoint.sessions)) if (session.sessionId && session.batches > 0 && !session.finalized) { await client.control("POST", `/migration/v1/sessions/${session.sessionId}/finalize`, "SESSION_FINALIZE", {}); session.finalized = true; await writeCheckpoint(checkpointPath, checkpoint); process.stdout.write(`Finalized ${sessionKey}.\n`); }
}

async function selectSession(checkpoint: UploaderCheckpoint, client: MigrationTransportClient, sourceFingerprint: string, recordQuota: number, byteQuota: bigint, batchLimit: number, nextRecords: number, nextBytes: number, checkpointPath: string): Promise<string> {
  if (nextRecords > recordQuota || BigInt(nextBytes) > byteQuota) throw new Error("MIGRATION_BATCH_EXCEEDS_SESSION_LIMIT");
  const currentEntry = Object.entries(checkpoint.sessions).sort(([left], [right]) => left.localeCompare(right)).at(-1);
  if (currentEntry) {
    const [key, current] = currentEntry;
    if (!requiresSessionRollover(current, { records: nextRecords, bytes: nextBytes }, { records: recordQuota, bytes: byteQuota, batches: batchLimit })) return key;
    if (!current.finalized && current.sessionId && current.batches > 0) { await client.control("POST", `/migration/v1/sessions/${current.sessionId}/finalize`, "SESSION_FINALIZE", {}); current.finalized = true; await writeCheckpoint(checkpointPath, checkpoint); }
  }
  const index = Object.keys(checkpoint.sessions).length; const key = `segment-${String(index).padStart(6, "0")}`;
  const result = await client.control<{ id: string }>("POST", "/migration/v1/sessions", "SESSION_CREATE", { clientSessionId: `sqlite-${sourceFingerprint.slice(0, 20)}-${String(index).padStart(6, "0")}`, sourceFingerprint, sourceContract: "JANITOR_AI_SQLITE_CONTRACT", sourceContractVersion: 1, recordQuota: String(recordQuota), byteQuota: String(byteQuota), batchQuota: batchLimit, expiresAt: new Date(Date.now() + 23 * 60 * 60 * 1_000).toISOString() });
  checkpoint.sessions[key] = { sessionId: result.id, records: 0, bytes: 0, batches: 0, finalized: false }; await writeCheckpoint(checkpointPath, checkpoint); return key;
}

async function* readBatches(file: string, size: number): AsyncGenerator<unknown[]> { const input = createInterface({ input: createReadStream(file), crlfDelay: Infinity }); let batch: unknown[] = []; for await (const line of input) { if (!line) continue; batch.push(JSON.parse(line)); if (batch.length === size) { yield batch; batch = []; } } if (batch.length) yield batch; }
async function hashFile(file: string): Promise<string> { const hash = createHash("sha256"); for await (const chunk of createReadStream(file)) hash.update(chunk); return hash.digest("hex"); }
function parseArgs(values: string[]): Map<string, string> { const result = new Map<string, string>(); for (let index = 0; index < values.length; index += 2) { const key = values[index]; const value = values[index + 1]; if (!key?.startsWith("--") || !value) throw new Error("Arguments must use --name value pairs."); result.set(key.slice(2), value); } return result; }
function requiredArg(values: Map<string, string>, name: string): string { const value = values.get(name); if (!value) throw new Error(`--${name} is required.`); return value; }
function boundedArg(values: Map<string, string>, name: string, fallback: number, minimum: number, maximum: number): number { const value = Number(values.get(name) ?? fallback); if (!Number.isSafeInteger(value) || value < minimum || value > maximum) throw new Error(`--${name} is invalid.`); return value; }
void main().catch((error) => { process.stderr.write(`${error instanceof Error ? error.message : "Remote migration upload failed."}\n`); process.exitCode = 1; });
