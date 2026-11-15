import { ImportAuthorizationError, isImportWriteConflict } from "../../../src/lib/importers/persistence/authorization";
import { DevelopmentFixtureError } from "../../../src/lib/importers/development";
import {
  JanitorNormalizationError,
  ManualJanitorImportError,
} from "../../../src/lib/importers/janitor";
import { SourceLinkingError } from "../../../src/lib/importers/persistence";
import { SourceRetrievalError } from "../../../src/lib/importers/retrieval";
import { BridgeError } from "../../../src/lib/bridge/errors";
import { ImportPreviewJobError } from "../../../src/lib/importers/preview-jobs";
import { FallbackReviewError } from "../../../src/lib/importers/fallback-review";
import { ArtworkStorageConfigurationError, PendingArtworkError } from "../../../src/lib/artwork";

export const MAX_IMPORT_REQUEST_BYTES = 2 * 1024 * 1024;
export type ImportMethod = "automatic-url" | "manual-json" | "browser-bridge" | "artifact-upload";
export type ImportLinkMode = "CREATE_SEPARATE" | "ATTACH_TO_EXISTING";

export interface ImportErrorResponse {
  error: {
    code: string;
    message: string;
    provider?: string;
    savedCharacterId?: string;
  };
}

export function getSourceUrl(body: unknown): string {
  if (!isRecord(body) || typeof body.url !== "string" || body.url.trim().length === 0) {
    throw new ImportRequestError("MISSING_SOURCE_URL", "A Janitor AI character URL is required.");
  }
  return body.url.trim();
}

export function getImportMethod(body: unknown): ImportMethod {
  if (!isRecord(body) || body.method === undefined) return "automatic-url";
  if (body.method !== "automatic-url" && body.method !== "manual-json" && body.method !== "browser-bridge" && body.method !== "artifact-upload") {
    throw new ImportRequestError("INVALID_IMPORT_METHOD", "A valid import method is required.");
  }
  return body.method;
}

export function getPreviewJobId(body: unknown): string {
  if (!isRecord(body) || typeof body.previewJobId !== "string") {
    throw new ImportRequestError("PREVIEW_NOT_FOUND", "An import preview is required.");
  }
  const previewJobId = body.previewJobId.trim();
  if (previewJobId.length < 16 || previewJobId.length > 128 || !/^[A-Za-z0-9_-]+$/.test(previewJobId)) {
    throw new ImportRequestError("PREVIEW_NOT_FOUND", "The import preview could not be found.", 404);
  }
  return previewJobId;
}

export function getSourceJson(body: unknown): string {
  if (!isRecord(body) || typeof body.sourceJson !== "string" || body.sourceJson.trim().length === 0) {
    throw new ImportRequestError("MISSING_CHARACTER_JSON", "Janitor character JSON is required.");
  }
  return body.sourceJson;
}

export function getLinkSelection(body: unknown): {
  linkMode?: ImportLinkMode;
  targetCharacterId?: string;
} {
  if (!isRecord(body)) return {};
  const linkMode = body.linkMode;
  const targetCharacterId =
    typeof body.targetCharacterId === "string"
      ? body.targetCharacterId.trim()
      : undefined;

  if (linkMode === undefined) {
    if (targetCharacterId) {
      throw new ImportRequestError(
        "INVALID_LINK_SELECTION",
        "targetCharacterId cannot be supplied without linkMode: ATTACH_TO_EXISTING.",
        400,
      );
    }
    return {};
  }

  if (linkMode === "CREATE_SEPARATE") {
    if (targetCharacterId) {
      throw new ImportRequestError(
        "INVALID_LINK_SELECTION",
        "targetCharacterId cannot be provided when linkMode is CREATE_SEPARATE.",
        400,
      );
    }
    return { linkMode: "CREATE_SEPARATE" };
  }

  if (linkMode === "ATTACH_TO_EXISTING") {
    if (!targetCharacterId) {
      throw new ImportRequestError(
        "INVALID_LINK_SELECTION",
        "targetCharacterId is required when linkMode is ATTACH_TO_EXISTING.",
        400,
      );
    }
    return { linkMode: "ATTACH_TO_EXISTING", targetCharacterId };
  }

  throw new ImportRequestError(
    "INVALID_LINK_SELECTION",
    "Invalid linkMode provided. Must be CREATE_SEPARATE or ATTACH_TO_EXISTING.",
    400,
  );
}

