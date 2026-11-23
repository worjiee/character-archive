import { createHmac, timingSafeEqual } from "node:crypto";
import { canonicalJson } from "../migration-protocol/canonical";

const ID = /^[A-Za-z0-9_-]{8,128}$/;
const SHA = /^[0-9a-f]{64}$/;

export interface UploadTokenClaims {
  version: 1;
  uploadId: string;
  sessionId: string;
  batchId: string;
  stagingKey: string;
  sha256: string;
  byteLength: number;
  expiresAt: number;
}

export function issueUploadToken(claims: UploadTokenClaims, secret: Uint8Array): string {
  validate(claims);
  requireSecret(secret);
  const payload = Buffer.from(canonicalJson(claims)).toString("base64url");
  const signature = createHmac("sha256", secret).update(payload).digest("base64url");
  return `${payload}.${signature}`;
}

export function verifyUploadToken(token: string, secret: Uint8Array, now = Date.now()): UploadTokenClaims {
  requireSecret(secret);
  const parts = token.split(".");
  if (parts.length !== 2) throw new Error("MIGRATION_UPLOAD_TOKEN_INVALID");
  const expected = createHmac("sha256", secret).update(parts[0]).digest();
  const actual = Buffer.from(parts[1], "base64url");
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw new Error("MIGRATION_UPLOAD_TOKEN_INVALID");
  let claims: UploadTokenClaims;
  try { claims = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")) as UploadTokenClaims; }
  catch { throw new Error("MIGRATION_UPLOAD_TOKEN_INVALID"); }
  validate(claims);
  if (claims.expiresAt <= now) throw new Error("MIGRATION_UPLOAD_TOKEN_EXPIRED");
  return claims;
}

function validate(value: UploadTokenClaims): void {
  if (value.version !== 1 || !ID.test(value.uploadId) || !ID.test(value.sessionId) || !ID.test(value.batchId)
    || !/^migration-staging\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\.bundle$/u.test(value.stagingKey)
    || !SHA.test(value.sha256) || !Number.isSafeInteger(value.byteLength) || value.byteLength < 1
    || !Number.isSafeInteger(value.expiresAt)) throw new Error("MIGRATION_UPLOAD_TOKEN_INVALID");
}

function requireSecret(secret: Uint8Array): void {
  if (secret.byteLength < 32) throw new Error("MIGRATION_UPLOAD_TOKEN_SECRET_INVALID");
}
