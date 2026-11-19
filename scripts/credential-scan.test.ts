import { describe, expect, it } from "vitest";
import { scanRepository, scanTextForCredentials } from "./credential-scan";

describe("credential scanning safeguard", () => {
  it("detects authenticated PostgreSQL URLs without returning the credential", () => {
    const scheme = ["post", "gresql"].join("");
    const source = `${scheme}://archive_user:actual-value-42@database.invalid/archive`;

    expect(scanTextForCredentials("fixture.ts", source)).toEqual([
      { file: "fixture.ts", line: 1, category: "authenticated-postgresql-uri" },
    ]);
  });

  it("allows documented placeholder connection strings", () => {
    const scheme = ["post", "gresql"].join("");
    const source = `${scheme}://archive_user:YOUR_PASSWORD@database.invalid/archive`;

    expect(scanTextForCredentials(".env.example", source)).toEqual([]);
  });

  it("allows an explicitly annotated example placeholder only on the next line", () => {
    const scheme = ["post", "gresql"].join("");
    const source = [
      "# credential-scan: allow-placeholder-next-line",
      `${scheme}://archive_user:documented-value@database.invalid/archive`,
      `${scheme}://archive_user:unannotated-value@database.invalid/archive`,
    ].join("\n");

    expect(scanTextForCredentials(".env.example", source)).toEqual([
      { file: ".env.example", line: 3, category: "authenticated-postgresql-uri" },
    ]);
  });

  it("reports only location and category metadata", () => {
    const prefix = ["sb", "secret"].join("_");
    const synthetic = `${prefix}_abcdefghijklmnopqrstuvwxyz`;
    const [finding] = scanTextForCredentials("fixture.ts", `first line\n${synthetic}`);

    expect(finding).toEqual({ file: "fixture.ts", line: 2, category: "supabase-secret-key" });
    expect(JSON.stringify(finding)).not.toContain(synthetic);
  });

  it("passes the current repository working tree", () => {
    expect(scanRepository()).toEqual([]);
  });
});
