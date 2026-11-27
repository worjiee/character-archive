import { describe, expect, it } from "vitest";
import { zipSync, strToU8 } from "fflate";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { VERIFIED_SOURCE_ARCHIVE, receiveMigrationSource, validateSampleZip, validateMigrationSourceEndpoint } from "./r2-source-handoff";

function fixture() { return Object.fromEntries([["export_test/export.db", strToU8("synthetic")], ...Array.from({ length: 201 }, (_, n) => [`export_test/avatar_view/avatars/aa/${n}.webp`, strToU8("fixture")])]); }
describe("read-only sample handoff", () => {
  it("accepts the bounded sample layout", () => { expect(Object.keys(validateSampleZip(zipSync(fixture())))).toHaveLength(202); });
  it.each(["../outside", "/absolute", "export_test/../outside", "export_test/unexpected.txt", "export_test/avatar_view/avatars/../../outside", "export_test/avatar_view/avatars/aa/file.exe"])("rejects unsafe/unexpected entry %s", name => { expect(() => validateSampleZip(zipSync({ ...fixture(), [name]: strToU8("bad") }))).toThrow(); });
  it("rejects malformed archives and incomplete layouts", () => { expect(() => validateSampleZip(strToU8("bad"))).toThrow(); expect(() => validateSampleZip(zipSync({ "export_test/export.db": strToU8("db") }))).toThrow(); });
  it("rejects another object without opening a network stream", async () => { let opened = false; await expect(receiveMigrationSource({ bucket: "other", key: VERIFIED_SOURCE_ARCHIVE.key, outputDirectory: os.tmpdir(), open: async () => { opened = true; return Readable.from([]); } })).rejects.toThrow("SAMPLE_OBJECT_NOT_ALLOWED"); expect(opened).toBe(false); });
  it("rejects truncated streams and removes only its owned output", async () => { const root = await mkdtemp(path.join(os.tmpdir(), "sample-handoff-")); try { await expect(receiveMigrationSource({ ...VERIFIED_SOURCE_ARCHIVE, outputDirectory: path.join(root, "output"), open: async () => Readable.from([Buffer.from("truncated")]) })).rejects.toThrow("SAMPLE_HANDOFF_FAILED"); } finally { await rm(root, { recursive: true, force: true }); } });
  it("accepts the HTTPS account endpoint", () => { expect(validateMigrationSourceEndpoint("https://example123.r2.cloudflarestorage.com").protocol).toBe("https:"); });
  it.each(["hhttps://example123.r2.cloudflarestorage.com", "http://example123.r2.cloudflarestorage.com", "https:example123.r2.cloudflarestorage.com", "https://example.org", "https://example123.r2.cloudflarestorage.com/bucket", "https://example123.r2.cloudflarestorage.com?token=x", "https://example123.r2.cloudflarestorage.com#fragment", "https://user:pass@example123.r2.cloudflarestorage.com", "https://example123.r2.cloudflarestorage.com:8443", "invalid"])("rejects malformed or ambiguous endpoint %s", value => { expect(() => validateMigrationSourceEndpoint(value)).toThrow("SAMPLE_ENDPOINT_INVALID"); });
});
