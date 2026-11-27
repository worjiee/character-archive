import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { downloadSignedArtwork, PREVIEW_BUCKET, PREVIEW_PROJECT, reconstructSignedArtworkBackup, signArtworkUrls, validateInventory, verifySignedArtworkBackup, writeTemporaryUrlMapping } from "./signed-artwork";

const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(r => rm(r, { recursive: true, force: true }))); });
async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "signed-backup-test-")); roots.push(root);
  const buffers = await Promise.all([1, 2, 3].map(r => sharp({ create: { width: 3, height: 2, channels: 4, background: { r, g: 4, b: 9, alpha: 1 } } }).png().toBuffer()));
  const objects = buffers.map(b => ({ sha256: hash(b), mediaType: "image/png", width: 3, height: 2, byteLength: b.length, storageKey: `artwork/sha256/${hash(b)}.png` }));
  const bytes = Buffer.from(JSON.stringify({ formatVersion: 1, objects })); const policy = { count: 3, bytes: buffers.reduce((n, b) => n + b.length, 0), sha256: hash(bytes) };
  const inventory = validateInventory(bytes, policy); const now = Date.now();
  const mapping = { formatVersion: 1, projectRef: PREVIEW_PROJECT, bucket: PREVIEW_BUCKET, inventorySha256: inventory.digest, expiresAt: new Date(now + 3600_000).toISOString(), objects: objects.map(a => ({ storageKey: a.storageKey, url: `https://${PREVIEW_PROJECT}.supabase.co/storage/v1/object/sign/${PREVIEW_BUCKET}/${a.storageKey}?token=synthetic-token` })) };
  const fetcher = vi.fn<typeof fetch>(async url => { const i = mapping.objects.findIndex(o => o.url === String(url)); return new Response(new Uint8Array(buffers[i]), { headers: { "content-type": "image/png", "content-length": String(buffers[i].length) } }); });
  return { root, buffers, objects, inventory, mapping, fetcher, now, bytes, policy };
}
describe("signed artwork backup", () => {
  it("downloads with concurrency two, verifies a URL-free manifest, and reconstructs exact keys", async () => {
    const f = await fixture(); let active = 0, peak = 0;
    const fetcher: typeof fetch = async (...args) => { active++; peak = Math.max(peak, active); await new Promise(r => setTimeout(r, 10)); const response = await f.fetcher(...args); active--; return response; };
    const output = path.join(f.root, "backup"); const result = await downloadSignedArtwork({ inventory: f.inventory, mapping: f.mapping, now: f.now, outputDirectory: output, fetcher });
    expect(result.objects).toBe(3); expect(peak).toBe(2);
    const manifest = await readFile(path.join(output, "artwork-manifest.json"), "utf8"); expect(manifest).not.toMatch(/https:|synthetic-token|signedURL/u);
    expect(hash(Buffer.from(manifest))).toBe(result.manifestSha256);
    await verifySignedArtworkBackup(output, f.inventory); const target = path.join(f.root, "restored"); await reconstructSignedArtworkBackup(output, target, f.inventory);
    for (let i = 0; i < 3; i++) expect(await readFile(path.join(target, f.objects[i].storageKey))).toEqual(f.buffers[i]);
  });
  it.each(["expired", "duplicate", "unauthorized", "wrong-host", "wrong-path"])("rejects %s mapping before HTTP", async kind => {
    const f = await fixture();
    if (kind === "expired") f.mapping.expiresAt = new Date(f.now - 1).toISOString();
    if (kind === "duplicate") f.mapping.objects[1] = f.mapping.objects[0];
    if (kind === "unauthorized") f.mapping.objects[0].storageKey = "other/key.png";
    if (kind === "wrong-host") f.mapping.objects[0].url = "https://example.com/?token=private-token";
    if (kind === "wrong-path") f.mapping.objects[0].url = f.mapping.objects[1].url;
    await expect(downloadSignedArtwork({ inventory: f.inventory, mapping: f.mapping, now: f.now, outputDirectory: path.join(f.root, "backup"), fetcher: f.fetcher })).rejects.toThrow("ARTWORK_DOWNLOAD_FAILED"); expect(f.fetcher).not.toHaveBeenCalled();
  });
  it.each(["expired-http", "missing", "hash", "truncated", "oversized", "mime", "dimensions", "redirect", "network-leak"])("rejects %s responses and cleans only owned output", async kind => {
    const f = await fixture(); const output = path.join(f.root, "backup"); await writeFile(path.join(f.root, "sentinel"), "preserved");
    const fetcher: typeof fetch = async (_url, options) => {
      expect(options?.redirect).toBe("error");
      if (kind === "network-leak") throw new Error("private-token privileged-key https://secret.example");
      if (kind === "missing" || kind === "expired-http") return new Response(null, { status: kind === "missing" ? 404 : 403 });
      if (kind === "redirect") return new Response(null, { status: 302, headers: { location: "https://example.com" } });
      let bytes = new Uint8Array(f.buffers[0]);
      if (kind === "hash") bytes[bytes.length - 1] ^= 1;
      if (kind === "truncated") bytes = bytes.slice(0, -1);
      if (kind === "oversized") bytes = new Uint8Array(bytes.length + 1);
      if (kind === "dimensions") { f.inventory.objects[0].width = 9; }
      return new Response(bytes, { headers: { "content-type": kind === "mime" ? "image/webp" : "image/png" } });
    };
    await expect(downloadSignedArtwork({ inventory: f.inventory, mapping: f.mapping, outputDirectory: output, fetcher })).rejects.toThrow(/^ARTWORK_DOWNLOAD_FAILED$/u);
    await expect(stat(output)).rejects.toThrow(); expect(await readFile(path.join(f.root, "sentinel"), "utf8")).toBe("preserved");
  });
  it("rejects tampered inventory, duplicate keys, and an existing output directory", async () => {
    const f = await fixture(); expect(() => validateInventory(f.bytes)).toThrow();
    const dup = Buffer.from(JSON.stringify({ formatVersion: 1, objects: [f.objects[0], f.objects[0], f.objects[2]] }));
    expect(() => validateInventory(dup, { ...f.policy, sha256: hash(dup) })).toThrow();
    await expect(downloadSignedArtwork({ inventory: f.inventory, mapping: f.mapping, outputDirectory: f.root, fetcher: f.fetcher })).rejects.toThrow(); expect(f.fetcher).not.toHaveBeenCalled();
  });
  it("signs only exact keys for a private Preview bucket for one hour without exposing the key", async () => {
    const f = await fixture(); const privilegedKey = "synthetic-privileged-key";
    const fetcher = vi.fn<typeof fetch>(async (_url, options) => {
      if (!options?.method) return Response.json({ id: PREVIEW_BUCKET, name: PREVIEW_BUCKET, public: false });
      expect(options.method).toBe("POST"); expect(JSON.parse(String(options.body))).toEqual({ expiresIn: 3600, paths: f.objects.map(o => o.storageKey) });
      return Response.json(f.mapping.objects.map(o => ({ path: o.storageKey, signedURL: new URL(o.url).pathname.replace("/storage/v1", "") + "?token=synthetic-token" })));
    });
    const result = await signArtworkUrls({ inventory: f.inventory, privilegedKey, projectRef: PREVIEW_PROJECT, bucket: PREVIEW_BUCKET, fetcher, now: f.now });
    expect(fetcher).toHaveBeenCalledTimes(2); expect(Date.parse(result.expiresAt)).toBe(f.now + 3600_000); expect(JSON.stringify(result)).not.toContain(privilegedKey);
    const file = await writeTemporaryUrlMapping(result); roots.push(path.dirname(file)); expect(JSON.parse(await readFile(file, "utf8"))).toEqual(result);
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
  });
  it("rejects public buckets, wrong projects, and provider errors without leaking secrets", async () => {
    const f = await fixture(); const fetcher = vi.fn<typeof fetch>(async () => { throw Error("privileged-key signed-url"); });
    const options = { inventory: f.inventory, privilegedKey: "synthetic-key", projectRef: PREVIEW_PROJECT, bucket: PREVIEW_BUCKET, fetcher };
    await expect(signArtworkUrls({ ...options, projectRef: "other" })).rejects.toThrow(/^ARTWORK_SIGNING_FAILED$/u); expect(fetcher).not.toHaveBeenCalled();
    await expect(signArtworkUrls(options)).rejects.toThrow(/^ARTWORK_SIGNING_FAILED$/u);
    await expect(signArtworkUrls({ ...options, fetcher: async () => Response.json({ id: PREVIEW_BUCKET, name: PREVIEW_BUCKET, public: true }) })).rejects.toThrow();
  });
});
