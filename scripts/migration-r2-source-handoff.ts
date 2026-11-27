import "dotenv/config";
import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { Readable } from "node:stream";
import { VERIFIED_SOURCE_ARCHIVE, localSampleStream, receiveMigrationSource, validateMigrationSourceEndpoint } from "../src/lib/migration-transport/r2-source-handoff";

async function main() {
  const args = process.argv.slice(2);
  const outputDirectory = args[args.indexOf("--output") + 1];
  if (!args.includes("--output") || !outputDirectory) throw new Error("--output is required");
  const local = args.includes("--local-archive") ? args[args.indexOf("--local-archive") + 1] : undefined;
  const bucket = required("MIGRATION_SOURCE_R2_BUCKET"); const key = required("MIGRATION_SOURCE_R2_KEY");
  if (bucket !== VERIFIED_SOURCE_ARCHIVE.bucket || key !== VERIFIED_SOURCE_ARCHIVE.key) throw new Error("SAMPLE_OBJECT_NOT_ALLOWED");
  const result = await receiveMigrationSource({ bucket, key, outputDirectory, open: async () => {
    if (local) return localSampleStream(local);
    const endpoint = validateMigrationSourceEndpoint(required("MIGRATION_SOURCE_R2_ENDPOINT"));
    const client = new S3Client({ region: "auto", endpoint: endpoint.toString(), credentials: { accessKeyId: required("MIGRATION_SOURCE_R2_ACCESS_KEY_ID"), secretAccessKey: required("MIGRATION_SOURCE_R2_SECRET_ACCESS_KEY") } });
    const object = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    if (object.ContentLength !== VERIFIED_SOURCE_ARCHIVE.bytes || !(object.Body instanceof Readable)) throw new Error("SAMPLE_RESPONSE_INVALID");
    object.Body.once("close", () => client.destroy()); return object.Body;
  } });
  process.stdout.write(JSON.stringify(result) + "\n");
}
function required(name: string) { const value = process.env[name]?.trim(); if (!value) throw new Error(`${name} is required`); return value; }
void main().catch(() => { process.stderr.write("Sample handoff failed; check configuration and integrity.\n"); process.exitCode = 1; });
