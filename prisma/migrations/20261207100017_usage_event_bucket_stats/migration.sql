-- Expression statistics for UsageEvent UTC time buckets (ShareUpdateExclusiveLock only, non-blocking)
SET LOCAL lock_timeout = '5s';
CREATE STATISTICS IF NOT EXISTS "UsageEvent_occurredAt_hour_stats"
  ON (date_trunc('hour', "occurredAt"))
  FROM "UsageEvent";
CREATE STATISTICS IF NOT EXISTS "UsageEvent_occurredAt_15m_stats"
  ON (date_bin('15 minutes', "occurredAt", TIMESTAMP '2000-01-01 00:00:00'))
  FROM "UsageEvent";
ANALYZE "UsageEvent";
