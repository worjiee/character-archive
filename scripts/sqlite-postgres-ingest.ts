import "dotenv/config";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { PrismaClient } from "../generated/prisma/client";
import { ingestNormalizedSqliteExport } from "../src/lib/importers/sqlite-ingestion";

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function main(): Promise<void> {
  const connectionString = process.env.DATABASE_URL;
  const normalizedDirectory = argument("normalized");
  const avatarsDirectory = argument("avatars");
  const artworkDirectory = argument("artwork");
  const actorUserId = argument("actor-user-id");
  if (!connectionString || !normalizedDirectory || !avatarsDirectory || !artworkDirectory || !actorUserId) {
    throw new Error("DATABASE_URL and --normalized, --avatars, --artwork, and --actor-user-id are required.");
  }
  const pool = new Pool({ connectionString });
  const client = new PrismaClient({ adapter: new PrismaPg(pool, { disposeExternalPool: true }) });
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  try {
    const result = await ingestNormalizedSqliteExport({
      client,
      normalizedDirectory,
      avatarsDirectory,
      artworkDirectory,
      actorUserId,
      runId: argument("run-id"),
      stopAfterCharacters: argument("stop-after-characters") ? Number(argument("stop-after-characters")) : undefined,
      failCharacterExternalId: argument("simulate-failure-external-id"),
      artworkConcurrency: argument("artwork-concurrency") ? Number(argument("artwork-concurrency")) : undefined,
      memoryBudgetBytes: argument("memory-budget-mib") ? Number(argument("memory-budget-mib")) * 1024 * 1024 : undefined,
      signal: controller.signal,
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
    await client.$disconnect();
  }
}

void main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : "Unknown ingestion failure"}\n`);
  process.exitCode = 1;
});
