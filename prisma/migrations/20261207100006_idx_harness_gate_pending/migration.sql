-- Single-statement non-transactional CONCURRENTLY migration
CREATE INDEX CONCURRENTLY IF NOT EXISTS "HarnessGate_userId_pending_idx" ON "HarnessGate" ("userId") WHERE "consumedAt" IS NULL AND "decisionAction" IS NULL;
