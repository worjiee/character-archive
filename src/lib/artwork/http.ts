import type { ArtworkMediaType } from "./types";

export function artworkResponse(bytes: Uint8Array, options: { etag: string; mediaType: ArtworkMediaType; pending?: boolean; request?: Request }): Response {
  const etag = `"${options.etag}"`;
  if (!options.pending && options.request?.headers.get("if-none-match") === etag) {
    return new Response(null, { status: 304, headers: finalHeaders(etag, options.mediaType) });
  }
  return new Response(Buffer.from(bytes), {
    headers: options.pending
      ? {
          "Cache-Control": "private, no-store",
          "Content-Disposition": "inline",
          "Content-Type": options.mediaType,
          "X-Content-Type-Options": "nosniff",
          Vary: "Cookie",
        }
      : finalHeaders(etag, options.mediaType),
  });
}

function finalHeaders(etag: string, mediaType: ArtworkMediaType): Record<string, string> {
  return {
    "Cache-Control": "private, max-age=3600, stale-while-revalidate=86400",
    "Content-Disposition": "inline",
    "Content-Type": mediaType,
    "X-Content-Type-Options": "nosniff",
    ETag: etag,
    Vary: "Cookie",
  };
}
