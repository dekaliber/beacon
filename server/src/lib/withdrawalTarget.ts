// The withdrawal target for a given year.
//
// Classic safe-withdrawal-rate method: the target rate applies once, to the
// starting portfolio, and every later year's dollar amount rises with inflation
// regardless of what the portfolio does. The adjustment for year Y is the change
// in CPI from the November before the start year to the November before Y.
// November rather than December because it's published in mid-December, so the
// year's target is final on January 1.
//
// Rates here are all measured against the fixed starting portfolio, so scaling
// the rate by inflation is the same as scaling the dollars.

export interface WithdrawalTarget {
  /** Target rate for the year, inflation included. Null when there is none to compare against. */
  rate: number | null;
  /** What an inflation-adjusted rate was built from: last year's target and the
   *  inflation applied to it (a fraction). Null when the rate isn't adjusted. */
  previous: { rate: number; inflation: number } | null;
  startYear: number | null;
  /** fixed: no start year, or the start year itself. provisional: last
   *  November's CPI isn't published, so an earlier month stands in for it. */
  status: "fixed" | "adjusted" | "provisional" | "before_start" | "unavailable";
}

type MonthlyCpi = Map<string, number>; // YYYY-MM → index level

/** Inflation multiplier for `year` relative to `startYear`, or null without the data for it. */
export function inflationFactor(
  cpi: MonthlyCpi,
  startYear: number,
  year: number,
): { factor: number; provisional: boolean } | null {
  if (year <= startYear) return { factor: 1, provisional: false };
  const baseMonth = `${startYear - 1}-11`;
  const base = cpi.get(baseMonth);
  if (base == null) return null;
  const wanted = `${year - 1}-11`;
  const exact = cpi.get(wanted);
  if (exact != null) return { factor: exact / base, provisional: false };
  // Not published (yet): use the newest month before it. The base month itself
  // always qualifies, so there is one.
  const latest = [...cpi.keys()].filter((m) => m >= baseMonth && m < wanted).sort().at(-1)!;
  return { factor: cpi.get(latest)! / base, provisional: true };
}

export async function withdrawalTarget(
  settings: { denominator: number | null; rate: number | null; startYear: number | null },
  year: number,
  loadCpi: (fromYear: number) => Promise<MonthlyCpi>,
): Promise<WithdrawalTarget | null> {
  const { denominator, rate, startYear } = settings;
  if (rate == null) return null;
  // Without a fixed starting portfolio there's no starting amount to inflate.
  if (startYear == null || denominator == null) return { rate, previous: null, startYear: null, status: "fixed" };
  if (year < startYear) return { rate: null, previous: null, startYear, status: "before_start" };
  if (year === startYear) return { rate, previous: null, startYear, status: "fixed" };
  const cpi = await loadCpi(startYear - 1);
  const inflation = inflationFactor(cpi, startYear, year);
  const before = inflationFactor(cpi, startYear, year - 1);
  if (!inflation || !before) return { rate: null, previous: null, startYear, status: "unavailable" };
  return {
    rate: rate * inflation.factor,
    previous: { rate: rate * before.factor, inflation: inflation.factor / before.factor - 1 },
    startYear,
    status: inflation.provisional ? "provisional" : "adjusted",
  };
}
