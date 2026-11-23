import { describe, expect, it } from "vitest";
import { assertMigrationBatchTransition, nextResumeState } from "./state-machine";
import type { MigrationBatchState } from "./types";

describe("remote migration batch state machine", () => {
  it("accepts the complete forward lifecycle", () => {
    const states: MigrationBatchState[] = ["REGISTERED", "UPLOADING", "SEALED", "VERIFYING", "PERSISTING", "COMMITTED"];
    for (let index = 0; index < states.length - 1; index += 1) {
      expect(() => assertMigrationBatchTransition(states[index], states[index + 1])).not.toThrow();
    }
  });

  it("supports pause and exact-state resume", () => {
    expect(() => assertMigrationBatchTransition("VERIFYING", "PAUSED")).not.toThrow();
    const resume = nextResumeState("VERIFYING", "PAUSED", null);
    expect(resume).toBe("VERIFYING");
    expect(() => assertMigrationBatchTransition("PAUSED", "VERIFYING", resume)).not.toThrow();
    expect(() => assertMigrationBatchTransition("PAUSED", "PERSISTING", resume)).toThrow("MIGRATION_BATCH_TRANSITION_INVALID");
  });

  it("supports retry without permitting state skipping", () => {
    expect(() => assertMigrationBatchTransition("PERSISTING", "RETRYABLE")).not.toThrow();
    expect(() => assertMigrationBatchTransition("RETRYABLE", "PERSISTING", "PERSISTING")).not.toThrow();
    expect(() => assertMigrationBatchTransition("REGISTERED", "VERIFYING")).toThrow("MIGRATION_BATCH_TRANSITION_INVALID");
  });

  it.each(["COMMITTED", "FAILED", "CANCELLED"] as MigrationBatchState[])("treats %s as terminal", (state) => {
    expect(() => assertMigrationBatchTransition(state, "PAUSED")).toThrow("MIGRATION_BATCH_TRANSITION_INVALID");
  });
});
