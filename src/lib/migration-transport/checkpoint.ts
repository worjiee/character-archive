import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

export interface UploaderCheckpoint {
  version: 2;
  sourceFingerprint: string;
  normalizedContractFingerprint?: string;
  sessions: Record<string, { sessionId?: string; records: number; bytes: number; batches: number; finalized: boolean }>;
  batches: Record<string, { sessionKey?: string; batchId?: string; uploadId?: string; offset: number; sealed: boolean }>;
}

export async function readCheckpoint(filePath: string, sourceFingerprint: string): Promise<UploaderCheckpoint> {
  try {
    const value = JSON.parse(await readFile(filePath, "utf8")) as UploaderCheckpoint | { version: 1; sourceFingerprint: string; sessionId?: string; batches: UploaderCheckpoint["batches"] };
    if (value.sourceFingerprint !== sourceFingerprint || !value.batches) throw new Error("MIGRATION_CHECKPOINT_INVALID");
    if (value.version === 2 && value.sessions) return value;
    if (value.version === 1) return { version: 2, sourceFingerprint, sessions: value.sessionId ? { "segment-000000": { sessionId: value.sessionId, records: 0, bytes: 0, batches: Object.keys(value.batches).length, finalized: false } } : {}, batches: value.batches };
    throw new Error("MIGRATION_CHECKPOINT_INVALID");
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && (error as { code: unknown }).code === "ENOENT") return { version: 2, sourceFingerprint, sessions: {}, batches: {} };
    throw error;
  }
}

export async function writeCheckpoint(filePath: string, value: UploaderCheckpoint): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temporary = `${filePath}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  await rename(temporary, filePath);
}

export function requiresSessionRollover(current: { records: number; bytes: number; batches: number; finalized: boolean }, next: { records: number; bytes: number }, limits: { records: number; bytes: bigint; batches: number }): boolean {
  if (current.finalized) return true;
  return current.batches + 1 > limits.batches || current.records + next.records > limits.records || BigInt(current.bytes + next.bytes) > limits.bytes;
}
