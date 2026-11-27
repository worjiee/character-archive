import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { isArtworkMediaType, artworkFileExtension } from "../artwork/validation";
import { validateArchivalArtwork, type ArchivalWarning } from "./archival-artwork";
import type { ArtworkMetadata } from "../artwork/types";

export const PREVIEW_PROJECT = "ofdkiwwggzojofbxpxfr";
export const PREVIEW_BUCKET = "character-archive-artwork";
const ORIGIN = `https://${PREVIEW_PROJECT}.supabase.co`;
export const VERIFIED_ARTWORK_INVENTORY = { count: 350, bytes: 371_728_011, sha256: "62f6f2c18af0f6d06cd0d462f3bd872a9c96bec48c6db18d49cc228ec67aca08" };
type Asset = ArtworkMetadata & { storageKey: string };
export interface Inventory { digest: string; objects: Asset[] }
interface UrlMapping { formatVersion: 1; projectRef: string; bucket: string; inventorySha256: string; expiresAt: string; objects: Array<{ storageKey: string; url: string }> }
interface Manifest { formatVersion: 1; projectRef: string; bucket: string; inventorySha256: string; objects: Array<Asset & { fileName: string }>; archivalWarnings: ArchivalWarning[] }
type Fetcher = typeof fetch;
const fail = () => new Error("ARTWORK_BACKUP_VALIDATION_FAILED");
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** The CLI always uses the pinned production inventory policy; tests supply synthetic pins. */
export function validateInventory(bytes: Uint8Array, expected = VERIFIED_ARTWORK_INVENTORY): Inventory {
  if (bytes.length > 1024 * 1024 || sha(bytes) !== expected.sha256) throw fail();
  const value = JSON.parse(Buffer.from(bytes).toString("utf8"));
  if (value.formatVersion !== 1 || !Array.isArray(value.objects) || value.objects.length !== expected.count) throw fail();
  const keys = new Set<string>(); let total = 0;
  for (const a of value.objects) {
    if (!isArtworkMediaType(a.mediaType) || !/^[a-f0-9]{64}$/u.test(a.sha256) || a.storageKey !== `artwork/sha256/${a.sha256}.${artworkFileExtension(a.mediaType)}` || keys.has(a.storageKey) || !Number.isSafeInteger(a.byteLength) || a.byteLength < 1 || a.byteLength > 32 * 1024 * 1024 || !Number.isSafeInteger(a.width) || a.width < 1 || !Number.isSafeInteger(a.height) || a.height < 1) throw fail();
    keys.add(a.storageKey); total += a.byteLength;
  }
  if (total !== expected.bytes) throw fail();
  return { digest: expected.sha256, objects: value.objects };
}

