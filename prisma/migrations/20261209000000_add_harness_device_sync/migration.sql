-- CreateTable
CREATE TABLE "HarnessDeviceSync" (
    "deviceId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "attemptedAt" TIMESTAMP(3) NOT NULL,
    "status" TEXT NOT NULL,
    "diagnostics" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "HarnessDeviceSync_pkey" PRIMARY KEY ("deviceId")
);

-- CreateIndex
CREATE INDEX "HarnessDeviceSync_userId_idx" ON "HarnessDeviceSync"("userId");

-- AddForeignKey
ALTER TABLE "HarnessDeviceSync" ADD CONSTRAINT "HarnessDeviceSync_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HarnessDeviceSync" ADD CONSTRAINT "HarnessDeviceSync_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "Device"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Backfill existing harness sync snapshots from Device before dropping columns
INSERT INTO "HarnessDeviceSync" ("deviceId", "userId", "attemptedAt", "status", "diagnostics", "createdAt", "updatedAt")
SELECT "id", "userId", "lastHarnessSyncAt", "harnessSyncStatus", "harnessDiagnostics", CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "Device"
WHERE "lastHarnessSyncAt" IS NOT NULL AND "harnessSyncStatus" IS NOT NULL;

-- DropColumn
ALTER TABLE "Device" DROP COLUMN "lastHarnessSyncAt";
ALTER TABLE "Device" DROP COLUMN "harnessSyncStatus";
ALTER TABLE "Device" DROP COLUMN "harnessDiagnostics";
