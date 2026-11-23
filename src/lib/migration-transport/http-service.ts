import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { PrismaClient } from "../../../generated/prisma/client";
import { PrismaMigrationSecurityStore } from "../migration-protocol/prisma-store";
import { authenticateMigrationRequest, MigrationAuthenticationError } from "../migration-protocol/security";
import { createRemoteMigrationSession, registerMigrationBatch, MigrationServiceError } from "../migration-protocol/service";
import { isMigrationScope, MIGRATION_LIMITS, type MigrationScope, type SignedMigrationRequest } from "../migration-protocol/types";
import type { MigrationStagingStorage } from "./staging";
import { MigrationTransportService } from "./service";
import { TRANSPORT_LIMITS } from "./types";
import { verifyUploadToken } from "./upload-token";

export interface MigrationHttpServiceOptions {
  client: PrismaClient;
  staging: MigrationStagingStorage;
  uploadTokenSecret: Uint8Array;
  publicBaseUrl: string;
  operationalToken?: string;
}

const serviceState = new WeakMap<Server, { draining: boolean }>();

export function setMigrationServiceDraining(server: Server): void {
  const state = serviceState.get(server);
  if (state) state.draining = true;
}

export function createMigrationHttpService(options: MigrationHttpServiceOptions): Server {
  const security = new PrismaMigrationSecurityStore(options.client);
  const transport = new MigrationTransportService(options.client, options.staging, options.uploadTokenSecret, options.publicBaseUrl.replace(/\/$/u, ""));
  const state = { draining: false };
  const server = createServer(async (request, response) => {
    response.setHeader("Content-Type", "application/json; charset=utf-8");
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    try {
      const url = new URL(request.url ?? "/", "http://migration.local");
      if (url.pathname === "/healthz") return send(response, 200, { status: "ok" });
      if (url.pathname === "/readyz") return await readiness(response, options.client, state.draining);
      if (url.pathname === "/metrics") return await metrics(request, response, options.client, options.operationalToken);
      if (state.draining) return send(response, 503, { error: "MIGRATION_SERVICE_DRAINING" });
      if (url.pathname.startsWith("/migration/v1/uploads/")) return await uploadRoute(request, response, url, options.client, options.staging, transport, options.uploadTokenSecret);
      const match = matchControl(request.method ?? "", url.pathname);
      if (!match) return send(response, 404, { error: "MIGRATION_ROUTE_NOT_FOUND" });
      const body = await readBody(request, MIGRATION_LIMITS.requestBytes);
      const signed = signedRequest(request, url, body, match.scope);
      const principal = await authenticateMigrationRequest(signed, security, { sessionId: match.sessionId, batchId: match.batchId });
      await transport.consumeRateLimit(principal, body.length);
      const json = body.length ? parseJson(body) : {};

      if (match.action === "CREATE_SESSION") {
        const value = json as Record<string, unknown>;
        const result = await createRemoteMigrationSession(options.client, principal, {
          clientSessionId: String(value.clientSessionId ?? ""), sourceFingerprint: String(value.sourceFingerprint ?? ""),
          sourceContract: String(value.sourceContract ?? "") as "JANITOR_AI_SQLITE_CONTRACT", sourceContractVersion: Number(value.sourceContractVersion) as 1,
          recordQuota: parseBigInt(value.recordQuota), byteQuota: parseBigInt(value.byteQuota), expiresAt: new Date(String(value.expiresAt ?? "")),
          batchQuota: value.batchQuota === undefined ? undefined : Number(value.batchQuota),
        });
        return send(response, result.duplicate ? 200 : 201, result);
      }
      if (match.action === "SESSION_STATUS") return send(response, 200, await sessionStatus(options.client, principal.credential.id, match.sessionId!));
      if (match.action === "REGISTER_BATCH") return send(response, 201, await registerMigrationBatch(options.client, principal, match.sessionId!, json));
      if (match.action === "AUTHORIZE_UPLOAD") return send(response, 201, await transport.authorizeUpload(principal, match.sessionId!, match.batchId!, json));
      if (match.action === "SEAL_BATCH") return send(response, 200, await transport.sealAndVerify(principal, match.sessionId!, match.batchId!));
      if (match.action === "BATCH_STATUS") return send(response, 200, await batchStatus(options.client, principal.credential.id, match.sessionId!, match.batchId!));
      if (match.action === "RECONCILIATION") return send(response, 200, await reconciliation(options.client, principal.credential.id, match.sessionId!));
      if (match.action === "FINALIZE") return send(response, 200, await transport.finalizeSession(principal, match.sessionId!));
      if (match.action === "CANCEL") { await transport.cancelSession(principal, match.sessionId!); return send(response, 200, { status: "CANCELLED" }); }
      return send(response, 404, { error: "MIGRATION_ROUTE_NOT_FOUND" });
    } catch (error) { return handleError(response, error); }
  });
  serviceState.set(server, state);
  return server;
}

