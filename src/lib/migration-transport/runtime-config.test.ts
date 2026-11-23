import { describe, expect, it } from "vitest";
import { readMigrationRuntimeConfig } from "./runtime-config";

describe("migration runtime configuration", () => {
  it("fails closed without an explicit isolated database", () => {
    expect(() => readMigrationRuntimeConfig({ NODE_ENV: "test" })).toThrow("MIGRATION_DATABASE_URL is required");
  });

  it("validates resource and connection bounds", () => {
    expect(() => readMigrationRuntimeConfig({ NODE_ENV: "test", MIGRATION_DATABASE_URL: "postgresql://local/test", MIGRATION_WORKER_CONCURRENCY: "99" })).toThrow("MIGRATION_WORKER_CONCURRENCY is invalid");
    expect(readMigrationRuntimeConfig({ NODE_ENV: "test", MIGRATION_DATABASE_URL: "postgresql://local/test", MIGRATION_WORKER_CONCURRENCY: "4", MIGRATION_WORKER_MEMORY_HARD_LIMIT_MIB: "512" })).toMatchObject({ workerConcurrency: 4, workerMemoryHardLimitBytes: 512 * 1024 * 1024 });
  });
});
