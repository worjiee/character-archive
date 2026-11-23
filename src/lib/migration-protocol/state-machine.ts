import type { MigrationBatchState } from "./types";

const FORWARD: Partial<Record<MigrationBatchState, MigrationBatchState>> = {
  REGISTERED: "UPLOADING",
  UPLOADING: "SEALED",
  SEALED: "VERIFYING",
  VERIFYING: "PERSISTING",
  PERSISTING: "COMMITTED",
};

const RETRYABLE_ORIGINS = new Set<MigrationBatchState>(["UPLOADING", "SEALED", "VERIFYING", "PERSISTING"]);
const TERMINAL = new Set<MigrationBatchState>(["COMMITTED", "FAILED", "CANCELLED"]);

export class MigrationStateTransitionError extends Error {
  constructor(readonly from: MigrationBatchState, readonly to: MigrationBatchState) {
    super(`MIGRATION_BATCH_TRANSITION_INVALID:${from}:${to}`);
    this.name = "MigrationStateTransitionError";
  }
}
export function assertMigrationBatchTransition(
  from: MigrationBatchState,
  to: MigrationBatchState,
  resumeState: MigrationBatchState | null = null,
): void {
  if (from === to || TERMINAL.has(from)) throw new MigrationStateTransitionError(from, to);
  if (FORWARD[from] === to) return;
  if (to === "FAILED" || to === "CANCELLED") return;
  if (to === "PAUSED" && !TERMINAL.has(from)) return;
  if (to === "RETRYABLE" && RETRYABLE_ORIGINS.has(from)) return;
  if ((from === "PAUSED" || from === "RETRYABLE") && resumeState === to && !TERMINAL.has(to) && to !== "PAUSED" && to !== "RETRYABLE") return;
  throw new MigrationStateTransitionError(from, to);
}
export function nextResumeState(from: MigrationBatchState, to: MigrationBatchState, currentResumeState: MigrationBatchState | null): MigrationBatchState | null {
  if (to === "PAUSED" || to === "RETRYABLE") return from === "PAUSED" || from === "RETRYABLE" ? currentResumeState : from;
  return null;
}
