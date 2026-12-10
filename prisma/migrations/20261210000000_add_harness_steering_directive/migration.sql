-- CreateTable
CREATE TABLE "HarnessSteeringDirective" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "harnessProjectId" TEXT NOT NULL,
    "directiveId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "targetBatch" TEXT,
    "reason" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "issuedBy" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "signature" TEXT NOT NULL,
    "issuedAt" TIMESTAMP(3) NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "deliveredAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "HarnessSteeringDirective_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "HarnessSteeringDirective_directiveId_key" ON "HarnessSteeringDirective"("directiveId");

-- CreateIndex
CREATE INDEX "HarnessSteeringDirective_userId_idx" ON "HarnessSteeringDirective"("userId");

-- CreateIndex
CREATE INDEX "HarnessSteeringDirective_harnessProjectId_status_expiresAt_idx" ON "HarnessSteeringDirective"("harnessProjectId", "status", "expiresAt");

-- CreateIndex
CREATE INDEX "HarnessSteeringDirective_harnessProjectId_createdAt_idx" ON "HarnessSteeringDirective"("harnessProjectId", "createdAt");

-- AddForeignKey
ALTER TABLE "HarnessSteeringDirective" ADD CONSTRAINT "HarnessSteeringDirective_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HarnessSteeringDirective" ADD CONSTRAINT "HarnessSteeringDirective_harnessProjectId_fkey" FOREIGN KEY ("harnessProjectId") REFERENCES "HarnessProject"("id") ON DELETE CASCADE ON UPDATE CASCADE;
