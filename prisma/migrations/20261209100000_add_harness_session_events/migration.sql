-- AlterTable
ALTER TABLE "HarnessProject" ADD COLUMN "liveSessionAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "HarnessSessionEvent" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "harnessProjectId" TEXT NOT NULL,
    "seq" BIGINT NOT NULL,
    "kind" TEXT NOT NULL,
    "batch" TEXT,
    "feature" TEXT,
    "fromValue" TEXT,
    "toValue" TEXT,
    "detail" TEXT,
    "occurredAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "HarnessSessionEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "HarnessSessionEvent_harnessProjectId_seq_key" ON "HarnessSessionEvent"("harnessProjectId", "seq");

-- CreateIndex
CREATE INDEX "HarnessSessionEvent_harnessProjectId_occurredAt_idx" ON "HarnessSessionEvent"("harnessProjectId", "occurredAt");

-- CreateIndex
CREATE INDEX "HarnessSessionEvent_userId_idx" ON "HarnessSessionEvent"("userId");

-- AddForeignKey
ALTER TABLE "HarnessSessionEvent" ADD CONSTRAINT "HarnessSessionEvent_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HarnessSessionEvent" ADD CONSTRAINT "HarnessSessionEvent_harnessProjectId_fkey" FOREIGN KEY ("harnessProjectId") REFERENCES "HarnessProject"("id") ON DELETE CASCADE ON UPDATE CASCADE;
