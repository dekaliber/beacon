import type { WithdrawalSummary } from "@/types";

/** Start-year choices, newest first; keeps an already saved year outside the usual range. */
export function startYearOptions(saved: number | null | undefined): number[] {
  const current = new Date().getFullYear();
  const years = Array.from({ length: 31 }, (_, i) => current - i);
  if (saved != null && !years.includes(saved)) years.push(saved);
  return years.sort((a, b) => b - a);
}

/** One line on where the year's target comes from, or null when it's just the configured rate. */
export function targetNote(summary: WithdrawalSummary | null | undefined): string | null {
  if (!summary?.target) return null;
  const { target, year } = summary;
  switch (target.status) {
    case "adjusted":
    case "provisional": {
      if (!target.previous) return null;
      const { rate, inflation } = target.previous;
      const sign = inflation < 0 ? "−" : "+";
      const est = target.status === "provisional" ? " (est.)" : "";
      return `${(rate * 100).toFixed(2)}% in ${year - 1} ${sign} ${(Math.abs(inflation) * 100).toFixed(2)}% TTM inflation${est}`;
    }
    case "before_start": return `No target before ${target.startYear}`;
    case "unavailable": return "No target: inflation data unavailable";
    default: return null;
  }
}
