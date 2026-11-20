import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({
  requireUserApiSession: vi.fn(),
  getAuthenticatedUserApiSession: vi.fn(),
  visibleCharacterWhere: vi.fn(() => ({ status: "ACTIVE", publishedAt: { not: null } })),
}));
const database = vi.hoisted(() => ({ findFirst: vi.fn(), versionFindFirst: vi.fn() }));
const objectStore = vi.hoisted(() => ({ readFinal: vi.fn() }));

vi.mock("@/src/lib/auth", () => auth);
vi.mock("@/lib/prisma", () => ({ prisma: {
  character: { findFirst: database.findFirst },
  characterVersion: { findFirst: database.versionFindFirst },
} }));
vi.mock("@/src/lib/artwork/index", () => ({
  getArtworkObjectStore: () => objectStore,
  isArtworkMediaType: (value: unknown) => value === "image/png" || value === "image/webp" || value === "image/jpeg",
  finalArtworkStorageKey: (sha256: string, mediaType: string) => {
    const extension = mediaType === "image/webp" ? "webp" : mediaType === "image/jpeg" ? "jpg" : "png";
    return `artwork/sha256/${sha256}.${extension}`;
  },
  assertMetadataMatchesBytes: vi.fn(),
  artworkResponse: (bytes: Uint8Array, options: { etag: string; mediaType: string }) => new Response(Buffer.from(bytes), {
    headers: { "Content-Type": options.mediaType, ETag: `"${options.etag}"` },
  }),
}));

import { GET } from "./route";

const principal = { userId: "user-a", username: "a", displayName: "A", role: "MEMBER" as const };
const finalBytes = Uint8Array.of(1, 2, 3, 4);
const digest = createHash("sha256").update(finalBytes).digest("hex");

describe("durable Character artwork route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    auth.requireUserApiSession.mockResolvedValue(null);
    auth.getAuthenticatedUserApiSession.mockResolvedValue({ sessionId: "session-a", principal });
    database.findFirst.mockResolvedValue({
      artwork: { sha256: digest, mediaType: "image/png", byteLength: 4, width: 1, height: 1, storageKey: `artwork/sha256/${digest}.png` },
    });
    objectStore.readFinal.mockResolvedValue(finalBytes);
  });

  it("applies the ordinary Character visibility predicate before reading storage", async () => {
    const response = await GET(new Request("http://localhost/api/characters/character-a/artwork"), {
      params: Promise.resolve({ id: "character-a" }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(database.findFirst).toHaveBeenCalledWith({
      where: { AND: [{ id: "character-a" }, { status: "ACTIVE", publishedAt: { not: null } }] },
      select: { artwork: { select: { sha256: true, mediaType: true, byteLength: true, width: true, height: true, storageKey: true } } },
    });
    expect(auth.visibleCharacterWhere).toHaveBeenCalledWith(principal);
    expect(objectStore.readFinal).toHaveBeenCalledWith(`artwork/sha256/${digest}.png`);
  });

  it("serves current WebP using its stored MIME", async () => {
    database.findFirst.mockResolvedValue({
      artwork: { sha256: digest, mediaType: "image/webp", byteLength: 4, width: 1, height: 1, storageKey: `artwork/sha256/${digest}.webp` },
    });
    const response = await GET(new Request("http://localhost/api/characters/character-a/artwork"), {
      params: Promise.resolve({ id: "character-a" }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/webp");
  });

  it("serves current JPEG using its stored MIME and canonical key", async () => {
    database.findFirst.mockResolvedValue({
      artwork: { sha256: digest, mediaType: "image/jpeg", byteLength: 4, width: 1, height: 1, storageKey: `artwork/sha256/${digest}.jpg` },
    });
    const response = await GET(new Request("http://localhost/api/characters/character-a/artwork"), {
      params: Promise.resolve({ id: "character-a" }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/jpeg");
    expect(objectStore.readFinal).toHaveBeenCalledWith(`artwork/sha256/${digest}.jpg`);
  });

  it("serves historical artwork only when the hash belongs to the same Character", async () => {
    const historicalBytes = Uint8Array.of(4, 3, 2, 1);
    const historicalDigest = createHash("sha256").update(historicalBytes).digest("hex");
    objectStore.readFinal.mockResolvedValue(historicalBytes);
    database.versionFindFirst.mockResolvedValue({
      artwork: { sha256: historicalDigest, mediaType: "image/webp", byteLength: 4, width: 1, height: 1, storageKey: `artwork/sha256/${historicalDigest}.webp` },
    });
    const response = await GET(new Request(`http://localhost/api/characters/character-a/artwork?v=${historicalDigest}`), {
      params: Promise.resolve({ id: "character-a" }),
    });
    expect(response.status).toBe(200);
    expect(database.versionFindFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { characterId: "character-a", artworkSha256: historicalDigest },
    }));
  });

  it("serves historical JPEG only when linked to the requested Character", async () => {
    const historicalBytes = Uint8Array.of(9, 8, 7, 6);
    const historicalDigest = createHash("sha256").update(historicalBytes).digest("hex");
    objectStore.readFinal.mockResolvedValue(historicalBytes);
    database.versionFindFirst.mockResolvedValue({
      artwork: { sha256: historicalDigest, mediaType: "image/jpeg", byteLength: 4, width: 1, height: 1, storageKey: `artwork/sha256/${historicalDigest}.jpg` },
    });
    const response = await GET(new Request(`http://localhost/api/characters/character-a/artwork?v=${historicalDigest}`), {
      params: Promise.resolve({ id: "character-a" }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/jpeg");
  });

  it("returns 404 for an unknown historical artwork hash instead of falling back", async () => {
    database.versionFindFirst.mockResolvedValue(null);
    const response = await GET(new Request(`http://localhost/api/characters/character-a/artwork?v=${"f".repeat(64)}`), {
      params: Promise.resolve({ id: "character-a" }),
    });
    expect(response.status).toBe(404);
    expect(objectStore.readFinal).not.toHaveBeenCalled();
  });

  it("returns not found without reading storage for restricted or unlinked Characters", async () => {
    database.findFirst.mockResolvedValue(null);
    const response = await GET(new Request("http://localhost/api/characters/restricted/artwork"), {
      params: Promise.resolve({ id: "restricted" }),
    });
    expect(response.status).toBe(404);
    expect(objectStore.readFinal).not.toHaveBeenCalled();
  });

  it("does not serve an object whose byte length disagrees with durable metadata", async () => {
    objectStore.readFinal.mockResolvedValue(Uint8Array.of(1));
    const response = await GET(new Request("http://localhost/api/characters/character-a/artwork"), {
      params: Promise.resolve({ id: "character-a" }),
    });
    expect(response.status).toBe(404);
  });

  it("preserves the shared authentication gate", async () => {
    auth.requireUserApiSession.mockResolvedValue(new Response(null, { status: 401 }));
    const response = await GET(new Request("http://localhost/api/characters/character-a/artwork"), {
      params: Promise.resolve({ id: "character-a" }),
    });
    expect(response.status).toBe(401);
    expect(database.findFirst).not.toHaveBeenCalled();
  });
});
