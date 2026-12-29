import { useState } from "react";
import { Link } from "react-router-dom";
import { ShoppingCart, TriangleAlert } from "lucide-react";
import { getRecentPurchases } from "@/api";
import { Card } from "@/components/Card";
import { InfoHint, InfoTooltip } from "@/components/Tooltip";
import { ColumnHeader, SectionLabel, StatValue } from "@/components/Typography";
import { useDemo } from "@/context/DemoContext";
import { useApi } from "@/hooks/useApi";
import { scaleRecentPurchases } from "@/lib/demo";
import { formatQuantity } from "@/lib/priceUtils";
import { cn, formatCurrency, formatDate } from "@/lib/utils";
import type { RecentPurchase, WashRisk } from "@/types";

const COLLAPSED_ROWS = 8;

const SOURCE_TAG = { REINVESTED: "DRIP", ASSIGNED: "Assigned" } as const;

// Shared cell recipes. The account column takes the leftover width and truncates
// (w-full + max-w-0); every other column is as wide as its content.
const TH = "pb-2 pr-3 text-left whitespace-nowrap last:pr-0";
const TD = "py-2 pr-3 whitespace-nowrap text-13 last:pr-0";
const NUM = "text-right font-mono tabular-nums";
const FLEX_COL = "w-full max-w-0 truncate";
const WIDE_ONLY = "hidden md:table-cell";

function listNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

