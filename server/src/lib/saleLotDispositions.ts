import type { Prisma } from "@prisma/client";

type Tx = Prisma.TransactionClient;

interface LotSlice {
  lotId: string;
  acquiredDate: Date | null;
  shares: number;
  costPerShare: number;
}

/**
 * Look up the PURCHASE activity behind each lot. Call BEFORE the sale mutates
 * lots: deleting a lot nulls the purchase's lotId, which loses the link.
 */
export async function purchaseIdsForLots(tx: Tx, lotIds: string[]): Promise<Map<string, string>> {
  const rows = await tx.investmentActivity.findMany({
    where: { lotId: { in: lotIds }, type: "PURCHASE" },
    select: { id: true, lotId: true },
  });
  return new Map(rows.map((r) => [r.lotId!, r.id]));
}

/** Record which lots a SALE consumed (see SaleLotDisposition in schema.prisma). */
export async function recordSaleLotDispositions(
  tx: Tx,
  saleActivityId: string,
  lotBreakdown: LotSlice[],
  purchaseByLot: Map<string, string>
): Promise<void> {
  const data = lotBreakdown
    .filter((l) => l.shares > 0)
    .map((l) => ({
      saleActivityId,
      purchaseActivityId: purchaseByLot.get(l.lotId) ?? null,
      lotId: l.lotId,
      acquiredDate: l.acquiredDate,
      shares: l.shares,
      costPerShare: l.costPerShare,
    }));
  if (data.length > 0) await tx.saleLotDisposition.createMany({ data });
}
