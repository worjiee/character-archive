import { beforeEach, describe, expect, it, vi } from "vitest";
const dependencies = vi.hoisted(() => ({ visible: vi.fn(), session: vi.fn(), receipt: vi.fn() }));
vi.mock("../../../../../lib/prisma", () => ({ prisma: { character: { findMany: dependencies.visible } } }));
vi.mock("@/src/lib/auth", () => ({ requireUserApiSession: vi.fn(async () => null), getAuthenticatedUserApiSession: dependencies.session }));
vi.mock("@/src/lib/bridge", () => ({ getBridgeJob: dependencies.receipt, cancelBridgeJob: vi.fn(), bridgeErrorResponse: () => Response.json({ error: "Unavailable" }, { status: 500 }) }));
import { GET } from "./route";

describe("retained bridge receipt responses", () => {
  beforeEach(() => {
    dependencies.visible.mockResolvedValue([{ id: "public" }]);
    dependencies.session.mockResolvedValue({ sessionId: "session", principal: { userId: "member", role: "MEMBER" } });
    dependencies.receipt.mockResolvedValue({ preview: { duplicateAnalysis: {
      classification: "EXACT_SOURCE", exactCharacterId: "public", candidates: [{ characterId: "public", name: "Previously public" }],
    }, moderation: { blocked: true, matches: [{ ruleId: "admin-only", value: "admin-only" }] } },
      profile: { items: [{ savedCharacterId: "public", duplicateClassification: "EXACT_SOURCE" }] } });
  });
  it("sanitizes old stored evidence using current visibility on every poll", async () => {
    const request = new Request("https://archive.invalid/api/bridge/jobs/job");
    const context = { params: Promise.resolve({ id: "job" }) };
    const first = await GET(request, context);
    expect(await first.text()).toContain("Previously public");
    dependencies.visible.mockResolvedValue([]);
    const second = await GET(request, context);
    expect(second.status).toBe(200);
    expect(second.headers.get("cache-control")).toBe("private, no-store");
    const body = await second.text();
    for (const value of ["Previously public", "admin-only", "EXACT_SOURCE", '"public"']) expect(body).not.toContain(value);
    expect(JSON.parse(body).job.preview.duplicateAnalysis).toEqual({ classification: "NO_MATCH", candidates: [] });
  });
  it("fails closed if the current visibility query fails", async () => {
    dependencies.visible.mockRejectedValue(new Error("SQL internal secret"));
    const response = await GET(new Request("https://archive.invalid/api/bridge/jobs/job"), { params: Promise.resolve({ id: "job" }) });
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("secret");
  });
});
