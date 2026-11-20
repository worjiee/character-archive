CREATE TYPE "SourceTagOrigin" AS ENUM ('SOURCE', 'CUSTOM');
CREATE TYPE "IngestionRunStatus" AS ENUM ('RUNNING', 'COMPLETED', 'FAILED');
CREATE TYPE "IngestionRecordKind" AS ENUM ('CHARACTER', 'LOREBOOK', 'CHARACTER_LOREBOOK', 'EXPORT_SKIPPED');
CREATE TYPE "IngestionDisposition" AS ENUM ('CREATED', 'EXISTING', 'LINKED', 'SKIPPED', 'INVALID', 'RIGHTS_HOLD');

ALTER TABLE "CharacterSource"
  ADD COLUMN "sourceFirstPublishedAt" TIMESTAMP(3),
  ADD COLUMN "sourceExportedAt" TIMESTAMP(3),
  ADD COLUMN "sourceExportVersion" INTEGER,
  ADD COLUMN "sourcePayloadSha256" VARCHAR(64),
  ADD COLUMN "sourceIsPublic" BOOLEAN,
  ADD COLUMN "sourceIsDeleted" BOOLEAN,
  ADD COLUMN "sourceIsForceRemoved" BOOLEAN,
  ADD COLUMN "sourceIsNsfw" BOOLEAN,
  ADD COLUMN "sourceShowDefinition" BOOLEAN,
  ADD COLUMN "sourceAvatar" TEXT,
  ADD COLUMN "sourceRawAvatar" TEXT,
  ADD COLUMN "sourceAvatarFile" TEXT,
  ADD COLUMN "sourceArtworkSha256" VARCHAR(64);

ALTER TABLE "Greeting" ADD COLUMN "sourceKey" VARCHAR(96);
CREATE UNIQUE INDEX "Greeting_characterSourceId_sourceKey_key" ON "Greeting"("characterSourceId", "sourceKey");

ALTER TABLE "SourceTag" ADD COLUMN "origin" "SourceTagOrigin";

ALTER TABLE "Lorebook"
  ADD COLUMN "sourcePayloadSha256" VARCHAR(64),
  ADD COLUMN "sourceMetadata" JSONB;

CREATE TABLE "IngestionRun" (
  "id" TEXT NOT NULL,
  "sourceKind" VARCHAR(64) NOT NULL,
  "sourceFingerprint" VARCHAR(64) NOT NULL,
  "sourceFormatVersion" INTEGER NOT NULL,
  "status" "IngestionRunStatus" NOT NULL DEFAULT 'RUNNING',
  "checkpoint" JSONB NOT NULL,
  "summary" JSONB,
  "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "completedAt" TIMESTAMP(3),
  "failureCode" VARCHAR(96),
  CONSTRAINT "IngestionRun_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "IngestionRecord" (
  "id" TEXT NOT NULL,
  "runId" TEXT NOT NULL,
  "kind" "IngestionRecordKind" NOT NULL,
  "externalId" TEXT NOT NULL,
  "payloadSha256" VARCHAR(64),
  "disposition" "IngestionDisposition" NOT NULL,
  "characterSourceId" TEXT,
  "lorebookId" TEXT,
  "detailCode" VARCHAR(96),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "IngestionRecord_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "IngestionRun_sourceFingerprint_startedAt_idx" ON "IngestionRun"("sourceFingerprint", "startedAt");
CREATE INDEX "IngestionRun_status_startedAt_idx" ON "IngestionRun"("status", "startedAt");
CREATE UNIQUE INDEX "IngestionRecord_runId_kind_externalId_key" ON "IngestionRecord"("runId", "kind", "externalId");
CREATE INDEX "IngestionRecord_kind_externalId_idx" ON "IngestionRecord"("kind", "externalId");
CREATE INDEX "IngestionRecord_characterSourceId_idx" ON "IngestionRecord"("characterSourceId");
CREATE INDEX "IngestionRecord_lorebookId_idx" ON "IngestionRecord"("lorebookId");

ALTER TABLE "IngestionRecord" ADD CONSTRAINT "IngestionRecord_runId_fkey"
  FOREIGN KEY ("runId") REFERENCES "IngestionRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "IngestionRecord" ADD CONSTRAINT "IngestionRecord_characterSourceId_fkey"
  FOREIGN KEY ("characterSourceId") REFERENCES "CharacterSource"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "IngestionRecord" ADD CONSTRAINT "IngestionRecord_lorebookId_fkey"
  FOREIGN KEY ("lorebookId") REFERENCES "Lorebook"("id") ON DELETE SET NULL ON UPDATE CASCADE;
