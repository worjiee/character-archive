import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readJsonLines } from "./jsonl";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("readJsonLines", () => {
  it("streams records in deterministic line order without collecting the file", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "sqlite-ingestion-jsonl-"));
    directories.push(directory);
    const file = path.join(directory, "records.jsonl");
    await writeFile(file, `${Array.from({ length: 2_000 }, (_, index) => JSON.stringify({ index })).join("\n")}\n`, { mode: 0o600 });

    let expected = 0;
    for await (const record of readJsonLines<{ index: number }>(file)) {
      expect(record.line).toBe(expected + 1);
      expect(record.value.index).toBe(expected);
      expected += 1;
    }
    expect(expected).toBe(2_000);
  });

  it("reports the physical line containing malformed JSON", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "sqlite-ingestion-jsonl-"));
    directories.push(directory);
    const file = path.join(directory, "records.jsonl");
    await writeFile(file, '{"ok":true}\n\nnot-json\n', { mode: 0o600 });

    const iterator = readJsonLines(file)[Symbol.asyncIterator]();
    await expect(iterator.next()).resolves.toMatchObject({ value: { line: 1 } });
    await expect(iterator.next()).rejects.toThrow(SyntaxError);
  });
});
