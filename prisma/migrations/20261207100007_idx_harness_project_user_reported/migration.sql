-- Single-statement non-transactional CONCURRENTLY migration
CREATE INDEX CONCURRENTLY IF NOT EXISTS "HarnessProject_userId_reportedAt_desc_idx" ON "HarnessProject" ("userId", "reportedAt" DESC);