function objectPath(key: string) { return `/storage/v1/object/sign/${PREVIEW_BUCKET}/${key.split("/").map(encodeURIComponent).join("/")}`; }
function checkedUrl(value: string, key: string): string {
  const u = new URL(value);
  if (u.origin !== ORIGIN || u.pathname !== objectPath(key) || u.username || u.password || u.hash || !u.searchParams.get("token") || [...u.searchParams.keys()].some(k => k !== "token")) throw fail();
  return u.href;
}
async function json(response: Response): Promise<unknown> {
  if (!response.ok) throw fail();
  const bytes = await readBounded(response, 2 * 1024 * 1024);
  return JSON.parse(bytes.toString("utf8"));
}
async function readBounded(response: Response, maximum: number): Promise<Buffer> {
  if (!response.body) throw fail();
  const reader = response.body.getReader(); const chunks: Buffer[] = []; let size = 0;
  try {
    for (;;) { const { done, value } = await reader.read(); if (done) break; const b = Buffer.from(value); size += b.length; if (size > maximum) throw fail(); chunks.push(b); }
    return Buffer.concat(chunks);
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

/** This component alone receives the privileged key. No URL or provider error is logged. */
export async function signArtworkUrls(input: { inventory: Inventory; projectRef: string; bucket: string; privilegedKey: string; fetcher?: Fetcher; now?: number }): Promise<UrlMapping> {
  try {
    if (input.projectRef !== PREVIEW_PROJECT || input.bucket !== PREVIEW_BUCKET || !input.privilegedKey) throw fail();
    const request = input.fetcher ?? fetch; const now = input.now ?? Date.now();
    const headers = { apikey: input.privilegedKey, Authorization: `Bearer ${input.privilegedKey}`, "Content-Type": "application/json" };
    const bucket = await json(await request(`${ORIGIN}/storage/v1/bucket/${PREVIEW_BUCKET}`, { headers, redirect: "error", signal: AbortSignal.timeout(30_000) })) as { id?: string; name?: string; public?: boolean };
    if (bucket.id !== PREVIEW_BUCKET || bucket.name !== PREVIEW_BUCKET || bucket.public !== false) throw fail();
    const result = await json(await request(`${ORIGIN}/storage/v1/object/sign/${PREVIEW_BUCKET}`, { method: "POST", headers, redirect: "error", signal: AbortSignal.timeout(30_000), body: JSON.stringify({ expiresIn: 3600, paths: input.inventory.objects.map(a => a.storageKey) }) })) as Array<{ path?: string; signedURL?: string; error?: unknown }>;
    if (!Array.isArray(result) || result.length !== input.inventory.objects.length) throw fail();
    const allowed = new Set(input.inventory.objects.map(a => a.storageKey));
    const objects = result.map(r => {
      if (r.error || !r.path || !allowed.delete(r.path) || !r.signedURL) throw fail();
      const url = r.signedURL.startsWith("/object/sign/") ? `${ORIGIN}/storage/v1${r.signedURL}` : new URL(r.signedURL, ORIGIN).href;
      return { storageKey: r.path, url: checkedUrl(url, r.path) };
    });
    return { formatVersion: 1, projectRef: PREVIEW_PROJECT, bucket: PREVIEW_BUCKET, inventorySha256: input.inventory.digest, expiresAt: new Date(now + 3600_000).toISOString(), objects };
  } catch { throw new Error("ARTWORK_SIGNING_FAILED"); }
}

async function restrict(directory: string) {
  if (process.platform === "win32") {
    const run = promisify(execFile); const { stdout } = await run("whoami", []);
    await run("icacls", [directory, "/inheritance:r", "/grant:r", `${stdout.trim()}:(OI)(CI)F`]);
  }
}
export async function writeTemporaryUrlMapping(mapping: UrlMapping): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "preview-artwork-urls-"));
  try { await restrict(dir); const file = path.join(dir, "download-urls.json"); await writeFile(file, JSON.stringify(mapping), { flag: "wx", mode: 0o600 }); return file; }
  catch { await rm(dir, { recursive: true, force: true }); throw new Error("ARTWORK_MAPPING_WRITE_FAILED"); }
}
function validateMapping(value: unknown, inventory: Inventory, now: number): UrlMapping {
  const m = value as UrlMapping;
  if (m?.formatVersion !== 1 || m.projectRef !== PREVIEW_PROJECT || m.bucket !== PREVIEW_BUCKET || m.inventorySha256 !== inventory.digest || !Number.isFinite(Date.parse(m.expiresAt)) || Date.parse(m.expiresAt) <= now || Date.parse(m.expiresAt) > now + 3600_000 || !Array.isArray(m.objects) || m.objects.length !== inventory.objects.length) throw fail();
  const allowed = new Set(inventory.objects.map(a => a.storageKey));
  for (const o of m.objects) { if (!allowed.delete(o.storageKey)) throw fail(); checkedUrl(o.url, o.storageKey); }
  return m;
}
async function reserveOutput(directory: string) {
  const target = path.resolve(directory); const parent = await realpath(path.dirname(target)); const repo = await realpath(process.cwd());
  const relative = path.relative(repo, path.join(parent, path.basename(target)));
  if (!relative || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))) throw fail();
  await mkdir(target, { mode: 0o700 });
  try { await restrict(target); } catch { await rm(target, { recursive: true, force: true }); throw fail(); }
  return target;
}
async function validateFile(file: string, asset: Asset, inventory: Inventory) {
  const info = await lstat(file); if (!info.isFile() || info.size !== asset.byteLength || info.size > 32 * 1024 * 1024) throw fail();
  return validateArchivalArtwork(new Uint8Array(await readFile(file)), asset, inventory);
}

