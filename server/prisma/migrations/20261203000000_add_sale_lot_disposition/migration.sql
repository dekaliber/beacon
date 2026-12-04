-- CreateTable
CREATE TABLE "sale_lot_dispositions" (
    "id" TEXT NOT NULL,
    "saleActivityId" TEXT NOT NULL,
    "purchaseActivityId" TEXT,
    "lotId" TEXT NOT NULL,
    "acquiredDate" TIMESTAMP(3),
    "shares" DECIMAL(18,8) NOT NULL,
    "costPerShare" DECIMAL(18,8) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sale_lot_dispositions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "sale_lot_dispositions_saleActivityId_idx" ON "sale_lot_dispositions"("saleActivityId");

-- CreateIndex
CREATE INDEX "sale_lot_dispositions_purchaseActivityId_idx" ON "sale_lot_dispositions"("purchaseActivityId");

-- AddForeignKey
ALTER TABLE "sale_lot_dispositions" ADD CONSTRAINT "sale_lot_dispositions_saleActivityId_fkey" FOREIGN KEY ("saleActivityId") REFERENCES "investment_activities"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sale_lot_dispositions" ADD CONSTRAINT "sale_lot_dispositions_purchaseActivityId_fkey" FOREIGN KEY ("purchaseActivityId") REFERENCES "investment_activities"("id") ON DELETE SET NULL ON UPDATE CASCADE;
