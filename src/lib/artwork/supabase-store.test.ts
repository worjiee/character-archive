import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import sharp from "sharp";
import { ArtworkStorageError, finalArtworkStorageKey } from "./local-store";
import {
  readSupabaseCredentials,
  SupabaseArtworkObjectStore,
  type SupabaseStorageOperations,
} from "./supabase-store";

class MemorySupabaseOperations implements SupabaseStorageOperations {
  readonly objects = new Map<string, Uint8Array>();
  readonly contentTypes = new Map<string, string>();

  async get(bucket: string, pathname: string): Promise<Uint8Array | null> {
    const bytes = this.objects.get(`${bucket}/${pathname}`);
    return bytes ? new Uint8Array(bytes) : null;
  }

  async put(bucket: string, pathname: string, bytes: Uint8Array, options: { upsert: boolean; contentType: "image/png" | "image/webp" | "image/jpeg" }): Promise<void> {
    const key = `${bucket}/${pathname}`;
    await Promise.resolve();
    if (!options.upsert && this.objects.has(key)) throw new ArtworkStorageError("already exists");
    this.objects.set(key, new Uint8Array(bytes));
    this.contentTypes.set(key, options.contentType);
  }

  async head(bucket: string, pathname: string): Promise<{ size: number } | null> {
    const bytes = this.objects.get(`${bucket}/${pathname}`);
    return bytes ? { size: bytes.byteLength } : null;
  }

  async delete(bucket: string, pathnames: string[]): Promise<void> {
    for (const p of pathnames) {
      this.objects.delete(`${bucket}/${p}`);
    }
  }

  async list(bucket: string, prefix: string): Promise<Array<{ name: string; id: string }>> {
    const prefixKey = `${bucket}/${prefix}`;
    const results: Array<{ name: string; id: string }> = [];
    for (const key of this.objects.keys()) {
      if (key.startsWith(prefixKey)) {
        const name = key.slice(`${bucket}/`.length);
        results.push({ name, id: name });
      }
    }
    return results;
  }
}

