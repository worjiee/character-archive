CREATE TABLE "IngestionDeferredLink" (
  "id" TEXT NOT NULL,
  "platform" "SourcePlatform" NOT NULL DEFAULT 'JANITOR_AI',
  "characterExternalId" TEXT NOT NULL,
  "lorebookExternalId" TEXT NOT NULL,
  "characterSourceId" TEXT,
  "lorebookId" TEXT,
  "firstRunId" TEXT NOT NULL,
  "lastRunId" TEXT NOT NULL,
  "rightsHeld" BOOLEAN NOT NULL DEFAULT false,
  "resolvedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "IngestionDeferredLink_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "IngestionDeferredLink_characterSourceId_fkey" FOREIGN KEY ("characterSourceId") REFERENCES "CharacterSource"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "IngestionDeferredLink_platform_characterExternalId_lorebookExternalId_key" ON "IngestionDeferredLink"("platform", "characterExternalId", "lorebookExternalId");
CREATE INDEX "IngestionDeferredLink_characterExternalId_resolvedAt_idx" ON "IngestionDeferredLink"("characterExternalId", "resolvedAt");
CREATE INDEX "IngestionDeferredLink_lorebookExternalId_resolvedAt_idx" ON "IngestionDeferredLink"("lorebookExternalId", "resolvedAt");
CREATE INDEX "IngestionDeferredLink_characterSourceId_resolvedAt_idx" ON "IngestionDeferredLink"("characterSourceId", "resolvedAt");
CREATE INDEX "IngestionDeferredLink_lastRunId_idx" ON "IngestionDeferredLink"("lastRunId");
