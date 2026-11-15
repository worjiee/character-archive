vi.mock("../../../lib/prisma", () => ({ prisma: { character: { findMany: vi.fn(async () => [{ id: "character-1" }]) } } }));
import { beforeEach, describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({
  getAuthenticatedUserApiSession: vi.fn(),
  requireUserApiSession: vi.fn(),
}));
const previewJobs = vi.hoisted(() => ({
  createImportPreviewJob: vi.fn(),
  saveImportPreviewJob: vi.fn(),
}));
const retrieval = vi.hoisted(() => ({
  defaultSourceOrchestrator: { retrieveSingleCharacter: vi.fn(), retrieveSingleCandidate: vi.fn(), supportState: vi.fn() },
}));
const janitor = vi.hoisted(() => ({ normalizeManualJanitorCharacter: vi.fn() }));

vi.mock("@/src/lib/auth", () => auth);
vi.mock("../../../src/lib/importers/preview-jobs", () => previewJobs);
vi.mock("../../../src/lib/importers/retrieval", () => retrieval);
vi.mock("../../../src/lib/importers/janitor", () => janitor);

import { POST as preview } from "./preview/route";
import { POST as save } from "./save/route";

describe("PUBLIC_ONLY import authorization", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    auth.requireUserApiSession.mockResolvedValue(null);
    auth.getAuthenticatedUserApiSession.mockResolvedValue({
      sessionId: "member-session",
      principal: { userId: "member-1", role: "MEMBER" },
    });
    retrieval.defaultSourceOrchestrator.supportState.mockReturnValue({ state: "AVAILABLE", detectedProvider: "JANITOR_AI", resolution: { success: true, target: {} } });
    retrieval.defaultSourceOrchestrator.retrieveSingleCandidate.mockResolvedValue({ name: "Preview" });
    janitor.normalizeManualJanitorCharacter.mockReturnValue({ name: "Manual preview" });
    previewJobs.createImportPreviewJob.mockResolvedValue({ previewJobId: PREVIEW_JOB_ID, preview: { name: "Preview" } });
    previewJobs.saveImportPreviewJob.mockResolvedValue({ characterId: "character-1" });
  });

  it("uses PUBLIC_ONLY for both MEMBER preview and job-based save", async () => {
    expect((await preview(request("preview", { method: "automatic-url", url: SOURCE_URL }))).status).toBe(200);
    expect(retrieval.defaultSourceOrchestrator.retrieveSingleCandidate).toHaveBeenCalledWith(SOURCE_URL, { mode: "PUBLIC_ONLY" });
    expect(previewJobs.createImportPreviewJob).toHaveBeenCalledWith("member-session", { name: "Preview" }, "automatic-url");

    expect((await save(request("save", { method: "automatic-url", previewJobId: PREVIEW_JOB_ID }))).status).toBe(200);
    expect(previewJobs.saveImportPreviewJob).toHaveBeenCalledWith(
      "member-session",
      { userId: "member-1", role: "MEMBER" },
      PREVIEW_JOB_ID,
      { targetCharacterId: undefined },
    );
    expect(retrieval.defaultSourceOrchestrator.retrieveSingleCandidate).toHaveBeenCalledTimes(1);
  });

  it("returns a structured Character Archive auth error before resolver work", async () => {
    auth.requireUserApiSession.mockResolvedValue(Response.json({ error: "Authentication required." }, { status: 401 }));
    const response = await preview(request("preview", { method: "automatic-url", url: SOURCE_URL }));
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({
      error: { code: "AUTHENTICATION_REQUIRED", message: "Your session has expired. Sign in again and retry." },
    });
    expect(retrieval.defaultSourceOrchestrator.supportState).not.toHaveBeenCalled();
  });

  it("preserves foreign-origin rejection as 403", async () => {
    auth.requireUserApiSession.mockResolvedValue(Response.json({ error: "Request origin is not allowed." }, { status: 403 }));
    const response = await preview(request("preview", { method: "automatic-url", url: SOURCE_URL }));
    expect(response.status).toBe(403);
    expect(retrieval.defaultSourceOrchestrator.supportState).not.toHaveBeenCalled();
  });

  it("uses the same immutable preview boundary for manual JSON", async () => {
    const body = { method: "manual-json", url: SOURCE_URL, sourceJson: "{}" };
    expect((await preview(request("preview", body))).status).toBe(200);
    expect(janitor.normalizeManualJanitorCharacter).toHaveBeenCalledWith(SOURCE_URL, "{}");
    expect(previewJobs.createImportPreviewJob).toHaveBeenCalledWith("member-session", { name: "Manual preview" }, "manual-json");
  });

  it.each(["automatic-url", "manual-json"])("redacts hidden duplicate and moderation evidence on %s previews", async (method) => {
    previewJobs.createImportPreviewJob.mockResolvedValue({ previewJobId: PREVIEW_JOB_ID, preview: {
      name: "Submitted content", duplicateAnalysis: { classification: "EXACT_SOURCE", exactCharacterId: "hidden-id",
        candidates: [{ characterId: "hidden-id", name: "SECRET", creatorName: "SECRET", avatarUrl: "SECRET" }] },
      moderation: { blocked: true, matches: [{ ruleId: "SECRET", value: "SECRET" }] },
    } });
    const response = await preview(request("preview", { method, url: SOURCE_URL, sourceJson: "{}" }));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    const body = await response.text();
    for (const secret of ["hidden-id", "SECRET", "EXACT_SOURCE"]) expect(body).not.toContain(secret);
    expect(JSON.parse(body).preview.duplicateAnalysis).toEqual({ classification: "NO_MATCH", candidates: [] });
  });

  it("redacts hidden save results and converts database races into safe conflicts", async () => {
    previewJobs.saveImportPreviewJob.mockResolvedValue({ characterId: "hidden-id", characterSourceId: "source-id", blockedReason: "SECRET" });
    const response = await save(request("save", { previewJobId: PREVIEW_JOB_ID }));
    expect(await response.json()).toEqual({ result: { characterId: null, blockedReason: null } });
    previewJobs.saveImportPreviewJob.mockRejectedValue({ code: "P2002", message: "SQL SECRET credential" });
    const failed = await save(request("save", { previewJobId: PREVIEW_JOB_ID }));
    expect(failed.status).toBe(409);
    expect(await failed.json()).toEqual({ error: { code: "IMPORT_CONFLICT", message: "This import cannot be saved. Ask an administrator to review it." } });
  });

  it("rejects MEMBER force-linking before preview consumption", async () => {
    const response = await save(request("save", {
      method: "automatic-url",
      previewJobId: PREVIEW_JOB_ID,
      linkMode: "ATTACH_TO_EXISTING",
      targetCharacterId: "character-existing",
    }));
    expect(response.status).toBe(403);
    expect(previewJobs.saveImportPreviewJob).not.toHaveBeenCalled();
  });

  it("uses PUBLIC_ONLY for ordinary ADMIN preview too", async () => {
    auth.getAuthenticatedUserApiSession.mockResolvedValue({
      sessionId: "admin-session",
      principal: { userId: "initial-admin", role: "ADMIN" },
    });
    expect((await preview(request("preview", { method: "automatic-url", url: SOURCE_URL }))).status).toBe(200);
    expect(retrieval.defaultSourceOrchestrator.retrieveSingleCandidate).toHaveBeenCalledWith(SOURCE_URL, { mode: "PUBLIC_ONLY" });
  });
});

const SOURCE_URL = "https://janitorai.com/characters/d7745ac8-8b75-48ec-aaf9-5699ad547cd7";
const PREVIEW_JOB_ID = "cm1234567890abcdef123456";

function request(action: "preview" | "save", body: unknown): Request {
  return new Request(`http://localhost:3000/api/import/${action}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}