describe("Supabase artwork object-store provider", () => {
  it("fails closed without server-side credentials", () => {
    expect(() => readSupabaseCredentials({})).toThrow(ArtworkStorageError);
    expect(() =>
      readSupabaseCredentials({
        DATABASE_SUPABASE_URL: "https://example.supabase.co",
        DATABASE_SUPABASE_SERVICE_ROLE_KEY: "[SENSITIVE]",
      }),
    ).toThrow(ArtworkStorageError);
  });

  it("reads credentials correctly from DATABASE_SUPABASE_URL and SERVICE_ROLE_KEY", () => {
    const creds = readSupabaseCredentials({
      DATABASE_SUPABASE_URL: "https://test.supabase.co",
      DATABASE_SUPABASE_SERVICE_ROLE_KEY: "service-key-123",
    });
    expect(creds).toEqual({
      url: "https://test.supabase.co",
      serviceRoleKey: "service-key-123",
    });
  });

  it("stores, promotes, reads, and deletes final artwork objects", () => {
    const memory = new MemorySupabaseOperations();
    const store = new SupabaseArtworkObjectStore(
      { url: "https://test.supabase.co", serviceRoleKey: "key" },
      memory,
      "character-archive-artwork",
    );

    const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const metadata = {
      sha256,
      mediaType: "image/png" as const,
      byteLength: bytes.byteLength,
      width: 100,
      height: 100,
    };

    return (async () => {
      const promoted = await store.putVerifiedFinal(bytes, metadata);
      expect(promoted.storageKey).toBe(finalArtworkStorageKey(sha256));
      expect(promoted.created).toBe(true);

      const exists = await store.statFinal(promoted.storageKey);
      expect(exists).toBe(true);

      const retrieved = await store.readFinal(promoted.storageKey);
      expect(retrieved).not.toBeNull();
      expect(retrieved).toEqual(bytes);

      await store.deleteFinal(promoted.storageKey);
      const afterDelete = await store.statFinal(promoted.storageKey);
      expect(afterDelete).toBe(false);
    })();
  });

  it("stores WebP under a MIME-derived immutable key", async () => {
    const memory = new MemorySupabaseOperations();
    const store = new SupabaseArtworkObjectStore(
      { url: "https://test.supabase.co", serviceRoleKey: "key" },
      memory,
      "character-archive-artwork",
    );
    const bytes = new Uint8Array(await sharp({
      create: { width: 2, height: 3, channels: 4, background: { r: 1, g: 2, b: 3, alpha: 0.5 } },
    }).webp({ lossless: true }).toBuffer());
    const metadata = {
      sha256: createHash("sha256").update(bytes).digest("hex"),
      mediaType: "image/webp" as const,
      byteLength: bytes.byteLength,
      width: 2,
      height: 3,
    };
    const promoted = await store.putVerifiedFinal(bytes, metadata);
    expect(promoted.storageKey).toBe(finalArtworkStorageKey(metadata.sha256, "image/webp"));
    expect(promoted.storageKey.endsWith(".webp")).toBe(true);
    expect(memory.contentTypes.get(`${store.bucket}/${promoted.storageKey}`)).toBe("image/webp");
  });

  it("stores JPEG bytes under a canonical immutable jpg key", async () => {
    const memory = new MemorySupabaseOperations();
    const store = new SupabaseArtworkObjectStore(
      { url: "https://test.supabase.co", serviceRoleKey: "key" },
      memory,
      "character-archive-artwork",
    );
    const bytes = new Uint8Array(await sharp({
      create: { width: 3, height: 2, channels: 3, background: { r: 4, g: 5, b: 6 } },
    }).jpeg({ progressive: true }).toBuffer());
    const metadata = {
      sha256: createHash("sha256").update(bytes).digest("hex"),
      mediaType: "image/jpeg" as const,
      byteLength: bytes.byteLength,
      width: 3,
      height: 2,
    };
    const promoted = await store.putVerifiedFinal(bytes, metadata);
    expect(promoted.storageKey).toBe(finalArtworkStorageKey(metadata.sha256, "image/jpeg"));
    expect(promoted.storageKey.endsWith(".jpg")).toBe(true);
    expect(memory.contentTypes.get(`${store.bucket}/${promoted.storageKey}`)).toBe("image/jpeg");
    expect(memory.objects.get(`${store.bucket}/${promoted.storageKey}`)).toEqual(bytes);
  });

  it("rejects conflicting existing bytes and never overwrites them", async () => {
    const memory = new MemorySupabaseOperations();
    const store = new SupabaseArtworkObjectStore(
      { url: "https://test.supabase.co", serviceRoleKey: "key" }, memory, "bucket",
    );
    const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
    const metadata = {
      sha256: createHash("sha256").update(bytes).digest("hex"),
      mediaType: "image/png" as const,
      byteLength: bytes.byteLength,
      width: 1,
      height: 1,
    };
    const key = finalArtworkStorageKey(metadata.sha256);
    const conflicting = bytes.slice();
    conflicting[conflicting.length - 1] ^= 0xff;
    memory.objects.set(`bucket/${key}`, conflicting);
    await expect(store.putVerifiedFinal(bytes, metadata)).rejects.toBeInstanceOf(ArtworkStorageError);
    expect(memory.objects.get(`bucket/${key}`)).toEqual(conflicting);
  });

  it("reuses a concurrent create only after authoritative byte verification", async () => {
    const memory = new MemorySupabaseOperations();
    const store = new SupabaseArtworkObjectStore(
      { url: "https://test.supabase.co", serviceRoleKey: "key" }, memory, "bucket",
    );
    const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 9, 8, 7, 6]);
    const metadata = {
      sha256: createHash("sha256").update(bytes).digest("hex"),
      mediaType: "image/png" as const,
      byteLength: bytes.byteLength,
      width: 1,
      height: 1,
    };
    const results = await Promise.all([
      store.putVerifiedFinal(bytes, metadata),
      store.putVerifiedFinal(bytes, metadata),
    ]);
    expect(results.filter((result) => result.created)).toHaveLength(1);
    expect(results.filter((result) => !result.created)).toHaveLength(1);
  });
});
