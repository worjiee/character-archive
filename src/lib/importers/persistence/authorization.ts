import { isDeepStrictEqual } from "node:util";
import type { Prisma } from "../../../../generated/prisma/client";
import { visibleCharacterWhere, type AuthenticatedPrincipal } from "../../auth";
import type { NormalizedCharacter } from "../types";

export class ImportAuthorizationError extends Error {
  readonly code = "IMPORT_CONFLICT";
  readonly status = 409;
  constructor() { super("This import cannot be saved. Ask an administrator to review it."); }
}

/** Re-read authority inside the write transaction; caller-supplied role is never authority. */
export async function importPrincipal(tx: Prisma.TransactionClient, userId: string): Promise<AuthenticatedPrincipal> {
  const user = await tx.user.findUnique({
    where: { id: userId },
    select: { id: true, username: true, displayName: true, role: true, accessStatus: true },
  });
  if (!user || user.accessStatus !== "ACTIVE") throw new ImportAuthorizationError();
  return { userId: user.id, username: user.username, displayName: user.displayName, role: user.role };
}

/** Existing shared books are immutable for members, even during a new-character import. */
export async function authorizeMemberLorebooks(
  tx: Prisma.TransactionClient, character: NormalizedCharacter, principal: AuthenticatedPrincipal,
): Promise<Set<string>> {
  const existingKeys = new Set<string>();
  const targets = new Map(character.lorebookReferences.map((r) => [
    `${character.platform}:${r.externalId}`, { platform: character.platform, externalId: r.externalId },
  ]));
  for (const book of character.embeddedLorebooks ?? []) targets.set(`${book.platform}:${book.externalId}`, book);
  for (const [key, target] of targets) {
    const book = await tx.lorebook.findUnique({
      where: { sourcePlatform_externalId: { sourcePlatform: target.platform, externalId: target.externalId } },
      include: { entries: true, characters: { where: { character: visibleCharacterWhere(principal) }, take: 1, select: { characterId: true } } },
    });
    if (!book) continue;
    if (book.characters.length === 0) throw new ImportAuthorizationError();
    const embedded = character.embeddedLorebooks?.find((b) => b.platform === target.platform && b.externalId === target.externalId);
    if (embedded) {
      const fields = ["title", "description", "sourceUrl", "rawData"] as const;
      if (fields.some((field) => !isDeepStrictEqual(book[field], embedded[field]))) throw new ImportAuthorizationError();
      const entryFields = ["externalEntryId", "content", "keys", "category", "enabled", "constant", "insertionOrder", "comment", "caseSensitive", "activationMode", "activationScript", "groupWeight", "rawData"] as const;
      const stored = book.entries.map((e) => Object.fromEntries(entryFields.map((f) => [f, e[f]]))).sort(entryOrder);
      const submitted = embedded.entries.map((e) => Object.fromEntries(entryFields.map((f) => [f, e[f]]))).sort(entryOrder);
      if (!isDeepStrictEqual(stored, submitted)) throw new ImportAuthorizationError();
    }
    existingKeys.add(key);
  }
  return existingKeys;
}

function entryOrder(a: Record<string, unknown>, b: Record<string, unknown>): number {
  return String(a.externalEntryId).localeCompare(String(b.externalEntryId));
}

export function isImportWriteConflict(error: unknown): boolean {
  return !!error && typeof error === "object" && "code" in error && ["P2002", "P2034"].includes(String(error.code));
}