async function readiness(response: ServerResponse, client: PrismaClient, draining: boolean): Promise<void> {
  if (draining) return send(response, 503, { status: "draining" });
  try {
    await client.$queryRaw`SELECT 1`;
    return send(response, 200, { status: "ready" });
  } catch {
    return send(response, 503, { status: "unavailable" });
  }
}

async function metrics(request: IncomingMessage, response: ServerResponse, client: PrismaClient, token?: string): Promise<void> {
  if (!token || request.headers.authorization !== `Bearer ${token}`) return send(response, 404, { error: "MIGRATION_ROUTE_NOT_FOUND" });
  const [sessions, batches, uploads] = await Promise.all([
    client.remoteMigrationSession.groupBy({ by: ["status"], _count: { _all: true } }),
    client.migrationBatch.groupBy({ by: ["state"], _count: { _all: true } }),
    client.migrationUpload.groupBy({ by: ["state"], _count: { _all: true } }),
  ]);
  return send(response, 200, {
    sessions: Object.fromEntries(sessions.map((item) => [item.status, item._count._all])),
    batches: Object.fromEntries(batches.map((item) => [item.state, item._count._all])),
    uploads: Object.fromEntries(uploads.map((item) => [item.state, item._count._all])),
  });
}

async function uploadRoute(request: IncomingMessage, response: ServerResponse, url: URL, client: PrismaClient, storage: MigrationStagingStorage, transport: MigrationTransportService, secret: Uint8Array): Promise<void> {
  const segments = url.pathname.split("/").filter(Boolean);
  const completing = segments.at(-1) === "complete";
  const uploadId = completing ? segments.at(-2) ?? "" : segments.at(-1) ?? "";
  if ((!completing && !['HEAD', 'PATCH'].includes(request.method ?? '')) || (completing && request.method !== "POST")) return send(response, 405, { error: "MIGRATION_METHOD_NOT_ALLOWED" });
  const authorization = request.headers.authorization;
  if (!authorization?.startsWith("MigrationUpload ")) throw new Error("MIGRATION_UPLOAD_TOKEN_INVALID");
  const claims = verifyUploadToken(authorization.slice(16), secret);
  if (claims.uploadId !== uploadId) throw new Error("MIGRATION_UPLOAD_TOKEN_INVALID");
  const active = await transport.assertActiveUpload(uploadId, claims.sessionId, claims.batchId);
  if (active.stagingKey !== claims.stagingKey || active.declaredByteLength !== claims.byteLength || active.declaredSha256 !== claims.sha256) throw new Error("MIGRATION_UPLOAD_TOKEN_INVALID");
  if (completing) {
    if (storage.kind !== "s3" || active.uploadMode !== "DIRECT_MULTIPART" || !active.providerUploadId || !storage.completeMultipart) throw new Error("MIGRATION_UPLOAD_MODE_INVALID");
    const input = parseMultipartCompletion(await readBody(request, 128 * 1024));
    const result = await storage.completeMultipart({ key: claims.stagingKey, providerUploadId: active.providerUploadId, parts: input.parts, byteLength: claims.byteLength, sha256: claims.sha256 });
    await transport.recordUploadProgress(uploadId, result.byteLength, true);
    return send(response, 200, { byteLength: result.byteLength, sha256: result.sha256 });
  }
  if (request.method === "HEAD") {
    const status = await storage.status(claims.stagingKey, active.providerUploadId);
    response.setHeader("Upload-Offset", String(status.byteLength));
    response.setHeader("Upload-Length", String(claims.byteLength));
    response.statusCode = 204; response.end(); return;
  }
  const rawOffset = request.headers["upload-offset"];
  if (storage.kind !== "local" || !storage.append || !storage.finalizeProxy) throw new Error("MIGRATION_DIRECT_UPLOAD_REQUIRED");
  if (typeof rawOffset !== "string" || !/^\d+$/u.test(rawOffset)) throw new Error("MIGRATION_UPLOAD_OFFSET_INVALID");
  const chunk = await readBody(request, TRANSPORT_LIMITS.uploadChunkBytes);
  const result = await storage.append(claims.stagingKey, Number(rawOffset), chunk, claims.byteLength);
  if (result.complete) await storage.finalizeProxy(claims.stagingKey, claims.byteLength, claims.sha256);
  await transport.recordUploadProgress(uploadId, result.offset, result.complete);
  response.setHeader("Upload-Offset", String(result.offset)); response.statusCode = 204; response.end();
}

