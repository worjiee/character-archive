import { S3Client } from "@aws-sdk/client-s3";
import { LocalResumableStagingStorage } from "./local-staging";
import { S3MultipartStagingStorage } from "./s3-staging";
import type { MigrationStagingStorage } from "./staging";

export function createMigrationStagingStorage(env: NodeJS.ProcessEnv = process.env): MigrationStagingStorage {
  const provider = env.MIGRATION_STAGING_PROVIDER?.trim().toLowerCase() || "local";
  if (provider === "local") return new LocalResumableStagingStorage(required(env, "MIGRATION_STAGING_ROOT"));
  if (provider !== "s3") throw new Error("MIGRATION_STAGING_PROVIDER must be local or s3.");
  const endpoint = new URL(required(env, "MIGRATION_S3_ENDPOINT")); if (endpoint.protocol !== "https:" && env.NODE_ENV === "production") throw new Error("MIGRATION_S3_ENDPOINT must use HTTPS in production.");
  const client = new S3Client({
    endpoint: endpoint.toString(),
    region: required(env, "MIGRATION_S3_REGION"),
    forcePathStyle: env.MIGRATION_S3_FORCE_PATH_STYLE === "true",
    credentials: { accessKeyId: required(env, "MIGRATION_S3_ACCESS_KEY_ID"), secretAccessKey: required(env, "MIGRATION_S3_SECRET_ACCESS_KEY") },
  });
  return new S3MultipartStagingStorage({ client, bucket: required(env, "MIGRATION_S3_BUCKET") });
}

function required(env: NodeJS.ProcessEnv, name: string): string { const value = env[name]?.trim(); if (!value) throw new Error(`${name} is required.`); return value; }
