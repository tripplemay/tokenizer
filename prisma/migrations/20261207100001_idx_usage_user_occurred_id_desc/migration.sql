-- Single-statement non-transactional CONCURRENTLY migration (Prisma 5.22+ runs 1-statement files outside BEGIN/COMMIT)
CREATE INDEX CONCURRENTLY IF NOT EXISTS "UsageEvent_userId_occurredAt_id_desc_idx" ON "UsageEvent" ("userId", "occurredAt" DESC, "id" DESC);