/** No API key input. Fetches only exact signed objects; never follows a redirect. */
export async function downloadSignedArtwork(input: { inventory: Inventory; mapping: unknown; outputDirectory: string; fetcher?: Fetcher; now?: number }): Promise<{ objects: number; bytes: number; manifestSha256: string }> {
  let output: string | undefined;
  try {
    const mapping = validateMapping(input.mapping, input.inventory, input.now ?? Date.now());
    output = await reserveOutput(input.outputDirectory); const root = output;
    await mkdir(path.join(root, "artwork"), { mode: 0o700 });
    const urls = new Map(mapping.objects.map(o => [o.storageKey, o.url])); const request = input.fetcher ?? fetch;
    let cursor = 0; let failure: unknown; const controller = new AbortController(); const archivalWarnings: ArchivalWarning[] = [];
    const objects = input.inventory.objects.map(a => ({ ...a, fileName: `artwork/${a.sha256}.${artworkFileExtension(a.mediaType)}` }));
    async function worker() {
      try { while (!failure) {
        const a = objects[cursor++]; if (!a) return;
        if (Date.parse(mapping.expiresAt) <= (input.now ?? Date.now())) throw fail();
        const response = await request(urls.get(a.storageKey)!, { redirect: "error", cache: "no-store", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)]) });
        if (!response.ok || response.redirected || !response.body || response.headers.get("content-type")?.split(";")[0].trim() !== a.mediaType) throw fail();
        const length = response.headers.get("content-length"); if (length !== null && Number(length) !== a.byteLength) throw fail();
        let size = 0; const hash = createHash("sha256");
        const limiter = new Transform({ transform(chunk: Buffer, _enc, cb) { size += chunk.length; if (size > a.byteLength) return cb(fail()); hash.update(chunk); cb(null, chunk); } });
        const file = path.join(root, a.fileName);
        await pipeline(Readable.fromWeb(response.body as never), limiter, createWriteStream(file, { flags: "wx", mode: 0o600 }));
        if (size !== a.byteLength || hash.digest("hex") !== a.sha256) throw fail();
        const warning = await validateFile(file, a, input.inventory); if (warning) archivalWarnings.push(warning);
      } } catch (error) { failure = error; controller.abort(); }
    }
    await Promise.all([worker(), worker()]); if (failure) throw fail();
    archivalWarnings.sort((a, b) => a.sha256.localeCompare(b.sha256));
    const manifest: Manifest = { formatVersion: 1, projectRef: PREVIEW_PROJECT, bucket: PREVIEW_BUCKET, inventorySha256: input.inventory.digest, objects, archivalWarnings };
    const bytes = Buffer.from(JSON.stringify(manifest, null, 2));
    await writeFile(path.join(root, "artwork-manifest.json"), bytes, { flag: "wx", mode: 0o600 });
    await verifySignedArtworkBackup(root, input.inventory);
    return { objects: objects.length, bytes: objects.reduce((n, a) => n + a.byteLength, 0), manifestSha256: sha(bytes) };
  } catch { if (output) await rm(output, { recursive: true, force: true }); throw new Error("ARTWORK_DOWNLOAD_FAILED"); }
}

export async function verifySignedArtworkBackup(directory: string, inventory: Inventory): Promise<void> {
  try {
    const raw = await readFile(path.join(directory, "artwork-manifest.json")); if (raw.length > 1024 * 1024) throw fail();
    const m = JSON.parse(raw.toString("utf8")) as Manifest;
    if (m.formatVersion !== 1 || m.projectRef !== PREVIEW_PROJECT || m.bucket !== PREVIEW_BUCKET || m.inventorySha256 !== inventory.digest || !Array.isArray(m.objects) || m.objects.length !== inventory.objects.length) throw fail();
    const expected = new Map(inventory.objects.map(a => [a.storageKey, a])); const warnings: ArchivalWarning[] = [];
    for (const a of m.objects) {
      const e = expected.get(a.storageKey); if (!e || ["sha256", "mediaType", "byteLength", "width", "height"].some(k => a[k as keyof Asset] !== e[k as keyof Asset]) || a.fileName !== `artwork/${e.sha256}.${artworkFileExtension(e.mediaType)}`) throw fail();
      expected.delete(a.storageKey); const warning = await validateFile(path.join(directory, a.fileName), e, inventory); if (warning) warnings.push(warning);
    }
    warnings.sort((a, b) => a.sha256.localeCompare(b.sha256)); if (JSON.stringify(m.archivalWarnings) !== JSON.stringify(warnings)) throw fail();
  } catch { throw new Error("ARTWORK_BACKUP_VERIFY_FAILED"); }
}
export async function reconstructSignedArtworkBackup(source: string, target: string, inventory: Inventory): Promise<void> {
  await verifySignedArtworkBackup(source, inventory); const output = await reserveOutput(target);
  try {
    const m = JSON.parse(await readFile(path.join(source, "artwork-manifest.json"), "utf8")) as Manifest;
    for (const a of m.objects) { const file = path.join(output, ...a.storageKey.split("/")); await mkdir(path.dirname(file), { recursive: true, mode: 0o700 }); await writeFile(file, await readFile(path.join(source, a.fileName)), { flag: "wx", mode: 0o600 }); await validateFile(file, a, inventory); }
    await writeFile(path.join(output, "archival-warnings.json"), JSON.stringify(m.archivalWarnings, null, 2), { flag: "wx", mode: 0o600 });
  } catch { await rm(output, { recursive: true, force: true }); throw new Error("ARTWORK_RECONSTRUCTION_FAILED"); }
}
