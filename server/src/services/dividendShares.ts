import { prisma } from "../db/client.js";

const EPSILON = 0.000001;

/**
 * Returns the shares of a holding that earn a dividend with the given ex-date:
 * those owned going into the ex-date. Buying on the ex-date does not qualify,
 * and selling on it does not forfeit, so only earlier trades count.
 *
 * Managed (QFX-imported) accounts: the dated QFX trades. Their single lot has no
 * acquiredDate and only reflects today's position, so it says nothing about
 * what was held on a past date.
 *
 * Self-directed accounts: PURCHASE/SALE activities, falling back to lots, which
 * can be created (Add Lot, import) without a matching activity.
 *
 * Lots with no acquiredDate are always counted since there is no timing info. A
 * managed holding only reaches them if its ticker has no imported trades at all.
 */
export async function getDividendEligibleShares(
  holding: { id: string; accountId: string; ticker: string; isManaged: boolean },
  exDate: Date,
): Promise<number> {
  if (holding.isManaged) {
    const trades = await prisma.qfxTransaction.findMany({
      where: { accountId: holding.accountId, ticker: holding.ticker },
      select: { type: true, date: true, shares: true },
    });
    if (trades.length > 0) {
      const net = trades
        .filter((t) => t.date < exDate)
        .reduce((sum, t) => sum + Number(t.shares) * (t.type === "SELL" ? -1 : 1), 0);
      // Six decimals, as stored: drops float residue left by a fully sold position.
      return net < EPSILON ? 0 : Number(net.toFixed(6));
    }
  }

  const activities = await prisma.investmentActivity.findMany({
    where: {
      holdingId: holding.id,
      date: { lt: exDate },
      type: { in: ["PURCHASE", "SALE"] },
    },
    select: { type: true, shares: true },
  });
  const activityTotal = activities.reduce((sum, a) => {
    if (!a.shares) return sum;
    return a.type === "PURCHASE" ? sum + Number(a.shares) : sum - Number(a.shares);
  }, 0);
  if (activityTotal > 0) return activityTotal;

  const lots = await prisma.investmentLot.findMany({
    where: {
      holdingId: holding.id,
      OR: [{ acquiredDate: { lt: exDate } }, { acquiredDate: null }],
    },
    select: { quantity: true },
  });
  return Math.max(0, lots.reduce((sum, lot) => sum + Number(lot.quantity), 0));
}

export function estimateDividendTotal(shares: number, perShareAmount: number): number {
  return parseFloat((shares * perShareAmount).toFixed(2));
}

/**
 * Rechecks managed accounts' PENDING dividends against their QFX trades. Trades
 * are often imported after the dividend was scanned, leaving its share count
 * stale. Corrects the shares and total, and removes dividends for which no
 * shares were held. Confirmed and dismissed dividends are never touched.
 *
 * Pass an accountId to limit the check to one account.
 */
export async function recheckManagedPendingDividends(accountId?: string): Promise<void> {
  const pending = await prisma.pendingDividend.findMany({
    where: { status: "PENDING", accountId, account: { isManaged: true } },
  });

  for (const p of pending) {
    const shares = await getDividendEligibleShares(
      { id: p.holdingId, accountId: p.accountId, ticker: p.ticker, isManaged: true },
      p.exDate,
    );
    if (Math.abs(shares - Number(p.sharesAtExDate)) < EPSILON) continue;

    // Filter on status again in case the user confirmed or dismissed it meanwhile.
    const where = { id: p.id, status: "PENDING" as const };
    if (shares <= 0) {
      await prisma.pendingDividend.deleteMany({ where });
    } else {
      await prisma.pendingDividend.updateMany({
        where,
        data: {
          sharesAtExDate: shares,
          estimatedTotal: estimateDividendTotal(shares, Number(p.perShareAmount)),
        },
      });
    }
    console.log(
      `[dividend-recheck] ${p.ticker}@${p.accountId} [${p.exDate.toISOString().slice(0, 10)}]: ` +
      `${p.sharesAtExDate} → ${shares} shares${shares <= 0 ? " (removed)" : ""}`,
    );
  }
}
