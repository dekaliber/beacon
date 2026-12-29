// Potential wash sales: what would happen if the lots now held at a loss were
// sold today. The counterpart of washSales.ts, which explains sales already made.
//
// A ticker is a risk when a taxable account holds lots at a loss and shares of
// the same ticker, bought in any account in the last 30 days, are still held in a
// different lot. (A lot can't replace itself, so one recent lot alone is no risk.)
// The outcome comes from running detectWashSales with a hypothetical sale of
// every loss lot, so it follows the same matching rules as the tax report. When
// that sale disallows nothing, the recent lots are all loss lots too: selling
// them together is fine, but selling one and keeping another would be a wash sale.

import { detectWashSales, WASH_WINDOW_DAYS, type WashAccount, type WashActivity, type WashDisposition } from "./washSales.js";

const DAY_MS = 86_400_000;
const EPS = 1e-6;
const round2 = (n: number) => Math.round(n * 100) / 100 || 0;

export interface RiskLot {
  id: string;
  accountId: string;
  ticker: string;
  name: string;
  quantity: number;
  costPerShare: number;
  acquiredDate: Date | null;
}

export interface WashRisk {
  ticker: string;
  name: string;
  lossShares: number;
  unrealizedLoss: number; // positive; includes losses deferred into the lots
  lossAccounts: string[];
  /** Loss disallowed if every loss lot were sold today; 0 = only a problem if some recent lots are kept. */
  disallowedLoss: number;
  /** Part of disallowedLoss replaced in a tax-advantaged account, so never recovered. */
  permanentlyDisallowed: number;
  /** Everything relevant sits in one taxable account, so selling the whole position avoids the wash sale. */
  fullExitAvoids: boolean;
  recentShares: number; // held shares bought in the window that could replace a loss lot
  lastPurchaseDate: string; // YYYY-MM-DD
  recentAccounts: string[];
  /** First day a loss sale is outside the window, if nothing more is bought. */
  clearDate: string;
}

const dayKey = (d: Date) => d.toISOString().slice(0, 10);

export function addDays(day: string, n: number): string {
  return dayKey(new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS));
}

export function findWashRisks(
  lots: RiskLot[],
  prices: Map<string, number>,
  activities: WashActivity[],
  accounts: WashAccount[],
  dispositions: WashDisposition[],
  today: string
): WashRisk[] {
  const acctById = new Map(accounts.filter((a) => !a.isManaged).map((a) => [a.id, a]));
  const windowStart = addDays(today, -WASH_WINDOW_DAYS);
  const purchaseByLot = new Map(activities.filter((a) => a.type === "PURCHASE" && a.lotId).map((a) => [a.lotId!, a.id]));
  const deferredByLot = new Map(
    detectWashSales(activities, accounts, dispositions).purchases.filter((p) => p.lotId).map((p) => [p.lotId!, p.deferredTotal])
  );

  const byTicker = new Map<string, RiskLot[]>();
  for (const lot of lots) {
    if (!acctById.has(lot.accountId) || lot.quantity <= EPS) continue;
    const t = lot.ticker.toUpperCase();
    byTicker.set(t, [...(byTicker.get(t) ?? []), lot]);
  }

  const risks: WashRisk[] = [];
  for (const [ticker, held] of byTicker) {
    const price = prices.get(ticker);
    if (price == null) continue;
    const inWindow = held.filter((l) => {
      const day = l.acquiredDate && dayKey(l.acquiredDate);
      return day != null && day >= windowStart && day <= today;
    });
    if (inWindow.length === 0) continue;

    const paidGain = (l: RiskLot) => l.quantity * (price - l.costPerShare);
    const taxGain = (l: RiskLot) => paidGain(l) - (deferredByLot.get(l.id) ?? 0);
    const lossLots = held.filter((l) => !acctById.get(l.accountId)!.isTaxAdvantaged && taxGain(l) < -0.005);
    const recent = inWindow.filter((r) => lossLots.some((l) => l.id !== r.id));
    if (recent.length === 0) continue;

    // Sell every loss lot today, one sale per account. detectWashSales adds the
    // deferred losses itself, so the sale carries the paid-basis gain.
    const lossAccountIds = [...new Set(lossLots.map((l) => l.accountId))];
    const saleId = (accountId: string) => `hypothetical:${accountId}`;
    const sales: WashActivity[] = lossAccountIds.map((accountId) => {
      const own = lossLots.filter((l) => l.accountId === accountId);
      return {
        id: saleId(accountId),
        accountId,
        ticker,
        type: "SALE",
        date: new Date(`${today}T00:00:00Z`),
        shares: own.reduce((s, l) => s + l.quantity, 0),
        shortTermGain: own.reduce((s, l) => s + paidGain(l), 0),
        longTermGain: null,
      };
    });
    const saleDispositions: WashDisposition[] = lossLots.map((l) => ({
      saleActivityId: saleId(l.accountId),
      purchaseActivityId: purchaseByLot.get(l.id) ?? null,
      acquiredDate: l.acquiredDate,
      shares: l.quantity,
    }));
    const saleIds = new Set(sales.map((s) => s.id));
    const outcome = detectWashSales([...activities, ...sales], accounts, [...dispositions, ...saleDispositions])
      .sales.filter((s) => saleIds.has(s.saleActivityId));

    const lastPurchaseDate = recent.map((l) => dayKey(l.acquiredDate!)).sort().at(-1)!;
    const recentAccountIds = [...new Set(recent.map((l) => l.accountId))];
    const names = (ids: string[]) => ids.map((id) => acctById.get(id)!.name);
    risks.push({
      ticker,
      name: lossLots[0].name,
      lossShares: lossLots.reduce((s, l) => s + l.quantity, 0),
      unrealizedLoss: round2(-lossLots.reduce((s, l) => s + taxGain(l), 0)),
      lossAccounts: names(lossAccountIds),
      disallowedLoss: round2(outcome.reduce((s, o) => s + (o.wash?.disallowedLoss ?? 0), 0)),
      permanentlyDisallowed: round2(outcome.reduce((s, o) => s + (o.wash?.permanentlyDisallowed ?? 0), 0)),
      fullExitAvoids: new Set([...lossAccountIds, ...recentAccountIds]).size === 1,
      recentShares: recent.reduce((s, l) => s + l.quantity, 0),
      lastPurchaseDate,
      recentAccounts: names(recentAccountIds),
      clearDate: addDays(lastPurchaseDate, WASH_WINDOW_DAYS + 1),
    });
  }
  // Sales that would lose a deduction first, then the keep-some-lots cases.
  return risks.sort((a, b) => b.disallowedLoss - a.disallowedLoss || b.unrealizedLoss - a.unrealizedLoss);
}
