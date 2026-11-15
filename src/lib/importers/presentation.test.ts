import { describe, expect, it, vi } from "vitest";
import { TEST_ADMIN_PRINCIPAL, TEST_MEMBER_PRINCIPAL } from "../auth/test-principals";
import { presentImportResponse } from "./presentation";

const hidden = { characterId: "hidden-id", name: "Hidden name", creatorName: "Hidden creator", avatarUrl: "https://hidden.invalid/art.png", sources: [{ platform: "OTHER" }], confidence: "STRONG" };
const publicCandidate = { ...hidden, characterId: "visible-id", name: "Public name", creatorName: "Public creator", avatarUrl: null, confidence: "MEDIUM" };
const preview = { name: "Submitted name", duplicateAnalysis: { classification: "EXACT_SOURCE", exactCharacterId: "hidden-id", candidates: [hidden, publicCandidate] }, moderation: { blocked: true, matches: [{ ruleId: "secret-rule", value: "secret-value" }] } };
function database(ids: string[]) { return { character: { findMany: vi.fn(async () => ids.map((id) => ({ id }))) } }; }

describe("client-visible import representations", () => {
  it.each(["BLOCKED", "QUARANTINED", "DELETED", "unpublished"])("redacts %s evidence from nested retained bridge receipts and profiles", async () => {
    const db = database(["visible-id"]);
    const input = { job: { preview, savedCharacterId: "hidden-id", profile: { items: [{ duplicateClassification: "EXACT_SOURCE", savedCharacterId: "hidden-id" }] } } };
    const output = await presentImportResponse(input, TEST_MEMBER_PRINCIPAL, db as never);
    const json = JSON.stringify(output);
    for (const secret of ["hidden-id", "Hidden name", "Hidden creator", "hidden.invalid", "secret-rule", "secret-value", "EXACT_SOURCE"]) expect(json).not.toContain(secret);
    expect(output).toMatchObject({ job: { preview: { duplicateAnalysis: { classification: "POSSIBLE_DUPLICATE", candidates: [publicCandidate] }, moderation: { blocked: true, matches: [] } }, savedCharacterId: null } });
    expect(db.character.findMany).toHaveBeenCalledWith({ where: { AND: [{ id: { in: expect.any(Array) } }, { status: "ACTIVE", publishedAt: { not: null } }] }, select: { id: true } });
    expect(input.job.preview.duplicateAnalysis.candidates).toHaveLength(2);
  });

  it("re-evaluates visibility for each polling response", async () => {
    const db = database(["visible-id"]);
    const input = { result: { characterId: "visible-id", characterSourceId: "source-id", moderation: preview.moderation, blockedReason: "secret-value" } };
    expect(await presentImportResponse(input, TEST_MEMBER_PRINCIPAL, db as never)).toMatchObject({ result: { characterId: "visible-id", blockedReason: null } });
    db.character.findMany.mockResolvedValue([]);
    const output = await presentImportResponse(input, TEST_MEMBER_PRINCIPAL, db as never);
    expect(output).toMatchObject({ result: { characterId: null } });
    expect(JSON.stringify(output)).not.toContain("source-id");
  });

  it("reports no visible evidence rather than a hidden count or classification", async () => {
    expect(await presentImportResponse({ preview }, TEST_MEMBER_PRINCIPAL, database([]) as never)).toMatchObject({ preview: { duplicateAnalysis: { classification: "NO_MATCH", candidates: [] } } });
  });

  it("preserves ADMIN evidence and does not mutate stored analysis", async () => {
    const db = database([]);
    expect(await presentImportResponse(preview, TEST_ADMIN_PRINCIPAL, db as never)).toBe(preview);
    expect(db.character.findMany).not.toHaveBeenCalled();
  });

  it("fails closed when visibility cannot be checked", async () => {
    const db = database([]); db.character.findMany.mockRejectedValue(new Error("offline"));
    await expect(presentImportResponse(preview, TEST_MEMBER_PRINCIPAL, db as never)).rejects.toThrow("offline");
  });
});
