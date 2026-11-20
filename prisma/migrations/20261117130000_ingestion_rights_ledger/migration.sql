CREATE TABLE "IngestionSourceLedger" (
  "platform" "SourcePlatform" NOT NULL,
  "recordKind" "IngestionRecordKind" NOT NULL,
  "externalId" TEXT NOT NULL,
  "payloadSha256" VARCHAR(64),
  "disposition" "IngestionDisposition" NOT NULL,
  "restrictionReasons" JSONB NOT NULL,
  "sourceMetadata" JSONB NOT NULL,
  "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lastRunId" TEXT NOT NULL,
  CONSTRAINT "IngestionSourceLedger_pkey" PRIMARY KEY ("platform", "recordKind", "externalId")
);

CREATE INDEX "IngestionSourceLedger_disposition_lastSeenAt_idx" ON "IngestionSourceLedger"("disposition", "lastSeenAt");
CREATE INDEX "IngestionSourceLedger_lastRunId_idx" ON "IngestionSourceLedger"("lastRunId");

ALTER TABLE "IngestionSourceLedger" ADD CONSTRAINT "IngestionSourceLedger_lastRunId_fkey"
  FOREIGN KEY ("lastRunId") REFERENCES "IngestionRun"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