function parseMultipartCompletion(body: Buffer): { parts: Array<{ partNumber: number; etag: string }> } {
  const value = parseJson(body) as { parts?: unknown };
  if (!Array.isArray(value.parts) || value.parts.length < 1 || value.parts.length > 100) throw new Error("MIGRATION_MULTIPART_COMPLETION_INVALID");
  const parts = value.parts.map((item) => {
    const part = item as { partNumber?: unknown; etag?: unknown };
    if (!Number.isSafeInteger(part.partNumber) || Number(part.partNumber) < 1 || Number(part.partNumber) > 10_000 || typeof part.etag !== "string" || part.etag.length < 1 || part.etag.length > 256) throw new Error("MIGRATION_MULTIPART_COMPLETION_INVALID");
    return { partNumber: Number(part.partNumber), etag: part.etag };
  });
  if (parts.some((part, index) => part.partNumber !== index + 1)) throw new Error("MIGRATION_MULTIPART_COMPLETION_INVALID");
  return { parts };
}

type Action = "CREATE_SESSION" | "SESSION_STATUS" | "REGISTER_BATCH" | "AUTHORIZE_UPLOAD" | "SEAL_BATCH" | "BATCH_STATUS" | "RECONCILIATION" | "FINALIZE" | "CANCEL";
function matchControl(method: string, path: string): { action: Action; scope: MigrationScope; sessionId?: string; batchId?: string } | null {
  if (method === "POST" && path === "/migration/v1/sessions") return { action: "CREATE_SESSION", scope: "SESSION_CREATE" };
  const parts = path.split("/").filter(Boolean);
  if (parts[0] !== "migration" || parts[1] !== "v1" || parts[2] !== "sessions" || !parts[3]) return null;
  const sessionId = parts[3];
  if (method === "GET" && parts.length === 4) return { action: "SESSION_STATUS", scope: "STATUS_READ", sessionId };
  if (method === "POST" && parts[4] === "batches" && parts.length === 5) return { action: "REGISTER_BATCH", scope: "BATCH_REGISTER", sessionId };
  if (method === "GET" && parts[4] === "reconciliation") return { action: "RECONCILIATION", scope: "RECONCILIATION_READ", sessionId };
  if (method === "POST" && parts[4] === "finalize") return { action: "FINALIZE", scope: "SESSION_FINALIZE", sessionId };
  if (method === "POST" && parts[4] === "cancel") return { action: "CANCEL", scope: "SESSION_CANCEL", sessionId };
  const batchId = parts[5];
  if (!batchId || parts[4] !== "batches") return null;
  if (method === "GET" && parts.length === 6) return { action: "BATCH_STATUS", scope: "STATUS_READ", sessionId, batchId };
  if (method === "POST" && parts[6] === "uploads" && parts[7] === "authorize") return { action: "AUTHORIZE_UPLOAD", scope: "UPLOAD_AUTHORIZE", sessionId, batchId };
  if (method === "POST" && parts[6] === "seal") return { action: "SEAL_BATCH", scope: "BATCH_SEAL", sessionId, batchId };
  return null;
}

