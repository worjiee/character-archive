import { pathToFileURL } from "node:url";
import { runSqliteMigrationContract } from "../src/lib/importers/sqlite-contract";

interface CliOptions {
  databasePath: string;
  outputDirectory: string;
  avatarsDirectory?: string;
  batchSize?: number;
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(helpText());
    return;
  }
  const options = parseArguments(argv);
  const result = await runSqliteMigrationContract(options);
  process.stdout.write(`${JSON.stringify({
    outputDirectory: result.outputDirectory,
    outputCounts: result.reconciliationReport.outputCounts,
    issueCounts: result.validationReport.severityCounts,
  })}\n`);
}

function parseArguments(argv: string[]): CliOptions {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    if (!key.startsWith("--")) throw new Error(`Unexpected argument ${key}.`);
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`Argument ${key} requires a value.`);
    if (values.has(key)) throw new Error(`Argument ${key} was provided more than once.`);
    values.set(key, value);
    index += 1;
  }
  const databasePath = values.get("--database");
  const outputDirectory = values.get("--output");
  if (!databasePath || !outputDirectory) throw new Error("Both --database and --output are required.");
  const known = new Set(["--database", "--output", "--avatars", "--batch-size"]);
  for (const key of values.keys()) if (!known.has(key)) throw new Error(`Unknown argument ${key}.`);
  const rawBatchSize = values.get("--batch-size");
  const batchSize = rawBatchSize === undefined ? undefined : Number(rawBatchSize);
  return {
    databasePath,
    outputDirectory,
    ...(values.has("--avatars") ? { avatarsDirectory: values.get("--avatars")! } : {}),
    ...(batchSize === undefined ? {} : { batchSize }),
  };
}

function helpText(): string {
  return [
    "Character Archive SQLite Migration Contract V1",
    "",
    "Usage:",
    "  npm run migration:sqlite-contract -- --database <export.db> --output <outside-repo-dir> [--avatars <avatars-dir>] [--batch-size 500]",
    "",
    "The SQLite database is opened read-only. The output directory must not already exist and must be outside the repository.",
    "",
  ].join("\n");
}

const invokedPath = process.argv[1] ? pathToFileURL(process.argv[1]).href : null;
if (invokedPath === import.meta.url) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : "SQLite contract validation failed.";
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  });
}
