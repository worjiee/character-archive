ALTER TABLE "RemoteMigrationSession"
  ADD COLUMN "sealedAt" TIMESTAMP(3),
  ADD COLUMN "committedAt" TIMESTAMP(3);

CREATE INDEX "RemoteMigrationSession_sealedAt_status_idx"
  ON "RemoteMigrationSession"("sealedAt", "status");