export function importErrorResponse(error: unknown, persistence = false): Response {
  if (error instanceof ImportAuthorizationError || isImportWriteConflict(error)) {
    return jsonError("IMPORT_CONFLICT", "This import cannot be saved. Ask an administrator to review it.", 409);
  }

  if (error instanceof BridgeError) {
    return jsonError(error.code, error.message, error.status);
  }

  if (error instanceof ImportPreviewJobError) {
    return jsonError(error.code, error.message, error.status);
  }

  if (error instanceof FallbackReviewError) {
    return jsonError(error.code, error.message, error.status);
  }

  if (error instanceof PendingArtworkError) {
    return jsonError(error.code, error.message, error.status);
  }

  if (error instanceof ArtworkStorageConfigurationError) {
    return jsonError("ARTWORK_STORAGE_UNAVAILABLE", error.message, 503);
  }

  if (error instanceof ImportRequestError) {
    return jsonError(error.code, error.message, error.status);
  }

  if (error instanceof SourceLinkingError) {
    return jsonError(error.code, error.message, error.status);
  }

  if (error instanceof SourceRetrievalError) {
    let status = 400;
    switch (error.code) {
      case "NOT_FOUND":
        status = 404;
        break;
      case "AUTH_REQUIRED":
        status = 401;
        break;
      case "SOURCE_RETRIEVAL_AUTH_REQUIRED":
        status = 424;
        break;
      case "RATE_LIMITED":
        status = 429;
        break;
      case "INVALID_SOURCE_PAYLOAD":
        status = 422;
        break;
      case "RETRIEVAL_TIMEOUT":
      case "SOURCE_UNAVAILABLE":
        status = 503;
        break;
      case "UNSUPPORTED_SOURCE":
      case "INVALID_URL":
      default:
        status = 400;
        break;
    }
    return jsonError(
      error.code,
      error.message,
      status,
      undefined,
      error.code === "SOURCE_RETRIEVAL_AUTH_REQUIRED" ? error.platform : undefined,
    );
  }

  if (error instanceof DevelopmentFixtureError) {
    const status = error.code === "FIXTURE_UNAVAILABLE" ? 404 : 503;
    return jsonError(error.code, error.message, status);
  }

  if (error instanceof JanitorNormalizationError) {
    return jsonError(error.code, error.message, 422);
  }

  if (error instanceof ManualJanitorImportError) {
    const status = error.code === "CHARACTER_JSON_TOO_LARGE" ? 413 :
      error.code === "INVALID_CHARACTER_RESPONSE" || error.code === "INVALID_CHARACTER_ID" || error.code === "MISSING_CHARACTER_NAME" ? 422 : 400;
    return jsonError(error.code, error.message, status);
  }

  if (persistence && isPrismaTransactionExpiration(error)) {
    return jsonError(
      "IMPORT_TRANSACTION_TIMEOUT",
      "The character save took too long and was safely rolled back. Please try again.",
      503,
    );
  }

  if (error instanceof TypeError) {
    return jsonError("INVALID_IMPORT_REQUEST", "The import request could not be processed.", 400);
  }

  console.error(persistence ? "Character persistence failed" : "Character preview failed", error);
  return jsonError(
    persistence ? "PERSISTENCE_FAILED" : "PREVIEW_FAILED",
    persistence
      ? "The character could not be saved. Please try again."
      : "The character preview could not be created. Please try again.",
    500,
  );
}

export async function readJson(request: Request): Promise<unknown> {
  const declaredLength = Number(request.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_IMPORT_REQUEST_BYTES) {
    throw new ImportRequestError(
      "IMPORT_PAYLOAD_TOO_LARGE",
      "Import requests must be 2 MB or smaller.",
      413,
    );
  }

  try {
    return JSON.parse(await readRequestText(request));
  } catch (error) {
    if (error instanceof ImportRequestError) throw error;
    throw new ImportRequestError("INVALID_REQUEST_JSON", "The request body must be valid JSON.");
  }
}

export class ImportRequestError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = "ImportRequestError";
    this.code = code;
    this.status = status;
  }
}

async function readRequestText(request: Request): Promise<string> {
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let byteLength = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    byteLength += value.byteLength;
    if (byteLength > MAX_IMPORT_REQUEST_BYTES) {
      await reader.cancel();
      throw new ImportRequestError(
        "IMPORT_PAYLOAD_TOO_LARGE",
        "Import requests must be 2 MB or smaller.",
        413,
      );
    }
    chunks.push(value);
  }

  const bytes = new Uint8Array(byteLength);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

function jsonError(code: string, message: string, status: number, savedCharacterId?: string, provider?: string): Response {
  return Response.json({
    error: { code, message, ...(provider ? { provider } : {}), ...(savedCharacterId ? { savedCharacterId } : {}) },
  } satisfies ImportErrorResponse, { status });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPrismaTransactionExpiration(error: unknown): boolean {
  return isRecord(error) && error.code === "P2028";
}
