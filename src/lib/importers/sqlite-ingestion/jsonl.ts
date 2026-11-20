import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";

export async function* readJsonLines<T>(filePath: string): AsyncGenerator<{ line: number; value: T }> {
  const input = createReadStream(filePath, { encoding: "utf8" });
  const lines = createInterface({ input, crlfDelay: Infinity });
  let line = 0;
  for await (const raw of lines) {
    line += 1;
    if (!raw.trim()) continue;
    yield { line, value: JSON.parse(raw) as T };
  }
}