function PurchasesTable({ purchases }: { purchases: RecentPurchase[] }) {
  return (
    <table className="w-full">
      <thead>
        <tr className="border-b border-border">
          <ColumnHeader className={TH}>Date</ColumnHeader>
          <ColumnHeader className={TH}>Ticker</ColumnHeader>
          <ColumnHeader className={TH}>Account</ColumnHeader>
          <ColumnHeader className={cn(TH, "text-right", WIDE_ONLY)}>Shares</ColumnHeader>
          <ColumnHeader className={cn(TH, "text-right", WIDE_ONLY)}>Price</ColumnHeader>
          <ColumnHeader className={cn(TH, "text-right")}>Amount</ColumnHeader>
        </tr>
      </thead>
      <tbody className="divide-y divide-border">
        {purchases.map((p) => (
          <tr key={p.id}>
            <td className={cn(TD, "tabular-nums text-muted-foreground")}>{formatDate(p.date)}</td>
            <td className={cn(TD, "font-medium")}>
              {p.ticker}
              {p.source && (
                <span className="ml-1.5 rounded-full bg-muted px-1.5 py-0.5 text-10 font-semibold text-muted-foreground">
                  {SOURCE_TAG[p.source]}
                </span>
              )}
            </td>
            <td className={cn(TD, FLEX_COL)}>
              <Link to={`/investments/${p.accountId}`} className="hover:underline underline-offset-2">{p.accountName}</Link>
            </td>
            <td className={cn(TD, NUM, WIDE_ONLY)}>{p.shares != null ? formatQuantity(p.shares) : "—"}</td>
            <td className={cn(TD, NUM, WIDE_ONLY)}>{p.pricePerShare != null ? formatCurrency(p.pricePerShare) : "—"}</td>
            <td className={cn(TD, NUM, "font-medium")}>{formatCurrency(p.amount)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** The reasoning behind a row's Disallowed value, shown on hover. */
function RiskExplanation({ risk: r }: { risk: WashRisk }) {
  return (
    <div className="space-y-1.5">
      <p>
        {formatQuantity(r.lossShares)} sh at a loss in {listNames(r.lossAccounts)}. {formatQuantity(r.recentShares)} sh bought in the
        past 30 days in {listNames(r.recentAccounts)}, last on {formatDate(r.lastPurchaseDate)}.
      </p>
      {r.disallowedLoss <= 0 ? (
        <p>Selling all {formatQuantity(r.lossShares)} sh together is fine. Selling one lot and keeping another recent one would be a wash sale.</p>
      ) : (
        <>
          {r.permanentlyDisallowed > 0 && (
            <p>
              {formatCurrency(r.permanentlyDisallowed)} would be lost permanently, because the replacement shares are in a
              tax-advantaged account.
            </p>
          )}
          {r.fullExitAvoids && <p>Selling the entire position avoids the wash sale.</p>}
        </>
      )}
    </div>
  );
}

function RisksTable({ risks }: { risks: WashRisk[] }) {
  return (
    <table className="w-full">
      <thead>
        <tr className="border-b border-border">
          <ColumnHeader className={TH}>Ticker</ColumnHeader>
          <ColumnHeader className={cn(TH, WIDE_ONLY)}>Bought in</ColumnHeader>
          <ColumnHeader className={cn(TH, "text-right")}>Loss</ColumnHeader>
          <ColumnHeader className={cn(TH, "text-right")}>Disallowed</ColumnHeader>
          <ColumnHeader className={cn(TH, "text-right")}>Clear on</ColumnHeader>
        </tr>
      </thead>
      <tbody className="divide-y divide-border">
        {risks.map((r) => (
          <tr key={r.ticker}>
            <td className={cn(TD, "font-medium")}>{r.ticker}</td>
            <td className={cn(TD, FLEX_COL, WIDE_ONLY)}>{listNames(r.recentAccounts)}</td>
            <td className={cn(TD, NUM)}>{formatCurrency(r.unrealizedLoss)}</td>
            <td className={cn(TD, "text-right")}>
              <InfoTooltip content={<RiskExplanation risk={r} />}>
                <span className="cursor-default underline decoration-dotted decoration-muted-foreground/60 underline-offset-4">
                  {r.disallowedLoss > 0 ? (
                    <StatValue className="font-medium text-down">{formatCurrency(r.disallowedLoss)}</StatValue>
                  ) : (
                    <span className="text-muted-foreground">If partial</span>
                  )}
                </span>
              </InfoTooltip>
            </td>
            <td className={cn(TD, "text-right font-medium tabular-nums")}>{formatDate(r.clearDate)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** Purchases from the last 30 days, beside the wash sales they could cause. */
export function RecentPurchasesCard({ className }: { className?: string }) {
  const { data, error } = useApi(() => getRecentPurchases(), []);
  const { isDemoMode, demoFactor } = useDemo();
  const [showAll, setShowAll] = useState(false);

  if (!data && !error) return null;
  const view = data && (isDemoMode ? scaleRecentPurchases(data, demoFactor) : data);
  const purchases = view?.purchases ?? [];
  const risks = view?.washRisks ?? [];
  const hidden = purchases.length - COLLAPSED_ROWS;

  return (
    <Card className={cn("p-6", className)}>
      {!view ? (
        <p className="text-sm text-muted-foreground">Recent purchases couldn't be loaded.</p>
      ) : (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2 lg:gap-0">
          <div className="min-w-0 lg:pr-6">
            <div className="mb-3 flex items-center gap-2">
              <ShoppingCart className="h-4 w-4 text-muted-foreground" />
              <SectionLabel as="span">Recent Purchases</SectionLabel>
            </div>
            {purchases.length === 0 ? (
              <p className="py-2 text-sm text-muted-foreground">No stock, ETF, or mutual fund purchases in the past 30 days.</p>
            ) : (
              <PurchasesTable purchases={showAll ? purchases : purchases.slice(0, COLLAPSED_ROWS)} />
            )}
            {hidden > 0 && (
              <button
                type="button"
                onClick={() => setShowAll((v) => !v)}
                className="mt-2 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
              >
                {showAll ? "Show less" : `Show ${hidden} more`}
              </button>
            )}
          </div>

          <div className="min-w-0 border-t border-border pt-5 lg:border-l lg:border-t-0 lg:pl-6 lg:pt-0">
            <div className="mb-3 flex items-center gap-2">
              <TriangleAlert className="h-4 w-4 text-muted-foreground" />
              <SectionLabel as="span">Potential Wash Sales</SectionLabel>
              <InfoHint>
                Tickers with a lot at a loss in a taxable account and a different lot bought in any self-directed account in the past 30 days.
                Losses use the latest closing price. Disallowed is the part you couldn't deduct if you sold every losing lot now;
                "If partial" means it's only a problem if you keep another recently bought lot. The clear date assumes you don't buy more before it, or within 30 days after
                selling; that includes reinvested dividends. Only the same ticker is matched, and managed accounts aren't checked.
              </InfoHint>
            </div>
            {risks.length === 0 ? (
              <p className="py-2 text-sm text-muted-foreground">No taxable losses are at risk from recent purchases.</p>
            ) : (
              <RisksTable risks={risks} />
            )}
          </div>
        </div>
      )}
    </Card>
  );
}
