-- Single-statement non-transactional CONCURRENTLY migration
CREATE INDEX CONCURRENTLY IF NOT EXISTS "HarnessGate_userId_unconsumed_order_idx" ON "HarnessGate" ("userId", "decisionAt" ASC, "raisedAt" ASC) WHERE "consumedAt" IS NULL;
