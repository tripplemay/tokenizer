-- Single-statement non-transactional CONCURRENTLY migration
CREATE INDEX CONCURRENTLY IF NOT EXISTS "UsageEvent_userId_model_occurredAt_idx" ON "UsageEvent" ("userId", "model", "occurredAt" DESC);
