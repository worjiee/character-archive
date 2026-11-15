import type { PrismaClient } from "../../../generated/prisma/client";
import { visibleCharacterWhere, type AuthenticatedPrincipal } from "../auth";

type RecordValue = Record<string, unknown>;
const record = (value: unknown): value is RecordValue => !!value && typeof value === "object" && !Array.isArray(value);

/** HTTP-only representation. Internal duplicate evidence and stored receipts remain intact.
 * Re-evaluate visibility on every response, including retained bridge receipts.
 */
export async function presentImportResponse(value: unknown, principal: AuthenticatedPrincipal, client?: PrismaClient): Promise<unknown> {
  if (principal.role === "ADMIN") return value;
  const ids = new Set<string>();
  function collect(node: unknown): void {
    if (Array.isArray(node)) { node.forEach(collect); return; }
    if (!record(node)) return;
    for (const [key, child] of Object.entries(node)) {
      if (["characterId", "exactCharacterId", "savedCharacterId"].includes(key) && typeof child === "string") ids.add(child);
      collect(child);
    }
  }
  collect(value);
  const visible = new Set<string>();
  if (ids.size) {
    const database = client ?? (await import("../../../lib/prisma")).prisma;
    const rows = await database.character.findMany({
      where: { AND: [{ id: { in: [...ids] } }, visibleCharacterWhere(principal)] }, select: { id: true },
    });
    rows.forEach(({ id }) => visible.add(id));
  }
  function redact(node: unknown): unknown {
    if (node instanceof Date) return node.toISOString();
    if (Array.isArray(node)) return node.map(redact);
    if (!record(node)) return node;
    const result: RecordValue = {};
    for (const [key, child] of Object.entries(node)) {
      if (key === "duplicateAnalysis") {
        const analysis = record(child) ? child : {};
        const candidates = Array.isArray(analysis.candidates)
          ? analysis.candidates.filter((c) => record(c) && typeof c.characterId === "string" && visible.has(c.characterId)) : [];
        const exact = typeof analysis.exactCharacterId === "string" && visible.has(analysis.exactCharacterId) ? analysis.exactCharacterId : undefined;
        result[key] = {
          classification: exact ? "EXACT_SOURCE" : candidates.some((c) => record(c) && c.confidence === "STRONG")
            ? "STRONG_CROSS_SOURCE_CANDIDATE" : candidates.length ? "POSSIBLE_DUPLICATE" : "NO_MATCH",
          ...(exact ? { exactCharacterId: exact } : {}), candidates,
        };
      } else if (key === "moderation") {
        result[key] = { blocked: record(child) && child.blocked === true, matches: [] };
      } else if (key === "blockedReason" || key === "duplicateClassification") {
        result[key] = null;
      } else if (key === "characterSourceId") {
        // Source database IDs are not part of the member import contract.
        continue;
      } else if (["characterId", "savedCharacterId"].includes(key)) {
        result[key] = typeof child === "string" && visible.has(child) ? child : null;
      } else {
        result[key] = redact(child);
      }
    }
    return result;
  }
  return redact(value);
}

export async function importJson(value: unknown, principal: AuthenticatedPrincipal, init?: ResponseInit): Promise<Response> {
  const headers = new Headers(init?.headers);
  headers.set("Cache-Control", "private, no-store");
  return Response.json(await presentImportResponse(value, principal), { ...init, headers });
}
