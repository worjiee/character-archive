import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign,
  verify,
  type KeyObject,
} from "node:crypto";
import type { MigrationScope, SignedMigrationRequest } from "./types";

const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

export function sha256Hex(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}
export function canonicalJson(value: unknown): string {
  return serialize(value);
}
export function canonicalRequestTarget(target: string): string {
  if (target.includes("#")) throw new Error("MIGRATION_TARGET_FRAGMENT_NOT_ALLOWED");
  const parsed = new URL(target, "https://migration.invalid");
  if (parsed.origin !== "https://migration.invalid" && !/^https:\/\//.test(target)) {
    throw new Error("MIGRATION_TARGET_INVALID");
  }
  if (!parsed.pathname.startsWith("/migration/v1/")) throw new Error("MIGRATION_TARGET_INVALID");
  const query = [...parsed.searchParams.entries()]
    .sort(([leftKey, leftValue], [rightKey, rightValue]) => compareCodeUnits(leftKey, rightKey) || compareCodeUnits(leftValue, rightValue))
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .join("&");
  return query ? `${parsed.pathname}?${query}` : parsed.pathname;
}
function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
export function buildSignedRequestCanonicalValue(input: {
  method: string;
  target: string;
  credentialId: string;
  scope: MigrationScope;
  timestamp: string;
  nonce: string;
  requestId: string;
  bodySha256: string;
}): string {
  const method = input.method.toUpperCase();
  if (!/^[A-Z]+$/.test(method)) throw new Error("MIGRATION_METHOD_INVALID");
  if (!SHA256_PATTERN.test(input.bodySha256)) throw new Error("MIGRATION_BODY_DIGEST_INVALID");
  for (const value of [input.credentialId, input.timestamp, input.nonce, input.requestId, input.scope]) {
    if (!value || value.includes("\n") || value.includes("\r")) throw new Error("MIGRATION_CANONICAL_FIELD_INVALID");
  }
  return [
    "CHARACTER-ARCHIVE-MIGRATION-V1",
    method,
    canonicalRequestTarget(input.target),
    input.credentialId,
    input.scope,
    input.timestamp,
    input.nonce,
    input.requestId,
    input.bodySha256,
  ].join("\n");
}
export function signMigrationRequest(
  input: Omit<SignedMigrationRequest, "signature">,
  privateKey: KeyObject | string | Uint8Array,
): string {
  const key = privateKey instanceof Uint8Array
    ? createPrivateKey({ key: Buffer.from(privateKey), format: "der", type: "pkcs8" })
    : typeof privateKey === "string" ? createPrivateKey(privateKey) : privateKey;
  return sign(null, Buffer.from(buildSignedRequestCanonicalValue(input), "utf8"), key).toString("base64url");
}
export function verifyMigrationRequestSignature(
  input: Omit<SignedMigrationRequest, "body">,
  publicKeySpki: Uint8Array,
): boolean {
  if (!BASE64URL_PATTERN.test(input.signature)) return false;
  let signature: Buffer;
  try {
    signature = Buffer.from(input.signature, "base64url");
  } catch {
    return false;
  }
  if (signature.byteLength !== 64 || signature.toString("base64url") !== input.signature) return false;
  try {
    const publicKey = createPublicKey({ key: Buffer.from(publicKeySpki), format: "der", type: "spki" });
    if (publicKey.asymmetricKeyType !== "ed25519") return false;
    return verify(null, Buffer.from(buildSignedRequestCanonicalValue(input), "utf8"), publicKey, signature);
  } catch {
    return false;
  }
}
function serialize(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("MIGRATION_CANONICAL_JSON_INVALID");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(serialize).join(",")}]`;
  if (typeof value === "object") {
    const object = value as Record<string, unknown>;
    const entries = Object.keys(object).sort().map((key) => {
      const item = object[key];
      if (item === undefined) throw new Error("MIGRATION_CANONICAL_JSON_INVALID");
      return `${JSON.stringify(key)}:${serialize(item)}`;
    });
    return `{${entries.join(",")}}`;
  }
  throw new Error("MIGRATION_CANONICAL_JSON_INVALID");
}
