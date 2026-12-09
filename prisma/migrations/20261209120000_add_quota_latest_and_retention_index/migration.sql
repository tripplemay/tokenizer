-- CreateTable
CREATE TABLE "QuotaLatest" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "accountKey" TEXT NOT NULL,
    "windowKey" TEXT NOT NULL,
    "utilization" DECIMAL(6,4),
    "usedRaw" BIGINT,
    "limitRaw" BIGINT,
    "unit" TEXT,
    "resetsAt" TIMESTAMP(3),
    "capturedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "capturedBy" TEXT,
    "rawJson" JSONB,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "QuotaLatest_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "QuotaLatest_user_provider_account_window_key" ON "QuotaLatest"("userId", "provider", "accountKey", "windowKey");

-- CreateIndex
CREATE INDEX "QuotaLatest_userId_idx" ON "QuotaLatest"("userId");

-- CreateIndex
CREATE INDEX "QuotaSnapshot_userId_capturedAt_idx" ON "QuotaSnapshot"("userId", "capturedAt" DESC);

-- AddForeignKey
ALTER TABLE "QuotaLatest" ADD CONSTRAINT "QuotaLatest_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "QuotaLatest" ADD CONSTRAINT "QuotaLatest_capturedBy_fkey" FOREIGN KEY ("capturedBy") REFERENCES "Device"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Backfill idempotently: keep the newest capturedAt (and tie-break id DESC) per (userId, provider, accountKey, windowKey)
INSERT INTO "QuotaLatest" (
    "id",
    "userId",
    "provider",
    "accountKey",
    "windowKey",
    "utilization",
    "usedRaw",
    "limitRaw",
    "unit",
    "resetsAt",
    "capturedAt",
    "capturedBy",
    "rawJson",
    "updatedAt"
)
SELECT DISTINCT ON ("userId", "provider", "accountKey", "windowKey")
    "id",
    "userId",
    "provider",
    "accountKey",
    "windowKey",
    "utilization",
    "usedRaw",
    "limitRaw",
    "unit",
    "resetsAt",
    "capturedAt",
    "capturedBy",
    "rawJson",
    CURRENT_TIMESTAMP
FROM "QuotaSnapshot"
ORDER BY "userId", "provider", "accountKey", "windowKey", "capturedAt" DESC, "id" DESC
ON CONFLICT ("userId", "provider", "accountKey", "windowKey") DO NOTHING;
