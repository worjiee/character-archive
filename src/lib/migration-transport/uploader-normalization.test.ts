import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ContractRunResult } from "../importers/sqlite-contract";
import { readCheckpoint, type UploaderCheckpoint } from "./checkpoint";
import { prepareNormalizedOutput } from "./uploader-normalization";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

describe("remote uploader normalized-output recovery", () => {
  it("reuses compatible output across repeated process restarts without regenerating it", async () => {
    const fixture = await createFixture(); let generations = 0;
    const first = await prepareNormalizedOutput(options(fixture, async () => { generations += 1; return await generate(fixture.normalized, "first"); }));
    expect(first.reconciliationReport.sourceCounts.characters).toBe(1);
    expect(generations).toBe(1);

    const reloaded = await readCheckpoint(fixture.checkpointPath, fixture.sourceFingerprint);
    await prepareNormalizedOutput(options({ ...fixture, checkpoint: reloaded }, async () => { generations += 1; return await generate(fixture.normalized, "unexpected"); }));
    await prepareNormalizedOutput(options({ ...fixture, checkpoint: await readCheckpoint(fixture.checkpointPath, fixture.sourceFingerprint) }, async () => { generations += 1; return await generate(fixture.normalized, "unexpected-again"); }));
    expect(generations).toBe(1);
  });

  it("rejects a changed source and an incompatible normalized contract", async () => {
    const fixture = await createFixture();
    await prepareNormalizedOutput(options(fixture, async () => await generate(fixture.normalized, "original")));
    await expect(readCheckpoint(fixture.checkpointPath, "b".repeat(64))).rejects.toThrow("MIGRATION_CHECKPOINT_INVALID");
    await writeFile(path.join(fixture.normalized, "normalized-characters.jsonl"), `${JSON.stringify({ changed: true })}\n`);
    await expect(prepareNormalizedOutput(options(fixture, async () => await generate(fixture.normalized, "unexpected")))).rejects.toThrow("MIGRATION_NORMALIZED_OUTPUT_CONFLICT");
  });

  it("rebuilds incomplete unclaimed output but preserves incomplete output with durable progress", async () => {
    const safe = await createFixture(); await mkdir(safe.normalized); await writeFile(path.join(safe.normalized, "partial"), "partial"); let generated = 0;
    await prepareNormalizedOutput(options(safe, async () => { generated += 1; return await generate(safe.normalized, "rebuilt"); }));
    expect(generated).toBe(1);

    const guarded = await createFixture(); await mkdir(guarded.normalized); await writeFile(path.join(guarded.normalized, "partial"), "partial");
    guarded.checkpoint.batches.batch = { offset: 8, sealed: false };
    await expect(prepareNormalizedOutput(options(guarded, async () => await generate(guarded.normalized, "unsafe")))).rejects.toThrow("MIGRATION_NORMALIZED_OUTPUT_INCOMPLETE");
    expect(await readFile(path.join(guarded.normalized, "partial"), "utf8")).toBe("partial");
  });

  it("rejects normalized metadata owned by a different source fingerprint", async () => {
    const fixture = await createFixture();
    await prepareNormalizedOutput(options(fixture, async () => await generate(fixture.normalized, "original")));
    const changed = { ...fixture, sourceFingerprint: "c".repeat(64), checkpoint: emptyCheckpoint("c".repeat(64)) };
    await expect(prepareNormalizedOutput(options(changed, async () => await generate(changed.normalized, "unexpected")))).rejects.toThrow("MIGRATION_NORMALIZED_SOURCE_CONFLICT");
  });
});

async function createFixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "migration-uploader-resume-")); roots.push(root);
  const sourceFingerprint = "a".repeat(64);
  return { root, normalized: path.join(root, "normalized"), metadataPath: path.join(root, "normalized-output.json"), checkpointPath: path.join(root, "checkpoint.json"), sourceFingerprint, checkpoint: emptyCheckpoint(sourceFingerprint) };
}

function emptyCheckpoint(sourceFingerprint: string): UploaderCheckpoint { return { version: 2, sourceFingerprint, sessions: {}, batches: {} }; }

function options(fixture: Awaited<ReturnType<typeof createFixture>>, generateOutput: () => Promise<ContractRunResult>) {
  return { normalizedDirectory: fixture.normalized, metadataPath: fixture.metadataPath, checkpointPath: fixture.checkpointPath, sourceFingerprint: fixture.sourceFingerprint, checkpoint: fixture.checkpoint, generate: generateOutput };
}

async function generate(directory: string, marker: string): Promise<ContractRunResult> {
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, "normalized-characters.jsonl"), `${JSON.stringify({ marker })}\n`);
  await writeFile(path.join(directory, "normalized-lorebooks.jsonl"), "");
  await writeFile(path.join(directory, "character-lorebook-links.jsonl"), "");
  const validationReport = { contractVersion: 1 as const, sourceFormatVersion: 1, batchSize: 1, maximumBatchRowsObserved: 1, issueCounts: {}, severityCounts: { WARNING: 0, ERROR: 0 }, sampledIssues: [] };
  const reconciliationReport = { contractVersion: 1 as const, sourceFormatVersion: 1, sourceCounts: { characters: 1, lorebooks: 0, characterLorebooks: 0, exportSkipped: 0 }, outputCounts: { characters: 1, lorebooks: 0, characterLorebookLinks: 0 }, invalidCounts: { characters: 0, lorebooks: 0, characterLorebookLinks: 0 }, rightsDispositions: {}, artworkStates: {}, exportSkipped: { byKind: {}, byReason: {} }, relationshipCounts: { resolved: 0, missingCharacter: 0, missingLorebook: 0 }, sourceMeta: { format_version: "1" } };
  await writeFile(path.join(directory, "validation-report.json"), JSON.stringify(validationReport));
  await writeFile(path.join(directory, "reconciliation-report.json"), JSON.stringify(reconciliationReport));
  return { outputDirectory: directory, validationReport, reconciliationReport };
}