function signedRequest(request: IncomingMessage, url: URL, body: Buffer, expectedScope: MigrationScope): SignedMigrationRequest {
  const scope = header(request, "x-migration-scope");
  if (!isMigrationScope(scope) || scope !== expectedScope) throw new MigrationAuthenticationError("MIGRATION_SCOPE_INVALID");
  return { credentialId: header(request, "x-migration-credential"), scope, timestamp: header(request, "x-migration-timestamp"), nonce: header(request, "x-migration-nonce"), requestId: header(request, "x-migration-request-id"), bodySha256: header(request, "x-migration-body-sha256"), signature: header(request, "x-migration-signature"), method: request.method ?? "", target: `${url.pathname}${url.search}`, body };
}
function header(request: IncomingMessage, name: string): string { const value = request.headers[name]; if (typeof value !== "string") throw new MigrationAuthenticationError("MIGRATION_AUTH_HEADER_MISSING"); return value; }
async function readBody(request: IncomingMessage, max: number): Promise<Buffer> { const chunks: Buffer[] = []; let size = 0; for await (const chunk of request) { const value = Buffer.from(chunk); size += value.length; if (size > max) { request.destroy(); throw new Error("MIGRATION_REQUEST_TOO_LARGE"); } chunks.push(value); } return Buffer.concat(chunks); }
function parseJson(body: Buffer): unknown { try { return JSON.parse(body.toString("utf8")); } catch { throw new MigrationServiceError("MIGRATION_JSON_INVALID"); } }
function parseBigInt(value: unknown): bigint { if (typeof value !== "string" || !/^\d+$/u.test(value)) throw new MigrationServiceError("MIGRATION_INTEGER_INVALID"); return BigInt(value); }
function send(response: ServerResponse, status: number, value: unknown): void { response.statusCode = status; response.end(JSON.stringify(value, (_, item) => typeof item === "bigint" ? item.toString() : item)); }
function handleError(response: ServerResponse, error: unknown): void { const code = error instanceof MigrationAuthenticationError || error instanceof MigrationServiceError ? error.code : error instanceof Error && /^MIGRATION_[A-Z_]+$/u.test(error.message) ? error.message : "MIGRATION_INTERNAL_ERROR"; const status = code.includes("NOT_FOUND") ? 404 : code.includes("CONFLICT") || code.includes("REPLAY") ? 409 : code.includes("RATE_LIMIT") || code.includes("BACKPRESSURE") ? 429 : code.includes("SCOPE") || code.includes("CROSS_SESSION") ? 403 : code.includes("AUTH") || code.includes("CREDENTIAL") || code.includes("SIGNATURE") || code.includes("TOKEN") ? 401 : 400; if (status === 429) response.setHeader("Retry-After", "5"); send(response, status, { error: code }); }

async function sessionStatus(client: PrismaClient, credentialId: string, sessionId: string) { const value = await client.remoteMigrationSession.findFirst({ where: { id: sessionId, credentialId }, select: { id: true, status: true, recordsReserved: true, bytesReserved: true, recordQuota: true, byteQuota: true, expiresAt: true, updatedAt: true } }); if (!value) throw new MigrationServiceError("MIGRATION_CROSS_SESSION_ACCESS"); return value; }
async function batchStatus(client: PrismaClient, credentialId: string, sessionId: string, batchId: string) { const value = await client.migrationBatch.findFirst({ where: { id: batchId, sessionId, session: { credentialId } }, select: { id: true, clientBatchId: true, sequence: true, state: true, failureCode: true, verifiedAt: true, updatedAt: true, uploads: { select: { id: true, state: true, receivedBytes: true, declaredByteLength: true } } } }); if (!value) throw new MigrationServiceError("MIGRATION_CROSS_SESSION_ACCESS"); return value; }
async function reconciliation(client: PrismaClient, credentialId: string, sessionId: string) { const session = await client.remoteMigrationSession.findFirst({ where: { id: sessionId, credentialId }, select: { status: true, _count: { select: { batches: true } } } }); if (!session) throw new MigrationServiceError("MIGRATION_CROSS_SESSION_ACCESS"); const grouped = await client.migrationBatch.groupBy({ by: ["state"], where: { sessionId }, _count: { _all: true } }); return { sessionStatus: session.status, batchCount: session._count.batches, states: Object.fromEntries(grouped.map((item) => [item.state, item._count._all])) }; }
