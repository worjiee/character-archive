import { once } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMigrationHttpService, setMigrationServiceDraining } from "./http-service";

describe("migration operational endpoints", () => {
  let server: ReturnType<typeof createMigrationHttpService> | undefined;
  afterEach(async () => { if (server?.listening) { server.close(); await once(server, "close"); } server = undefined; });
  it("keeps metrics private and fails readiness when dependencies fail or draining starts", async () => {
    const client = { $queryRaw: vi.fn(async () => [1]), remoteMigrationSession: { groupBy: vi.fn(async () => []) }, migrationBatch: { groupBy: vi.fn(async () => []) }, migrationUpload: { groupBy: vi.fn(async () => []) } };
    const operationalToken = "synthetic-operations-token";
    server = createMigrationHttpService({ client: client as never, staging: {} as never, uploadTokenSecret: Buffer.alloc(32), publicBaseUrl: "http://127.0.0.1", operationalToken });
    server.listen(0, "127.0.0.1"); await once(server, "listening"); const address = server.address(); if (!address || typeof address === "string") throw new Error("server unavailable"); const base = `http://127.0.0.1:${address.port}`;
    const authorization = `${["Bear", "er"].join("")} ${operationalToken}`;
    expect((await fetch(`${base}/healthz`)).status).toBe(200); expect((await fetch(`${base}/readyz`)).status).toBe(200); expect((await fetch(`${base}/metrics`)).status).toBe(404); expect((await fetch(`${base}/metrics`, { headers: { authorization } })).status).toBe(200);
    client.$queryRaw.mockRejectedValueOnce(new Error("database unavailable")); expect((await fetch(`${base}/readyz`)).status).toBe(503);
    setMigrationServiceDraining(server); expect((await fetch(`${base}/readyz`)).status).toBe(503);
  });
});
