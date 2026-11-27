import "dotenv/config";
import { readFile } from "node:fs/promises";
import { PREVIEW_BUCKET, PREVIEW_PROJECT, signArtworkUrls, validateInventory, writeTemporaryUrlMapping } from "../src/lib/backup/signed-artwork";

async function main() {
  const index = process.argv.indexOf("--inventory"); if (index < 0 || !process.argv[index + 1]) throw new Error("Inventory required");
  const inventory = validateInventory(await readFile(process.argv[index + 1]));
  if (process.env.EXPECTED_SUPABASE_PROJECT_REF !== PREVIEW_PROJECT || process.env.SUPABASE_ARTWORK_BUCKET !== PREVIEW_BUCKET || process.env.DATABASE_SUPABASE_URL !== `https://${PREVIEW_PROJECT}.supabase.co`) throw new Error("Target rejected");
  const mapping = await signArtworkUrls({ inventory, projectRef: PREVIEW_PROJECT, bucket: PREVIEW_BUCKET, privilegedKey: process.env.PREVIEW_STORAGE_SIGNER_KEY ?? "" });
  const mappingPath = await writeTemporaryUrlMapping(mapping);
  process.stdout.write(JSON.stringify({ mappingPath, objectCount: inventory.objects.length, expiresAt: mapping.expiresAt }) + "\n");
}
void main().catch(() => { process.stderr.write("Preview artwork signing failed.\n"); process.exitCode = 1; });
