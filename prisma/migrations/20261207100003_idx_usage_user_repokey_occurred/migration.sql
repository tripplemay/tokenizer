-- Single-statement non-transactional CONCURRENTLY migration
CREATE INDEX CONCURRENTLY IF NOT EXISTS "UsageEvent_userId_repoKey_occurredAt_idx" ON "UsageEvent" ("userId", "repoKey", "occurredAt" DESC);
