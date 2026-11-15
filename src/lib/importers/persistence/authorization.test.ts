import { describe, expect, it, vi } from "vitest";
import { TEST_MEMBER_PRINCIPAL } from "../../auth/test-principals";
import { authorizeMemberLorebooks, importPrincipal } from "./authorization";
import type { NormalizedCharacter, NormalizedLorebook } from "../types";

const book: NormalizedLorebook = { platform: "JANITOR_AI", externalId: "book", title: "World", description: null, sourceUrl: "https://janitorai.com/lorebooks/book", rawData: {}, entries: [{ externalEntryId: "entry", content: "Original", keys: ["world"], category: null, enabled: true, constant: false, insertionOrder: 0, comment: null, caseSensitive: null, activationMode: null, activationScript: null, groupWeight: null, rawData: {} }] };
const character = { platform: "JANITOR_AI", lorebookReferences: [{ externalId: "book", title: "Submitted title" }], embeddedLorebooks: [book] } as NormalizedCharacter;
const stored = () => ({ ...structuredClone(book), characters: [{ characterId: "eligible" }] });
function database(value: unknown) { return { lorebook: { findUnique: vi.fn(async () => value) } }; }

describe("shared lorebook authorization", () => {
  it("allows new books and identical eligible books without granting write permission", async () => {
    expect(await authorizeMemberLorebooks(database(null) as never, character, TEST_MEMBER_PRINCIPAL)).toEqual(new Set());
    expect(await authorizeMemberLorebooks(database(stored()) as never, character, TEST_MEMBER_PRINCIPAL)).toEqual(new Set(["JANITOR_AI:book"]));
  });
  it.each(["title", "description", "sourceUrl", "rawData", "entries"])("rejects changed embedded %s", async (field) => {
    const changed = { ...stored(), [field]: field === "entries" ? [] : "changed" };
    await expect(authorizeMemberLorebooks(database(changed) as never, character, TEST_MEMBER_PRINCIPAL)).rejects.toMatchObject({ code: "IMPORT_CONFLICT", status: 409 });
  });
  it("allows eligible references without trusting their proposed metadata", async () => {
    expect(await authorizeMemberLorebooks(database(stored()) as never, { ...character, embeddedLorebooks: [] }, TEST_MEMBER_PRINCIPAL)).toEqual(new Set(["JANITOR_AI:book"]));
  });
  it("rejects hidden shared books even when embedded content is identical", async () => {
    const db = database({ ...stored(), characters: [] });
    await expect(authorizeMemberLorebooks(db as never, character, TEST_MEMBER_PRINCIPAL)).rejects.toMatchObject({ code: "IMPORT_CONFLICT" });
    expect(db.lorebook.findUnique).toHaveBeenCalledWith(expect.objectContaining({ include: expect.objectContaining({ characters: { where: { character: { status: "ACTIVE", publishedAt: { not: null } } }, take: 1, select: { characterId: true } } }) }));
  });
  it("rejects revoked or missing database users", async () => {
    for (const user of [null, { accessStatus: "REVOKED" }]) {
      await expect(importPrincipal({ user: { findUnique: vi.fn(async () => user) } } as never, "user")).rejects.toMatchObject({ code: "IMPORT_CONFLICT" });
    }
  });
});
