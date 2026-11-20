import { describe, expect, it } from "vitest";
import { artworkResponse } from "./http";

describe("artwork HTTP responses", () => {
  it("keeps pending artwork private and uncacheable", () => {
    const response = artworkResponse(Uint8Array.of(1), { etag: "a".repeat(64), mediaType: "image/png", pending: true });
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("vary")).toBe("Cookie");
  });

  it("uses private immutable caching and digest ETags for final artwork", () => {
    const digest = "a".repeat(64);
    const response = artworkResponse(Uint8Array.of(1), { etag: digest, mediaType: "image/png" });
    expect(response.headers.get("cache-control")).toBe("private, max-age=3600, stale-while-revalidate=86400");
    expect(response.headers.get("etag")).toBe(`"${digest}"`);
    const notModified = artworkResponse(Uint8Array.of(1), {
      etag: digest,
      mediaType: "image/png",
      request: new Request("http://localhost/artwork", { headers: { "if-none-match": `"${digest}"` } }),
    });
    expect(notModified.status).toBe(304);
  });

  it("serves WebP with its stored MIME type", () => {
    const response = artworkResponse(Uint8Array.of(1), { etag: "b".repeat(64), mediaType: "image/webp" });
    expect(response.headers.get("content-type")).toBe("image/webp");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("serves JPEG with its stored MIME type and private response controls", () => {
    const response = artworkResponse(Uint8Array.of(1), { etag: "c".repeat(64), mediaType: "image/jpeg" });
    expect(response.headers.get("content-type")).toBe("image/jpeg");
    expect(response.headers.get("cache-control")).toContain("private");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  });
});
