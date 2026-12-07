-- Single-statement non-transactional CONCURRENTLY migration
CREATE INDEX CONCURRENTLY IF NOT EXISTS "UsageEvent_userId_fallbackFromModel_occurredAt_idx" ON "UsageEvent" ("userId", "occurredAt") WHERE "fallbackFromModel" IS NOT NULL;
