import { randomUUID } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import { access, chmod, mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

export const OUTPUT_FILENAMES = [
  "normalized-characters.jsonl",
  "normalized-lorebooks.jsonl",
  "character-lorebook-links.jsonl",
  "validation-report.json",
  "reconciliation-report.json",
] as const;

export class AtomicOutputDirectory {
  readonly finalPath: string;
  readonly temporaryPath: string;
  private finalized = false;

  private constructor(finalPath: string, temporaryPath: string) {
    this.finalPath = finalPath;
    this.temporaryPath = temporaryPath;
  }

  static async create(outputDirectory: string, repositoryRoot = process.cwd()): Promise<AtomicOutputDirectory> {
    const finalPath = path.resolve(outputDirectory);
    assertOutsideRepository(finalPath, path.resolve(repositoryRoot));
    if (await exists(finalPath)) throw new Error("The output directory already exists; choose a new empty destination.");
    const parent = path.dirname(finalPath);
    await mkdir(parent, { recursive: true });
    const temporaryPath = `${finalPath}.tmp-${process.pid}-${randomUUID()}`;
    await mkdir(temporaryPath, { mode: 0o700 });
    await chmodIfSupported(temporaryPath, 0o700);
    return new AtomicOutputDirectory(finalPath, temporaryPath);
  }

  async createJsonl(filename: typeof OUTPUT_FILENAMES[0] | typeof OUTPUT_FILENAMES[1] | typeof OUTPUT_FILENAMES[2]): Promise<JsonlWriter> {
    return JsonlWriter.create(path.join(this.temporaryPath, filename));
  }

  async writeReport(filename: typeof OUTPUT_FILENAMES[3] | typeof OUTPUT_FILENAMES[4], value: unknown): Promise<void> {
    const target = path.join(this.temporaryPath, filename);
    await writeFile(target, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
    await chmodIfSupported(target, 0o600);
  }

  async finalize(): Promise<void> {
    await rename(this.temporaryPath, this.finalPath);
    this.finalized = true;
  }

  async cleanup(): Promise<void> {
    if (this.finalized || !isOwnedTemporaryPath(this.finalPath, this.temporaryPath)) return;
    await rm(this.temporaryPath, { recursive: true, force: true });
  }
}

export class JsonlWriter {
  private constructor(private readonly handle: FileHandle) {}

  static async create(target: string): Promise<JsonlWriter> {
    const handle = await open(target, "wx", 0o600);
    await chmodIfSupported(target, 0o600);
    return new JsonlWriter(handle);
  }

  async write(value: unknown): Promise<void> {
    await this.handle.write(`${JSON.stringify(value)}\n`, undefined, "utf8");
  }

  async close(): Promise<void> {
    await this.handle.sync();
    await this.handle.close();
  }
}

function assertOutsideRepository(target: string, repositoryRoot: string): void {
  const relative = path.relative(repositoryRoot, target);
  if (relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))) {
    throw new Error("The output directory must be explicitly configured outside the repository.");
  }
}

function isOwnedTemporaryPath(finalPath: string, temporaryPath: string): boolean {
  return path.dirname(finalPath) === path.dirname(temporaryPath)
    && temporaryPath.startsWith(`${finalPath}.tmp-`);
}

async function exists(target: string): Promise<boolean> {
  try { await access(target); return true; }
  catch { return false; }
}

async function chmodIfSupported(target: string, mode: number): Promise<void> {
  try { await chmod(target, mode); }
  catch (error) {
    if (process.platform !== "win32") throw error;
  }
}
