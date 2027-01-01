import { useState } from "react";
import { SectionLabel } from "@/components/Typography";
import { WithdrawalTargetLine, withdrawalChartMax } from "@/components/WithdrawalTargetLine";
import { useCursorTooltip } from "@/hooks/useCursorTooltip";
import { cn, formatCurrency } from "@/lib/utils";
import type { WithdrawalSummary } from "@/types";

interface BarTooltipState {
  month: string;
  total: number;
  rate: number | null;
  x: number;
  y: number;
}

// Twelve monthly bars for one year, with an optional dashed line at the monthly
// amount implied by the target withdrawal rate. Renders no card of its own.
export function MonthlyWithdrawalsChart({
  summary,
  year,
  denominator,
  targetRate,
  plotClassName = "h-[119px]",
}: {
  summary: WithdrawalSummary | null | undefined;
  year: number;
  /** Portfolio value (or fixed amount) that withdrawal rates are measured against */
  denominator: number;
  /** Target for this year, inflation included */
  targetRate: number | null;
  /** Sizes the bars + month labels; the bars scale to whatever height this gives */
  plotClassName?: string;
}) {
  const [tooltip, setTooltip] = useState<BarTooltipState | null>(null);
  const tip = useCursorTooltip(tooltip);

  // Build all 12 months; months without data default to 0.
  const currentMonthKey = new Date().toLocaleDateString("en-CA").slice(0, 7);
  const monthMap = Object.fromEntries(
    (summary?.monthlySummaries ?? []).map((m) => [m.month, m.total])
  );
  const allMonths = Array.from({ length: 12 }, (_, i) => {
    const key = `${year}-${String(i + 1).padStart(2, "0")}`;
    return { month: key, total: monthMap[key] ?? 0, isFuture: key > currentMonthKey };
  });

  // Target monthly withdrawal dollar amount (used to draw the reference line on the chart)
  const targetMonthlyAmount = targetRate != null && denominator > 0 ? (targetRate * denominator) / 12 : null;
  const chartMax = withdrawalChartMax(allMonths.map((m) => m.total), targetMonthlyAmount);

  return (
    <>
      <SectionLabel className="mb-3">Monthly Withdrawals</SectionLabel>

      {/* Bars */}
      <div className={cn("relative flex", plotClassName)}>
        {/* Target withdrawal rate line. The overlay covers just the bar area:
            bottom-[15px] = 10px month label + 5px gap. */}
        {targetMonthlyAmount != null && (
          <div className="absolute inset-x-0 top-0 bottom-[15px] pointer-events-none z-10">
            <WithdrawalTargetLine amount={targetMonthlyAmount} chartMax={chartMax} />
          </div>
        )}
        {allMonths.map((m) => {
          const heightPct = m.total > 0 ? (m.total / chartMax) * 100 : 0;
          const monthLabel = new Date(`${m.month}-01T12:00:00`).toLocaleDateString("en-US", {
            month: "short",
          });
          const rate = !m.isFuture && denominator > 0 ? (m.total * 12) / denominator : null;

          return (
            <div key={m.month} className="h-full flex-1 flex flex-col items-center gap-[5px]">
              {/* Bar area */}
              <div className="w-full flex-1 min-h-0 flex items-end justify-center">
                <div
                  className={`w-[55%] rounded-t-sm transition-colors cursor-default ${
                    m.isFuture ? "bg-secondary" : "bg-primary/50 hover:bg-primary/80"
                  }`}
                  style={{ height: heightPct > 0 ? `${heightPct}%` : m.isFuture ? "3px" : "2px" }}
                  onMouseEnter={(e) =>
                    setTooltip({ month: monthLabel, total: m.total, rate, x: e.clientX, y: e.clientY })
                  }
                  onMouseMove={(e) =>
                    setTooltip((t) => (t ? { ...t, x: e.clientX, y: e.clientY } : null))
                  }
                  onMouseLeave={() => setTooltip(null)}
                />
              </div>
              {/* Month label */}
              <span
                className={`shrink-0 text-10 leading-none text-center w-full ${
                  m.isFuture ? "text-muted-foreground/40" : "text-muted-foreground"
                }`}
              >
                {monthLabel}
              </span>
            </div>
          );
        })}
      </div>

      {/* Hover tooltip (fixed position) */}
      {tooltip && (
        <div
          ref={tip.ref}
          className="fixed z-50 pointer-events-none bg-white border border-border rounded-lg shadow-lg px-3 py-2 text-xs min-w-[150px]"
          style={tip.style}
        >
          <p className="font-semibold mb-1.5">{tooltip.month}</p>
          <div className="space-y-1">
            <div className="flex justify-between gap-4">
              <span className="text-muted-foreground">Withdrawn</span>
              <span className="font-medium">{formatCurrency(tooltip.total)}</span>
            </div>
            {tooltip.rate !== null && (
              <div className="flex justify-between gap-4">
                <span className="text-muted-foreground">Ann. rate</span>
                <span className="font-medium">{`${(tooltip.rate * 100).toFixed(2)}%`}</span>
              </div>
            )}
          </div>
        </div>
      )}
    </>
  );
}
