import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { safeMigrationAuditMetadata } from "./audit";
import { buildSignedRequestCanonicalValue, canonicalRequestTarget, sha256Hex, signMigrationRequest } from "./canonical";
import {
  authenticateMigrationRequest,
  MigrationAuthenticationError,
  type MigrationAuditWrite,
  type MigrationSecurityStore,
  type ReplayMarkerWrite,
} from "./security";
import type { MigrationCredentialRecord, MigrationScope, SignedMigrationRequest } from "./types";

const NOW = new Date("2026-11-20T12:00:00.000Z");

describe("migration request authentication", () => {
  it("accepts a valid Ed25519 signed request and records replay markers", async () => {
    const fixture = createFixture();
    const principal = await authenticateMigrationRequest(fixture.request(), fixture.store, { now: NOW });
    expect(principal.credential.id).toBe(fixture.credential.id);
    expect(principal.scope).toBe("BATCH_REGISTER");
    expect(fixture.store.audits.at(-1)).toMatchObject({ outcome: "ALLOWED", action: "BATCH_REGISTER" });
  });

  it("rejects an invalid signature", async () => {
    const fixture = createFixture();
    const request = fixture.request();
    request.signature = `${request.signature.startsWith("A") ? "B" : "A"}${request.signature.slice(1)}`;
    await expectCode(authenticateMigrationRequest(request, fixture.store, { now: NOW }), "MIGRATION_SIGNATURE_INVALID");
  });

  it.each([
    ["expired", { expiresAt: new Date(NOW.getTime() - 1) }, "MIGRATION_CREDENTIAL_EXPIRED"],
    ["revoked", { revokedAt: new Date(NOW.getTime() - 1) }, "MIGRATION_CREDENTIAL_REVOKED"],
  ])("rejects an %s credential", async (_label, replacement, code) => {
    const fixture = createFixture(replacement);
    await expectCode(authenticateMigrationRequest(fixture.request(), fixture.store, { now: NOW }), code);
  });

  it("rejects a valid signature for a scope the credential does not grant", async () => {
    const fixture = createFixture();
    await expectCode(authenticateMigrationRequest(fixture.request({ scope: "BATCH_SEAL" }), fixture.store, { now: NOW }), "MIGRATION_SCOPE_FORBIDDEN");
  });

  it("rejects timestamps outside the permitted clock window", async () => {
    const fixture = createFixture();
    const timestamp = String(Math.floor((NOW.getTime() - 301_000) / 1_000));
    await expectCode(authenticateMigrationRequest(fixture.request({ timestamp }), fixture.store, { now: NOW }), "MIGRATION_TIMESTAMP_INVALID");
  });

  it("rejects replayed nonces", async () => {
    const fixture = createFixture();
    await authenticateMigrationRequest(fixture.request(), fixture.store, { now: NOW });
    await expectCode(authenticateMigrationRequest(fixture.request({ requestId: "request-unique-0002" }), fixture.store, { now: NOW }), "MIGRATION_NONCE_REPLAYED");
  });

  it("rejects replayed request IDs", async () => {
    const fixture = createFixture();
    await authenticateMigrationRequest(fixture.request(), fixture.store, { now: NOW });
    await expectCode(authenticateMigrationRequest(fixture.request({ nonce: "nonce-unique-0002" }), fixture.store, { now: NOW }), "MIGRATION_REQUEST_ID_REPLAYED");
  });

  it("rejects requests before hashing beyond the global byte limit", async () => {
    const fixture = createFixture();
    const body = new Uint8Array(256 * 1024 + 1);
    await expectCode(authenticateMigrationRequest(fixture.request({ body }), fixture.store, { now: NOW }), "MIGRATION_REQUEST_TOO_LARGE");
  });
});

describe("migration canonical requests", () => {
  it("sorts query keys and values without locale-dependent ordering", () => {
    expect(canonicalRequestTarget("/migration/v1/sessions?id=z&id=a&b=2&a=1")).toBe("/migration/v1/sessions?a=1&b=2&id=a&id=z");
  });

  it("binds the method, target, scope, replay markers, and body digest", () => {
    expect(buildSignedRequestCanonicalValue({
      method: "post",
      target: "/migration/v1/sessions",
      credentialId: "credential-test-0001",
      scope: "SESSION_CREATE",
      timestamp: "1795176000",
      nonce: "nonce-unique-0001",
      requestId: "request-unique-0001",
      bodySha256: "a".repeat(64),
    })).toContain("POST\n/migration/v1/sessions\ncredential-test-0001\nSESSION_CREATE");
  });
});

