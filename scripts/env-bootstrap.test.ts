import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { requireDatabaseUrl, requireExplicitEnv } from "./env-bootstrap";

describe("explicit database environment configuration", () => {
  it("returns an explicitly configured value without rewriting it", () => {
    const environment = { DATABASE_URL: "  configured-value  " };

    expect(requireDatabaseUrl(environment)).toBe("configured-value");
    expect(environment.DATABASE_URL).toBe("  configured-value  ");
  });

  it("fails closed when DATABASE_URL is missing or blank", () => {
    expect(() => requireDatabaseUrl({})).toThrow("DATABASE_URL must be explicitly configured.");
    expect(() => requireDatabaseUrl({ DATABASE_URL: "   " })).toThrow(
      "DATABASE_URL must be explicitly configured.",
    );
  });

  it("does not substitute PREVIEW_DATABASE_URL for DATABASE_URL", () => {
    expect(() => requireDatabaseUrl({ PREVIEW_DATABASE_URL: "configured-preview-value" })).toThrow(
      "DATABASE_URL must be explicitly configured.",
    );
  });

  it("requires the named environment variable", () => {
    expect(requireExplicitEnv("PREVIEW_URL", { PREVIEW_URL: "https://preview.invalid" })).toBe(
      "https://preview.invalid",
    );
    expect(() => requireExplicitEnv("PREVIEW_URL", {})).toThrow(
      "PREVIEW_URL must be explicitly configured.",
    );
  });

  it("keeps offline backup verification independent of database configuration", () => {
    const source = fs.readFileSync(
      path.join(process.cwd(), "scripts", "verify-backup-archive.ts"),
      "utf8",
    );

    expect(source).not.toContain('import "./env-bootstrap"');
    expect(source).not.toContain("requireDatabaseUrl(");
  });

  it("requires explicit configuration in database-using legacy scripts", () => {
    const backfill = fs.readFileSync(
      path.join(process.cwd(), "scripts", "backfill-character-version-baseline.ts"),
      "utf8",
    );
    const transfer = fs.readFileSync(
      path.join(process.cwd(), "scripts", "transfer-artwork-to-supabase.ts"),
      "utf8",
    );

    expect(backfill).toContain('requireExplicitEnv("PREVIEW_DATABASE_URL")');
    expect(transfer).toContain('requireExplicitEnv("PREVIEW_URL")');
    expect(transfer).toContain("requireDatabaseUrl()");
  });
});
