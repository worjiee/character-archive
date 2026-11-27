import { readFile, stat } from "node:fs/promises";
import { downloadSignedArtwork, reconstructSignedArtworkBackup, validateInventory } from "../src/lib/backup/signed-artwork";

function arg(name: string) { const i = process.argv.indexOf(`--${name}`); if (i < 0 || !process.argv[i + 1]) throw new Error("Required argument missing"); return process.argv[i + 1]; }
async function main() {
  const inventory = validateInventory(await readFile(arg("inventory"))); const mappingPath = arg("mapping");
  if ((await stat(mappingPath)).size > 2 * 1024 * 1024) throw new Error("Mapping too large");
  const mapping = JSON.parse(await readFile(mappingPath, "utf8"));
  const output = arg("output"); const restore = arg("restore");
  const result = await downloadSignedArtwork({ inventory, mapping, outputDirectory: output });
  await reconstructSignedArtworkBackup(output, restore, inventory);
  process.stdout.write(JSON.stringify({ ...result, reconstructed: true }) + "\n");
}
void main().catch(() => { process.stderr.write("Preview artwork download or recovery verification failed.\n"); process.exitCode = 1; });