describe("migration audit metadata", () => {
  it("retains identifiers and counters only", () => {
    expect(safeMigrationAuditMetadata({ protocolVersion: 1, sessionId: "session-00000001", recordCount: 12 })).toEqual({
      protocolVersion: 1,
      sessionId: "session-00000001",
      recordCount: 12,
    });
  });

  it("rejects secret or creative-content fields", () => {
    expect(() => safeMigrationAuditMetadata({ protocolVersion: 1, content: "restricted" } as never)).toThrow("MIGRATION_AUDIT_METADATA_FORBIDDEN");
    expect(() => safeMigrationAuditMetadata({ protocolVersion: 1, signature: "secret" } as never)).toThrow("MIGRATION_AUDIT_METADATA_FORBIDDEN");
  });
});

function createFixture(replacement: Partial<MigrationCredentialRecord> = {}) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const credential: MigrationCredentialRecord = {
    id: "credential-test-0001",
    publicKeySpki: publicKey.export({ format: "der", type: "spki" }),
    keyFingerprint: sha256Hex(publicKey.export({ format: "der", type: "spki" })),
    scopes: ["BATCH_REGISTER"],
    allowedPlatform: "JANITOR_AI",
    notBefore: new Date(NOW.getTime() - 60_000),
    expiresAt: new Date(NOW.getTime() + 60_000),
    revokedAt: null,
    maxSessionRecords: BigInt(2_500_000),
    maxSessionBytes: BigInt(750) * BigInt(1024) ** BigInt(3),
    maxBatchRecords: 2_000,
    maxBatchBytes: BigInt(1024) ** BigInt(3),
    maxRequestBytes: 256 * 1024,
    ...replacement,
  };
  const store = new MemorySecurityStore(credential);
  return {
    credential,
    store,
    request(overrides: Partial<SignedMigrationRequest> = {}): SignedMigrationRequest {
      const body = overrides.body ?? new TextEncoder().encode("{\"batch\":1}");
      const unsigned = {
        credentialId: credential.id,
        scope: (overrides.scope ?? "BATCH_REGISTER") as MigrationScope,
        timestamp: overrides.timestamp ?? String(Math.floor(NOW.getTime() / 1_000)),
        nonce: overrides.nonce ?? "nonce-unique-0001",
        requestId: overrides.requestId ?? "request-unique-0001",
        bodySha256: sha256Hex(body),
        method: overrides.method ?? "POST",
        target: overrides.target ?? "/migration/v1/sessions/session-00000001/batches?z=2&a=1",
        body,
      };
      return { ...unsigned, signature: signMigrationRequest(unsigned, privateKey), ...overrides, body };
    },
  };
}
class MemorySecurityStore implements MigrationSecurityStore {
  readonly audits: MigrationAuditWrite[] = [];
  private readonly nonces = new Set<string>();
  private readonly requestIds = new Set<string>();

  constructor(private readonly credential: MigrationCredentialRecord) {}

  async findCredential(id: string) {
    return id === this.credential.id ? this.credential : null;
  }

  async consumeReplayMarkersAndAudit(marker: ReplayMarkerWrite, audit: MigrationAuditWrite) {
    if (this.nonces.has(marker.nonceHash)) return "NONCE_REPLAY" as const;
    if (this.requestIds.has(marker.requestIdHash)) return "REQUEST_REPLAY" as const;
    this.nonces.add(marker.nonceHash);
    this.requestIds.add(marker.requestIdHash);
    this.audits.push(audit);
    return "CONSUMED" as const;
  }

  async writeAudit(event: MigrationAuditWrite) {
    this.audits.push(event);
  }
}
async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  await expect(promise).rejects.toMatchObject({ code } satisfies Partial<MigrationAuthenticationError>);
}
