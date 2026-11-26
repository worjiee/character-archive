import { randomUUID } from "node:crypto";
import { access, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { computeNormalizedContractFingerprint } from "../importers/sqlite-ingestion";
import type { ContractRunResult, ReconciliationReport, ValidationReport } from "../importers/sqlite-contract";
import type { UploaderCheckpoint } from "./checkpoint";
import { writeCheckpoint } from "./checkpoint";

const REQUIRED_FILES = [
  "normalized-characters.jsonl",
  "normalized-lorebooks.jsonl",
  "character-lorebook-links.jsonl",
  "validation-report.json",
  "reconciliation-report.json",
] as const;

interface NormalizationMetadata {
  version: 1;
  sourceFingerprint: string;
  contractFingerprint: string;
}

export interface PrepareNormalizedOutputOptions {
  normalizedDirectory: string;
  metadataPath: string;
  checkpointPath: string;
  sourceFingerprint: string;
  checkpoint: UploaderCheckpoint;
  generate(): Promise<ContractRunResult>;
}

export async function prepareNormalizedOutput(options: PrepareNormalizedOutputOptions): Promise<ContractRunResult> {
  const existing = await inspectExistingOutput(options.normalizedDirectory);
  if (existing) {
    const metadata = await readMetadata(options.metadataPath);
    if (metadata && metadata.sourceFingerprint !== options.sourceFingerprint) throw new Error("MIGRATION_NORMALIZED_SOURCE_CONFLICT");
    if (metadata && metadata.contractFingerprint !== existing.contractFingerprint) throw new Error("MIGRATION_NORMALIZED_OUTPUT_CONFLICT");
    if (options.checkpoint.normalizedContractFingerprint && options.checkpoint.normalizedContractFingerprint !== existing.contractFingerprint) throw new Error("MIGRATION_NORMALIZED_OUTPUT_CONFLICT");
    await persistNormalizationState(options, existing.contractFingerprint);
    return existing.result;
  }

  if (await exists(options.normalizedDirectory)) {
    if (hasDurableProgress(options.checkpoint)) throw new Error("MIGRATION_NORMALIZED_OUTPUT_INCOMPLETE");
    await rm(options.normalizedDirectory, { recursive: true, force: true });
  }

  const generated = await options.generate();
  const verified = await inspectExistingOutput(options.normalizedDirectory);
  if (!verified) throw new Error("MIGRATION_NORMALIZED_OUTPUT_INCOMPLETE");
  await persistNormalizationState(options, verified.contractFingerprint);
  return generated;
}

async function inspectExistingOutput(directory: string): Promise<{ result: ContractRunResult; contractFingerprint: string } | null> {
  try {
    for (const filename of REQUIRED_FILES) if (!(await stat(path.join(directory, filename))).isFile()) return null;
    const validationReport = JSON.parse(await readFile(path.join(directory, "validation-report.json"), "utf8")) as ValidationReport;
    const reconciliationReport = JSON.parse(await readFile(path.join(directory, "reconciliation-report.json"), "utf8")) as ReconciliationReport;
    if (validationReport.contractVersion !== 1 || reconciliationReport.contractVersion !== 1) return null;
    return {
      result: { outputDirectory: directory, validationReport, reconciliationReport },
      contractFingerprint: await computeNormalizedContractFingerprint(directory),
    };
  } catch (error) {
    if (isMissing(error) || error instanceof SyntaxError) return null;
    throw error;
  }
}

async function persistNormalizationState(options: PrepareNormalizedOutputOptions, contractFingerprint: string): Promise<void> {
  const metadata: NormalizationMetadata = { version: 1, sourceFingerprint: options.sourceFingerprint, contractFingerprint };
  await writeJsonAtomically(options.metadataPath, metadata);
  if (options.checkpoint.normalizedContractFingerprint !== contractFingerprint) {
    options.checkpoint.normalizedContractFingerprint = contractFingerprint;
    await writeCheckpoint(options.checkpointPath, options.checkpoint);
  }
}

async function readMetadata(filePath: string): Promise<NormalizationMetadata | null> {
  try {
    const value = JSON.parse(await readFile(filePath, "utf8")) as Partial<NormalizationMetadata>;
    if (value.version !== 1 || !/^[0-9a-f]{64}$/u.test(value.sourceFingerprint ?? "") || !/^[0-9a-f]{64}$/u.test(value.contractFingerprint ?? "")) throw new Error("MIGRATION_NORMALIZATION_METADATA_INVALID");
    return value as NormalizationMetadata;
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

async function writeJsonAtomically(filePath: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temporary = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    await rename(temporary, filePath);
  } finally {
    await rm(temporary, { force: true });
  }
}

function hasDurableProgress(checkpoint: UploaderCheckpoint): boolean {
  return Object.keys(checkpoint.sessions).length > 0 || Object.keys(checkpoint.batches).length > 0;
}

async function exists(target: string): Promise<boolean> {
  try { await access(target); return true; }
  catch { return false; }
}

function isMissing(error: unknown): boolean {
  return !!error && typeof error === "object" && "code" in error && (error as { code?: unknown }).code === "ENOENT";
}
