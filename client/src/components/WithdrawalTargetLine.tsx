const wholeDollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });

/** Top of the y-axis: leaves headroom above whichever is taller, the biggest bar or the target. */
export const withdrawalChartMax = (monthTotals: number[], targetMonthly: number | null) =>
  Math.max(...monthTotals, targetMonthly ?? 0, 1) * 1.25;

/** Dashed target line labeled with its monthly amount. Fills its parent, which must be
 *  positioned and cover exactly the bar area. */
export function WithdrawalTargetLine({ amount, chartMax }: { amount: number; chartMax: number }) {
  return (
    <div className="absolute inset-x-0" style={{ bottom: `${(amount / chartMax) * 100}%` }}>
      <div className="border-t border-dashed border-down opacity-50" />
      <span className="absolute right-0 bottom-full mb-0.5 rounded bg-white/80 px-1 text-10 leading-none font-mono tabular-nums text-down whitespace-nowrap">
        Target {wholeDollars.format(amount)}/mo
      </span>
    </div>
  );
}
