import type { MigrationBatchState, MigrationScope } from "./types";

export interface SafeMigrationAuditMetadata {
  protocolVersion: number;
  scope?: MigrationScope;
  sessionId?: string;
  batchId?: string;
  clientBatchId?: string;
  sequence?: number;
  recordCount?: number;
  byteLength?: number;
  stateFrom?: MigrationBatchState;
  stateTo?: MigrationBatchState;
}
const FORBIDDEN_AUDIT_KEYS = /(authorization|cookie|password|secret|token|signature|body|content|payload|description|personality|scenario|greeting|dialog|raw)/i;

export function safeMigrationAuditMetadata(input: SafeMigrationAuditMetadata): Record<string, string | number> {
  const output: Record<string, string | number> = {};
  for (const [key, value] of Object.entries(input)) {
    if (FORBIDDEN_AUDIT_KEYS.test(key)) throw new Error("MIGRATION_AUDIT_METADATA_FORBIDDEN");
    if (value === undefined) continue;
    if (typeof value !== "string" && typeof value !== "number") throw new Error("MIGRATION_AUDIT_METADATA_INVALID");
    if (typeof value === "string" && value.length > 128) throw new Error("MIGRATION_AUDIT_METADATA_INVALID");
    if (typeof value === "number" && !Number.isSafeInteger(value)) throw new Error("MIGRATION_AUDIT_METADATA_INVALID");
    output[key] = value;
  }
  return output;
}
