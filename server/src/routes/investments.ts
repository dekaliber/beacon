import { Router } from "express";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { prisma } from "../db/client.js";
import { getMetadata as getTiingoMeta, getDividendScanResult } from "../services/tiingo.js";
import { recheckManagedPendingDividends } from "../services/dividendShares.js";
import { searchCoins, getMarketChart, getDailySnapshot } from "../services/coingecko.js";
import { fetchYahooSettledClose, fetchYahooHistory, fetchYahooClosingPrice, fetchYahooMeta } from "../services/yahoo.js";
import { deactivateIfOrphaned, openHoldingWhere } from "./instruments.js";
import { isTradingDay, etDateParts } from "../lib/marketHolidays.js";
import { getUserId } from "../middleware/auth.js";
import { parseLocalDate } from "../lib/localDate.js";
import { detectWashSales, WASH_WINDOW_DAYS } from "../lib/washSales.js";
import { addDays, findWashRisks } from "../lib/washRisk.js";
import { purchaseIdsForLots, recordSaleLotDispositions } from "../lib/saleLotDispositions.js";
import { defaultDepositAccountId } from "../lib/incomeDeposit.js";
import { saleCategoryId } from "../lib/incomeTax.js";
import { clientDayOr, recordCashBalance, recordManualValuation } from "../lib/cashHistory.js";

export const investmentRoutes = Router();

// Yahoo helpers (fetchYahooSettledClose / fetchYahooHistory / fetchYahooClosingPrice /
// fetchYahooMeta) live in ../services/yahoo.js and are imported above.

// ── Helpers: trading-day calculations (Eastern time) ────────────────────────

// Returns the most recent Monday–Friday in Eastern time, with no regard for
// whether prices are available yet. Used for gap-fill staleness checks.
function lastWeekday(): Date {
  const now = new Date();
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(now);
  const get = (t: string) => parseInt(parts.find((p) => p.type === t)!.value);
  const d = new Date(Date.UTC(get("year"), get("month") - 1, get("day")));
  const dow = d.getUTCDay();
  const skip = dow === 0 ? 2 : dow === 6 ? 1 : 0;
  return new Date(d.getTime() - skip * 86400000);
}

// ── Stable-NAV instruments ──────────────────────────────────────────────────
// Money market funds hold a $1.00 share price by construction, so there is no
// price movement to track. Providers quote them unreliably — Yahoo has returned
// both a weekend and a 2019 timestamp for VUSXX — and a bad quote date is worse
// than no quote, since it becomes evidence of a trading session that never
// happened. These are pinned to their stored price rather than re-fetched.
//
// Recognised by ticker as well as by priceSource "FIXED". priceSource lives in
// the database, and local data is replaced wholesale by prod syncs, so a tag set
// there survives only until the next sync and never reaches other environments.
// This list is the half that travels with the code.
const STABLE_NAV_TICKERS = new Set([
  "VUSXX", // Vanguard Treasury Money Market
  "VMFXX", // Vanguard Federal Money Market
  "VMRXX", // Vanguard Cash Reserves Federal Money Market
  "SPAXX", // Fidelity Government Money Market
  "SPRXX", // Fidelity Money Market
  "FDRXX", // Fidelity Government Cash Reserves
  "SWVXX", // Schwab Value Advantage Money
  "SNVXX", // Schwab Government Money
  "SNSXX", // Schwab Treasury Obligations Money
]);

// A ticker is pinned once we already hold a price for it. The "already hold"
// part matters: a stable-NAV holding that has never been priced still needs one
// real fetch to create its row, or it would never get a price at all.
export function isPinnedPrice(ticker: string, priceSource: string): boolean {
  return priceSource === "FIXED" || STABLE_NAV_TICKERS.has(ticker);
}

// UTC-midnight marker for the ET calendar day containing `utcMs`, matching how
// TickerPriceHistory.date is stored.
function etDayStartMs(utcMs: number): number {
  const { year, month, day } = etDateParts(utcMs);
  return Date.UTC(year, month - 1, day);
}

// ── The one writer for TickerPriceHistory ───────────────────────────────────
// Every row in that table goes through here.
//
// The table is what the 1-day change measures against, so a row dated on a day
// that was never a session is worse than a missing row: it becomes evidence of a
// session that did not happen, and silently moves the baseline for every holding
// at once. Three callers write to it — the price refresh, the gap-fill, and the
// range backfill — and each one had this same rule patched into it separately
// after getting it wrong in its own way. It lives here now, and nowhere else.
//
// `mode` is the callers' only genuine difference: "fill" adds what is missing and
// leaves existing rows alone, "overwrite" replaces them. Returns rows written —
// for "fill" that is rows actually inserted, duplicates having been skipped.
type HistoryPoint = { date: Date; closePrice: number };

export async function writeTickerHistory(
  ticker: string,
  points: HistoryPoint[],
  opts: { isCrypto: boolean; mode: "fill" | "overwrite" },
): Promise<number> {
  if (points.length === 0) return 0;

  // The newest date that can legitimately be written. Equities settle at the
  // exchange close, so nothing past the last settled session — that is what keeps
  // a mid-session quote from being stored as a close. Crypto trades straight
  // through and has no close, so its own ET day is fair game.
  const ceiling = opts.isCrypto
    ? new Date(etDayStartMs(Date.now()))
    : effectiveLastTradingDay();

  const valid = points.filter((p) => {
    if (p.date > ceiling) return false;
    // A weekend date can still slip under the ceiling when writing history for a
    // past range, so it is checked separately. Crypto is exempt: it does trade.
    if (opts.isCrypto) return true;
    const dow = p.date.getUTCDay();
    return dow !== 0 && dow !== 6;
  });

  if (valid.length !== points.length) {
    console.warn(
      `[history] ${ticker}: dropped ${points.length - valid.length} row(s) dated outside a settled session`,
    );
  }
  if (valid.length === 0) return 0;

  if (opts.mode === "fill") {
    const result = await prisma.tickerPriceHistory.createMany({
      data: valid.map((p) => ({ ticker, date: p.date, closePrice: p.closePrice })),
      skipDuplicates: true,
    });
    return result.count;
  }

  for (const p of valid) {
    await prisma.tickerPriceHistory.upsert({
      where: { ticker_date: { ticker, date: p.date } },
      create: { ticker, date: p.date, closePrice: p.closePrice },
      update: { closePrice: p.closePrice },
    });
  }
  return valid.length;
}

// ── Observed exchange calendar ───────────────────────────────────────────────
// Derives which dates were trading sessions from the history rows we hold, so
// market holidays need no hardcoded list. A date is only believed when it looks
// like a real session, because one bad row otherwise redefines "the previous
// session" for every holding — and, on a pinned ticker, gets synthesized back
// into history on the next run, which makes it self-perpetuating.
//
// Providers do hand back junk timestamps: a money market fund has reported both
// a weekend and a 2019 date for its quote.
function deriveSessionDays(
  rows: Array<{ ticker: string; date: Date }>,
  isCryptoTicker: (ticker: string) => boolean,
  equityTickerCount: number,
): Set<number> {
  const counts = new Map<number, number>();
  for (const r of rows) {
    // Crypto trades every calendar day, so it can't define the exchange calendar.
    if (isCryptoTicker(r.ticker)) continue;
    const ms = r.date.getTime();
    counts.set(ms, (counts.get(ms) ?? 0) + 1);
  }

  const days = new Set<number>();
  for (const [ms, count] of counts) {
    // US equity sessions are never on a weekend.
    const dow = new Date(ms).getUTCDay();
    if (dow === 0 || dow === 6) continue;
    // A weekday only one ticker has a close for is a stray row, not a session —
    // a genuinely missed session leaves a hole in *many* tickers at once, which
    // must still be caught rather than hidden.
    if (count < 2 && equityTickerCount > 1) continue;
    days.add(ms);
  }
  return days;
}

// Returns the most recent trading day whose prices are considered finalized.
// Mutual fund NAVs and EOD prices settle by 8 PM ET, so before that cutoff
// we use the previous trading day's close, not today's.
//
// Examples (Eastern time):
//   Mon 3/23  6:30 PM → prices not yet settled → last finalized day = Fri 3/20
//   Mon 3/23  9:00 PM → prices settled         → last finalized day = Mon 3/23
//   Tue 3/24  3:30 AM → prices not yet settled → last finalized day = Mon 3/23
export function effectiveLastTradingDay(): Date {
  const now = new Date();
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    // hourCycle, not hour12: false. Under hour12: false, Node 20's ICU — what
    // production runs — renders midnight as "24", which reads as past the 8 PM
    // cutoff. For the hour after every midnight ET that declared a session that
    // had not yet opened to be settled, and a refresh in that window stored the
    // previous day's close under today's date. Node 24 renders "00", so it never
    // reproduced locally.
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23",
  }).formatToParts(now);
  const get = (t: string) => parseInt(parts.find((p) => p.type === t)!.value);
  // Before 8 PM ET the current day's prices haven't settled — step back one day.
  // The modulo is belt-and-braces against any runtime that still emits "24".
  const etHour = get("hour") % 24;
  let d = new Date(Date.UTC(get("year"), get("month") - 1, etHour < 20 ? get("day") - 1 : get("day")));
  // Walk back to an actual session — weekends *and* NYSE holidays. Skipping only
  // weekends let a holiday count as settled after 8 PM, which opened the history
  // writer's ceiling to a row dated on a day the market never traded.
  //
  // `d` is a UTC-midnight day marker, which in ET is still the evening before, so
  // probe at noon UTC to have the calendar look at the intended ET day.
  for (let i = 0; i < 10 && !isTradingDay(d.getTime() + 12 * 60 * 60 * 1000); i++) {
    d = new Date(d.getTime() - 24 * 60 * 60 * 1000);
  }
  return d;
}

// 4 PM ET on the last settled session: effectiveLastTradingDay() stepped back
// over market holidays, since it only knows about weekends. This is the instant
// every Yahoo-priced holding's current price is dated to.
function lastSettledSessionClose(): Date {
  const HALF_DAY_MS = 12 * 60 * 60 * 1000;
  // UTC noon is morning in ET, so it falls on the same ET calendar day.
  let noon = effectiveLastTradingDay().getTime() + HALF_DAY_MS;
  while (!isTradingDay(noon)) noon -= 2 * HALF_DAY_MS;
  return etWallClock(new Date(noon), "16:00");
}

// ── Helper: lazy gap-fill for TickerPriceHistory ────────────────────────────
// Fills any missing closing-price history up to (but NOT including) today's ET
// date. Today's data point is always owned by refreshPrices, which writes to
// both TickerPrice and TickerPriceHistory once closing prices have settled
// (after 8 PM ET). This ensures we never accidentally store a mid-day quote
// as a historical closing price.

// `ceilingByTicker` stops a ticker being filled past the day its prices stop
// mattering. A position that was sold is still charted for the window it was
// held, so its history has to reach the sale — but nothing reads a price dated
// after it, because the reconstructed quantity is zero from then on. Without a
// bound those tickers get topped up to the present forever, one request each,
// every time the account's chart is opened.
async function fillPriceGaps(
  tickers: string[],
  coinGeckoIdByTicker: Map<string, string> = new Map(),
  ceilingByTicker: Map<string, Date> = new Map(),
): Promise<number> {
  if (tickers.length === 0) return 0;

  // Only fill up to the last finalized trading day (8 PM ET cutoff). Before
  // that cutoff effectiveLastTradingDay() returns the previous trading day,
  // so we naturally never write a row for a day whose prices haven't settled.
  const targetDay = effectiveLastTradingDay();

  // Crypto trades every calendar day, so its ceiling is today rather than the
  // last exchange session — clamping it to the session cutoff would leave
  // permanent weekend holes, and crypto measures its 1-day change against the
  // previous calendar day.
  //
  // Today is safe to include because the crypto series only carries 00:00 UTC
  // snapshots: an ET day's point does not exist until 8 PM ET that day, so there
  // is no partial-day value to write early.
  const cryptoLastDay = new Date(etDayStartMs(Date.now()));

  // The last day worth filling for one ticker: whichever cutoff its asset class
  // settles on, pulled back to its own ceiling when it has one.
  const ceilingFor = (ticker: string): Date => {
    const base = coinGeckoIdByTicker.has(ticker) ? cryptoLastDay : targetDay;
    const own = ceilingByTicker.get(ticker);
    return own && own < base ? own : base;
  };

  // Check the latest history date per ticker individually — a single cross-ticker
  // max would cause tickers with stale history to be silently skipped if any other
  // ticker is already current (e.g. a mutual fund whose NAV lags by a day).
  const latestRows = await prisma.tickerPriceHistory.findMany({
    where: { ticker: { in: tickers } },
    orderBy: { date: "desc" },
    distinct: ["ticker"],
    select: { ticker: true, date: true },
  });
  const latestByTicker = new Map(latestRows.map((r) => [r.ticker, r.date]));

  // A refresh run only ever writes the current day, so a session that passed with
  // the app closed leaves an *interior* hole — one a latest-date check alone can
  // never see, because the following day's row makes the ticker look current.
  // Detect those by comparing each ticker against the sessions its peers recorded.
  const holeWindowStart = new Date(targetDay.getTime() - 10 * 24 * 60 * 60 * 1000);
  const recentRows = await prisma.tickerPriceHistory.findMany({
    where: { ticker: { in: tickers }, date: { gte: holeWindowStart } },
    select: { ticker: true, date: true },
  });
  const daysByTicker = new Map<string, Set<number>>();
  for (const r of recentRows) {
    let days = daysByTicker.get(r.ticker);
    if (!days) {
      days = new Set();
      daysByTicker.set(r.ticker, days);
    }
    days.add(r.date.getTime());
  }
  const sessionDays = deriveSessionDays(
    recentRows,
    (t) => coinGeckoIdByTicker.has(t),
    tickers.filter((t) => !coinGeckoIdByTicker.has(t)).length,
  );

  // Tickers priced via Tiingo (money market funds). Their history is maintained
  // by the refresh path's Tiingo branch, so chasing gaps here would only spend a
  // Yahoo request to learn nothing.
  const tiingoRows = await prisma.tickerPrice.findMany({
    where: { ticker: { in: tickers }, priceSource: "TIINGO" },
    select: { ticker: true },
  });
  const tiingoTickers = new Set(tiingoRows.map((r) => r.ticker));

  // Stable-NAV instruments, pinned at their stored price. Yahoo does carry them,
  // but returns a null close on some sessions, which leaves permanent holes that
  // no amount of refetching fills. Their price is a constant by construction, so
  // synthesize the missing sessions from the exchange calendar instead.
  const pinnedRows = await prisma.tickerPrice.findMany({
    where: { ticker: { in: tickers } },
    select: { ticker: true, price: true, priceSource: true },
  });
  const fixedPrices = new Map(
    pinnedRows
      .filter((r) => isPinnedPrice(r.ticker, r.priceSource))
      .map((r) => [r.ticker, parseFloat(r.price.toString())]),
  );

  // Earliest session this ticker is missing but its peers have. Only dates after
  // the ticker's own first row count — anything earlier predates our coverage of it.
  const earliestHole = (ticker: string): number | null => {
    if (tiingoTickers.has(ticker)) return null;
    const ceilingMs = ceilingFor(ticker).getTime();
    if (coinGeckoIdByTicker.has(ticker)) {
      // Crypto trades every calendar day, so its holes are measured day by day
      // rather than against the exchange calendar. This matters because
      // refreshCryptoSnapshots writes the current snapshot day directly: a day
      // nobody refreshed on (say, Sunday) then sits *behind* the newest row, and
      // filling only forward from that row never reaches it. That left Sunday
      // empty, gave Monday's crypto no previous day, and blanked the 1-day change.
      const days = daysByTicker.get(ticker);
      if (!days || days.size === 0) return null;
      const DAY = 24 * 60 * 60 * 1000;
      for (let ms = Math.min(...days) + DAY; ms <= ceilingMs; ms += DAY) {
        if (!days.has(ms)) return ms;
      }
      return null;
    }
    if (fixedPrices.has(ticker)) {
      // Any missing session counts, including the newest one.
      const days = daysByTicker.get(ticker);
      if (!days) return null;
      const missing = [...sessionDays].filter((ms) => ms <= ceilingMs && !days.has(ms));
      return missing.length > 0 ? Math.min(...missing) : null;
    }
    const days = daysByTicker.get(ticker);
    if (!days || days.size === 0) return null;
    const ownStart = Math.min(...days);
    const holes = [...sessionDays].filter(
      (ms) => ms > ownStart && ms <= ceilingMs && !days.has(ms),
    );
    return holes.length > 0 ? Math.min(...holes) : null;
  };

  let totalInserted = 0;
  for (const ticker of tickers) {
    const latest = latestByTicker.get(ticker);
    const hole = earliestHole(ticker);
    const ceiling = ceilingFor(ticker);
    // Already current through this ticker's last useful day, with no gaps behind it
    if (hole == null && latest && latest >= ceiling) continue;

    const coinGeckoId = coinGeckoIdByTicker.get(ticker);
    let points: Array<{ date: Date; closePrice: number }> = [];

    const pinned = fixedPrices.get(ticker);
    if (pinned != null) {
      // Fill every session the ticker is missing at its pinned price — no request.
      const days = daysByTicker.get(ticker) ?? new Set<number>();
      points = [...sessionDays]
        .filter((ms) => ms <= ceiling.getTime() && !days.has(ms))
        .map((ms) => ({ date: new Date(ms), closePrice: pinned }));
    } else if (coinGeckoId) {
      // Crypto: use CoinGecko market chart. Start at the earliest hole when there
      // is one, so a day stranded behind the newest row is filled too; otherwise
      // pick up after the newest row. `ceiling` is crypto's own cutoff (today's ET
      // day), not the exchange session.
      const DAY = 24 * 60 * 60 * 1000;
      const fromMs = hole != null
        ? hole
        : latest
          ? latest.getTime() + DAY
          : Date.now() - 90 * DAY;
      // The market chart counts back from now, so ask for enough days to reach fromMs.
      const days = Math.ceil((Date.now() - fromMs) / DAY) + 2;
      const allPoints = await getMarketChart(coinGeckoId, Math.min(days, 365));
      points = allPoints.filter((p) => p.date.getTime() >= fromMs && p.date <= ceiling);
      await new Promise((r) => setTimeout(r, 200)); // be polite to CoinGecko
    } else {
      // Stocks/ETFs/funds: use Yahoo Finance. Start at the hole when there is one
      // so the refetch covers it as well as anything missing off the end. The
      // upper bound is the day after the ceiling: Yahoo's period2 is exclusive,
      // and a partial candle for an in-progress session must stay out.
      const fromDate = hole != null
        ? new Date(hole)
        : latest
          ? new Date(latest.getTime() + 24 * 60 * 60 * 1000)
          : new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
      const fetchToDate = new Date(ceiling.getTime() + 24 * 60 * 60 * 1000);
      if (fromDate >= fetchToDate) continue;
      points = await fetchYahooHistory(ticker, fromDate, fetchToDate);
      await new Promise((r) => setTimeout(r, 150));
    }

    // The ceiling also bounds what gets written, in case a provider returns more
    // than the window asked for.
    points = points.filter((p) => p.date <= ceiling);

    totalInserted += await writeTickerHistory(ticker, points, {
      isCrypto: coinGeckoId != null,
      mode: "fill",
    });
  }
  return totalInserted;
}

// ── Helper: compute calculated fields for a holding ────────────────────────
// Lots with a null acquiredDate are treated as managed (robo-advisor) lots:
// quantity and cost are still accumulated, but they are excluded from the
// short/long-term unrealized gain split (since holding period is unknown).

function computeHoldingFields(
  lots: { quantity: any; costPerShare: any; acquiredDate: Date | null }[],
  currentPrice: number | null
) {
  const now = new Date();
  const oneYearAgo = new Date(now.getFullYear() - 1, now.getMonth(), now.getDate());

  let totalQuantity = 0;
  let totalCost = 0;
  let shortTermGain = 0;
  let longTermGain = 0;

  for (const lot of lots) {
    const qty = parseFloat(lot.quantity.toString());
    const cps = parseFloat(lot.costPerShare.toString());
    totalQuantity += qty;
    totalCost += qty * cps;

    if (currentPrice != null && lot.acquiredDate != null) {
      const gain = (currentPrice - cps) * qty;
      if (lot.acquiredDate > oneYearAgo) {
        shortTermGain += gain;
      } else {
        longTermGain += gain;
      }
    }
  }

  const marketValue = currentPrice != null ? totalQuantity * currentPrice : null;
  const totalGain = marketValue != null ? marketValue - totalCost : null;
  const totalGainPct = totalCost > 0 && totalGain != null ? (totalGain / totalCost) * 100 : null;

  // A holding is "managed" when all of its lots have no acquired date
  const isManaged = lots.length > 0 && lots.every((l) => l.acquiredDate == null);

  return { totalQuantity, totalCost, marketValue, totalGain, totalGainPct, shortTermGain, longTermGain, isManaged };
}

// ── GET /api/investments/allocation ─────────────────────────────────────────
// Computes actual vs. target asset allocation across all investment accounts.
//
// Display-level logic: for each top-level asset class, if any children have
// directly-set targets we show those children individually; otherwise we show
// the parent as a single unit. Children with NO target (when siblings have
// targets) and classes with no target at any level are treated as unclassified.
//
// Holdings are weighted through InstrumentAssetClassWeight. A portion of a
// holding's value that maps to a class with no display unit is added to the
// unclassified bucket.

investmentRoutes.get("/allocation", async (req, res) => {
  try {
    const userId = getUserId(req);
    // 1. Asset class hierarchy with targets ──────────────────────────────────
    const topLevelClasses = await prisma.assetClass.findMany({
      where: { parentId: null, OR: [{ userId: null }, { userId }] },
      include: {
        targets: { where: { userId } },
        children: {
          where: { OR: [{ userId: null }, { userId }] },
          include: { targets: { where: { userId } } },
          orderBy: { displayOrder: "asc" },
        },
      },
      orderBy: { displayOrder: "asc" },
    });

    // 2. Build display-unit map ───────────────────────────────────────────────
    // displayUnitOrder preserves the render sequence.
    // classToDisplayUnit maps every known assetClassId → its display-unit id
    // (or "UNCLASSIFIED" when it has no target home).
    // duToTopLevelId maps each display-unit back to its top-level ancestor,
    // used to aggregate values for the overview stacked bars.
    type DisplayUnit = { id: string; name: string; color: string | null; targetPct: number | null };
    const displayUnitOrder: string[] = [];
    const displayUnitInfo = new Map<string, DisplayUnit>();
    const classToDisplayUnit = new Map<string, string>(); // assetClassId → duId | "UNCLASSIFIED"
    const duToTopLevelId = new Map<string, string>();     // duId → top-level assetClassId

    for (const top of topLevelClasses) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const children = (top as any).children ?? [];
      const topTarget = (top as any).targets?.[0] ?? null;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const childrenWithTarget = children.filter((c: any) => c.targets?.[0] != null);

      if (childrenWithTarget.length > 0) {
        // Show each child that has a target as its own display unit.
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        for (const child of childrenWithTarget as any[]) {
          const duId = child.id;
          displayUnitOrder.push(duId);
          displayUnitInfo.set(duId, {
            id: duId,
            name: child.name,
            color: child.color ?? top.color,
            targetPct: parseFloat(child.targets[0].targetPct.toString()),
          });
          classToDisplayUnit.set(child.id, duId);
          duToTopLevelId.set(duId, top.id);
        }
        // Children without a target, and the parent itself, are unclassified.
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        for (const child of children.filter((c: any) => c.targets?.[0] == null)) {
          classToDisplayUnit.set(child.id, "UNCLASSIFIED");
        }
        classToDisplayUnit.set(top.id, "UNCLASSIFIED");
      } else if (topTarget) {
        // No children with targets → show the parent as the display unit.
        const duId = top.id;
        displayUnitOrder.push(duId);
        displayUnitInfo.set(duId, {
          id: duId,
          name: top.name,
          color: top.color,
          targetPct: parseFloat(topTarget.targetPct.toString()),
        });
        classToDisplayUnit.set(top.id, duId);
        for (const child of children) {
          classToDisplayUnit.set(child.id, duId);
        }
        duToTopLevelId.set(duId, top.id);
      } else {
        // No target anywhere in this branch — everything here is unclassified.
        classToDisplayUnit.set(top.id, "UNCLASSIFIED");
        for (const child of children) {
          classToDisplayUnit.set(child.id, "UNCLASSIFIED");
        }
      }
    }

    // 3. Fetch all investment holdings ───────────────────────────────────────
    const filter = req.query.filter as string | undefined;
    const taxFilter =
      filter === "taxable" ? false :
      filter === "tax-advantaged" ? true :
      undefined; // "all" or omitted → no filter

    const investmentAccounts = await prisma.account.findMany({
      where: {
        type: "INVESTMENT",
        isActive: true,
        userId,
        ...(taxFilter !== undefined && { isTaxAdvantaged: taxFilter }),
      },
      select: { id: true, cashBalance: true },
    });
    const accountIds = investmentAccounts.map((a) => a.id);

    const holdings = await prisma.investmentHolding.findMany({
      where: { accountId: { in: accountIds }, ...openHoldingWhere },
      include: {
        lots: { select: { quantity: true } },
        instrument: {
          include: {
            weights: { select: { assetClassId: true, weight: true } },
          },
        },
      },
    });

    const manualInvestments = await prisma.manualInvestment.findMany({
      where: { accountId: { in: accountIds } },
      include: {
        instrument: {
          include: {
            weights: { select: { assetClassId: true, weight: true } },
          },
        },
      },
    });

    // Fetch prices for all tickers in one query (same pattern as /accounts route).
    const allTickers = [...new Set(holdings.map((h) => h.ticker))];
    const cachedPrices = await prisma.tickerPrice.findMany({
      where: { ticker: { in: allTickers } },
      select: { ticker: true, price: true },
    });
    const priceMap = new Map(cachedPrices.map((p) => [p.ticker, parseFloat(p.price.toString())]));

    // 4. Accumulate values per display unit ──────────────────────────────────
    const duValues = new Map<string, number>(); // duId → $
    let unclassifiedValue = 0;
    let totalValue = 0;

    const creditWeight = (marketValue: number, weights: { assetClassId: string; weight: any }[]) => {
      if (weights.length === 0) {
        unclassifiedValue += marketValue;
        return;
      }
      let credited = 0;
      for (const w of weights) {
        const pct = parseFloat(w.weight.toString()) / 100;
        const portion = marketValue * pct;
        const duId = classToDisplayUnit.get(w.assetClassId);
        if (duId && duId !== "UNCLASSIFIED" && displayUnitInfo.has(duId)) {
          duValues.set(duId, (duValues.get(duId) ?? 0) + portion);
          credited += portion;
        }
        // Portions mapping to no display unit fall through to unclassified below.
      }
      unclassifiedValue += marketValue - credited;
    };

    for (const holding of holdings) {
      const price = priceMap.get(holding.ticker) ?? null;
      if (price == null) continue;

      const qty = holding.lots.reduce(
        (s, l) => s + parseFloat(l.quantity.toString()),
        0
      );
      const mv = qty * price;
      if (mv <= 0) continue;

      totalValue += mv;
      creditWeight(mv, holding.instrument?.weights ?? []);
    }

    for (const mi of manualInvestments) {
      const mv = parseFloat(mi.marketValue.toString());
      if (mv <= 0) continue;

      totalValue += mv;
      creditWeight(mv, mi.instrument?.weights ?? []);
    }

    // Credit settlement cash balances — look for a display unit named "Cash" (case-insensitive);
    // if found, the cash counts toward it; otherwise it falls into unclassified.
    const cashDuId = [...displayUnitInfo.entries()]
      .find(([, du]) => du.name.toLowerCase() === "cash")?.[0];
    for (const acct of investmentAccounts) {
      if (acct.cashBalance == null) continue;
      const cb = parseFloat(acct.cashBalance.toString());
      if (cb <= 0) continue;
      totalValue += cb;
      if (cashDuId) {
        duValues.set(cashDuId, (duValues.get(cashDuId) ?? 0) + cb);
      } else {
        unclassifiedValue += cb;
      }
    }

    // Banking (checking/savings) balances are intentionally excluded here — they
    // count toward overall net worth on the Dashboard, not the Investments page.
    // This keeps allocation focused on investments and their settlement cash.

    // 5. Build ordered response ───────────────────────────────────────────────
    // actualPct is computed relative to classifiedValue so that unclassified
    // holdings are excluded from the denominator, making target vs. actual
    // percentages directly comparable on the same 100% base.
    const classifiedValue = totalValue - unclassifiedValue;

    const items = displayUnitOrder.map((duId) => {
      const du = displayUnitInfo.get(duId)!;
      const actualValue = duValues.get(duId) ?? 0;
      return {
        id: du.id,
        name: du.name,
        color: du.color,
        targetPct: du.targetPct,
        actualPct: classifiedValue > 0 ? (actualValue / classifiedValue) * 100 : 0,
        actualValue,
      };
    });

    // Top-level rollup for the overview stacked bars.
    // Each top-level class aggregates the actual values of all its display units,
    // and derives its effective target from child targets (when set) or its own.
    const topLevelActualValues = new Map<string, number>();
    for (const [duId, value] of duValues) {
      const topId = duToTopLevelId.get(duId);
      if (topId) topLevelActualValues.set(topId, (topLevelActualValues.get(topId) ?? 0) + value);
    }

    const topLevelIdsWithDus = new Set(duToTopLevelId.values());
    const topLevelItems = topLevelClasses
      .filter((top) => topLevelIdsWithDus.has(top.id))
      .map((top) => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const children = (top as any).children ?? [];
        const topTarget = (top as any).targets?.[0] ?? null;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const childrenWithTarget = children.filter((c: any) => c.targets?.[0] != null);
        const effectiveTargetPct = childrenWithTarget.length > 0
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          ? childrenWithTarget.reduce((sum: number, c: any) => sum + parseFloat(c.targets[0].targetPct.toString()), 0)
          : topTarget ? parseFloat(topTarget.targetPct.toString()) : null;
        const actualValue = topLevelActualValues.get(top.id) ?? 0;
        return {
          id: top.id,
          name: top.name,
          color: top.color,
          targetPct: effectiveTargetPct,
          actualPct: classifiedValue > 0 ? (actualValue / classifiedValue) * 100 : 0,
          actualValue,
        };
      })
      .filter((top) => top.targetPct != null || top.actualValue > 0);

    res.json({
      items,
      topLevelItems,
      unclassifiedValue,
      unclassifiedPct: totalValue > 0 ? (unclassifiedValue / totalValue) * 100 : 0,
      totalValue,
      classifiedValue,
      hasAnyTargets: displayUnitInfo.size > 0,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: { message: "Failed to compute allocation" } });
  }
});

// ── GET /api/investments/accounts ──────────────────────────────────────────
// Returns INVESTMENT, CHECKING, SAVINGS accounts with portfolio summaries

investmentRoutes.get("/accounts", async (req, res) => {
  try {
    const userId = getUserId(req);
    // Find all asset class ids whose name is "Cash" (case-insensitive) so we can
    // identify cash-classified holdings via their instrument weights.
    const cashAssetClasses = await prisma.assetClass.findMany({
      where: { name: { equals: "Cash", mode: "insensitive" } },
      select: { id: true },
    });
    const cashAssetClassIds = new Set(cashAssetClasses.map((c) => c.id));

    const accounts = await prisma.account.findMany({
      where: {
        isActive: true,
        isHidden: false,
        type: { in: ["INVESTMENT", "CHECKING", "SAVINGS"] },
        userId,
      },
      include: {
        holdings: {
          where: openHoldingWhere,
          include: {
            lots: true,
            instrument: {
              include: {
                weights: { select: { assetClassId: true, weight: true } },
              },
            },
          },
        },
        manualInvestments: {
          include: {
            instrument: {
              include: {
                weights: { select: { assetClassId: true, weight: true } },
              },
            },
          },
        },
      },
      orderBy: { name: "asc" },
    });

    // Gather unique tickers to fetch prices
    const allTickers = [...new Set(
      accounts.flatMap((a) => a.holdings.map((h) => h.ticker))
    )];
    const heldTickers = new Set(allTickers);

    // Trades from the last week. A buy or sale inside the span the 1-day change
    // covers moves the position mid-span, and a position sold out entirely is no
    // longer among the holdings at all. Without these, sold shares vanish from
    // the change and bought ones are measured from a close they weren't held at.
    // Self-directed accounts record trades as activities; managed ones as QFX rows.
    const tradeWindowStart = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    const selfDirectedIds = accounts.filter((a) => a.type === "INVESTMENT" && !a.isManaged).map((a) => a.id);
    const managedIds = accounts.filter((a) => a.type === "INVESTMENT" && a.isManaged).map((a) => a.id);
    const [tradeActivities, qfxTrades, assignmentBuys] = await Promise.all([
      prisma.investmentActivity.findMany({
        where: {
          accountId: { in: selfDirectedIds },
          type: { in: ["PURCHASE", "SALE"] },
          shares: { not: null },
          date: { gte: tradeWindowStart },
        },
        select: { accountId: true, ticker: true, type: true, date: true, shares: true, amount: true, fees: true },
      }),
      prisma.qfxTransaction.findMany({
        where: { accountId: { in: managedIds }, date: { gte: tradeWindowStart } },
        select: { accountId: true, ticker: true, type: true, date: true, shares: true, total: true },
      }),
      // Shares assigned from a put are bought at the strike; the lot's PURCHASE
      // amount carries the premium-adjusted basis instead, which isn't cash paid.
      prisma.pendingBuy.findMany({
        where: { accountId: { in: selfDirectedIds }, status: "CONFIRMED", acquiredDate: { gte: tradeWindowStart } },
        select: { accountId: true, ticker: true, acquiredDate: true, quantity: true, optionsPosition: { select: { strikePrice: true } } },
      }),
    ]);
    // Trade dates are bare calendar days stored at varying instants; their UTC
    // date component is the day, as UTC midnight to match TickerPriceHistory.
    const tradeDayMs = (d: Date): number => Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
    const num = (v: { toString(): string } | null): number => (v == null ? 0 : parseFloat(v.toString()));
    const strikeOf = new Map<string, number>();
    for (const b of assignmentBuys) {
      strikeOf.set(`${b.accountId}|${b.ticker}|${tradeDayMs(b.acquiredDate)}|${num(b.quantity)}`, num(b.optionsPosition.strikePrice));
    }
    // shares: + bought, − sold. cash: paid for a buy, received (net of fees) for a sale.
    type Trade = { day: number; shares: number; cash: number };
    const tradesByAccount = new Map<string, Map<string, Trade[]>>();
    const addTrade = (accountId: string, ticker: string, t: Trade) => {
      const byTicker = tradesByAccount.get(accountId) ?? tradesByAccount.set(accountId, new Map()).get(accountId)!;
      (byTicker.get(ticker) ?? byTicker.set(ticker, []).get(ticker)!).push(t);
    };
    for (const a of tradeActivities) {
      const day = tradeDayMs(a.date);
      const shares = num(a.shares);
      if (a.type === "PURCHASE") {
        const strike = strikeOf.get(`${a.accountId}|${a.ticker}|${day}|${shares}`);
        addTrade(a.accountId, a.ticker, { day, shares, cash: strike != null ? strike * shares : num(a.amount) });
      } else {
        addTrade(a.accountId, a.ticker, { day, shares: -shares, cash: num(a.amount) - num(a.fees) });
      }
    }
    for (const q of qfxTrades) {
      const shares = Math.abs(num(q.shares));
      addTrade(q.accountId, q.ticker, {
        day: tradeDayMs(q.date),
        shares: q.type === "SELL" ? -shares : shares,
        cash: Math.abs(num(q.total)),
      });
    }
    // Prices are also needed for tickers traded but no longer held.
    const priceTickers = [...new Set([
      ...allTickers,
      ...[...tradesByAccount.values()].flatMap((m) => [...m.keys()]),
    ])];

    // Load cached prices
    const cachedPrices = await prisma.tickerPrice.findMany({
      where: { ticker: { in: priceTickers } },
    });
    const priceMap = new Map(cachedPrices.map((p) => [p.ticker, p]));

    // Load recent closing prices from TickerPriceHistory to compute 1-day change.
    // A 7-day window is enough to cover any weekend or holiday gap while keeping
    // the query small.
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    const recentHistory = await prisma.tickerPriceHistory.findMany({
      where: { ticker: { in: priceTickers }, date: { gte: sevenDaysAgo } },
      orderBy: { date: "desc" },
      select: { ticker: true, date: true, closePrice: true },
    });

    // Crypto trades every calendar day, equities only on exchange sessions, so
    // the two need different notions of "the previous day". A ticker sold out of
    // has no holding left to read coinGeckoId from, so its price source tells.
    const cryptoTickers = new Set([
      ...accounts
        .flatMap((a) => a.holdings)
        .filter((h) => h.coinGeckoId != null)
        .map((h) => h.ticker),
      ...cachedPrices
        .filter((p) => !heldTickers.has(p.ticker) && p.priceSource === "COINGECKO")
        .map((p) => p.ticker),
    ]);

    // closesByTicker: ticker → (UTC-midnight ms → that day's close)
    const closesByTicker = new Map<string, Map<number, number>>();
    for (const row of recentHistory) {
      let closes = closesByTicker.get(row.ticker);
      if (!closes) {
        closes = new Map();
        closesByTicker.set(row.ticker, closes);
      }
      closes.set(row.date.getTime(), parseFloat(row.closePrice.toString()));
    }
    // The exchange calendar and as-of day come from held tickers only: a ticker
    // no longer held stops being refreshed, so its rows would skew both.
    const sessionDays = deriveSessionDays(
      recentHistory.filter((r) => heldTickers.has(r.ticker)),
      (t) => cryptoTickers.has(t),
      allTickers.filter((t) => !cryptoTickers.has(t)).length,
    );
    const sessionDaysDesc = [...sessionDays].sort((a, b) => b - a);

    // The ET calendar date a price belongs to, as UTC midnight.
    const etDayMs = (d: Date): number => etDayStartMs(d.getTime());

    // The day the portfolio's equity prices are "as of", anchored on the newest
    // priceDate across all of them rather than each holding's own. Per-ticker
    // anchoring is unsafe: priceDate means different things per source, and some
    // money market funds come back from Yahoo with a decade-old regularMarketTime,
    // which would strand that holding before any known session.
    // Pinned instruments are excluded: their priceDate records when the row was
    // last touched, not a market timestamp, so it must not define the as-of day.
    const equityPriceDays = cachedPrices
      .filter((p) => heldTickers.has(p.ticker) && !cryptoTickers.has(p.ticker) && !isPinnedPrice(p.ticker, p.priceSource))
      .map((p) => etDayMs(p.priceDate));
    const asOfDay = equityPriceDays.length > 0 ? Math.max(...equityPriceDays) : null;
    // The session before it — the baseline every equity's 1-day change is measured
    // against. Deliberately the *immediately* preceding session: reaching further
    // back would report a multi-session move as a 1-day one, which is the bug this
    // guards against.
    const equityPrevDay = asOfDay != null
      ? sessionDaysDesc.find((ms) => ms < asOfDay) ?? null
      : null;

    // One position's contribution to the 1-day change, trades included:
    //   gain = value at the as-of close − value at the baseline close
    //          − cash paid for buys + cash received from sales in between.
    // Quantities are rolled back from today's lots: undoing trades after the
    // as-of day gives what was held at its close (a trade entered before the
    // evening price refresh belongs to the next span), then undoing those in
    // between gives what was held at the baseline. `prevValue` is the position's
    // value at the baseline close and `buyCash` what its buys cost, which the
    // account folds into the capital the percentage divides by.
    // "hole" means a held position is missing its baseline close; null means the
    // position has no 1-day change to report.
    const EPS = 1e-6;
    const positionDayChange = (
      ticker: string,
      qtyNow: number,
      heldPrice: number | null,
      trades: Trade[],
    ): { gain: number; prevValue: number; buyCash: number; sellCash: number } | "hole" | null => {
      const priceRecord = priceMap.get(ticker);
      const closes = closesByTicker.get(ticker);
      // Crypto trades every calendar day, so it anchors on its own priceDate: the
      // 00:00 UTC snapshot it was priced at, which falls on the previous ET day.
      const asOf = cryptoTickers.has(ticker)
        ? (priceRecord ? etDayMs(priceRecord.priceDate) : null)
        : asOfDay;
      const baseline = cryptoTickers.has(ticker)
        ? (asOf != null ? asOf - 24 * 60 * 60 * 1000 : null)
        : equityPrevDay;

      let qtyAsOf = qtyNow;
      let netBought = 0;
      let buyCash = 0;
      let sellCash = 0;
      let tradedInSpan = false;
      for (const t of trades) {
        if (asOf != null && t.day > asOf) {
          qtyAsOf -= t.shares;
        } else if (baseline != null && t.day > baseline) {
          tradedInSpan = true;
          netBought += t.shares;
          if (t.shares > 0) buyCash += t.cash;
          else sellCash += t.cash;
        }
      }
      const qtyPrev = qtyAsOf - netBought;
      if (qtyAsOf <= EPS && qtyPrev <= EPS && !tradedInSpan) return null;
      // Trades that don't reconcile with the lots (e.g. a sale whose lots were
      // edited afterwards) can't be priced honestly; leave the position out.
      if (qtyAsOf < -EPS || qtyPrev < -EPS) return null;
      let valueAsOf = 0;
      if (qtyAsOf > EPS) {
        const price = heldPrice ?? (asOf != null ? closes?.get(asOf) : undefined) ?? null;
        if (price == null) return null;
        valueAsOf = qtyAsOf * price;
      }
      if (baseline == null) return closes ? "hole" : null;
      let valuePrev = 0;
      if (qtyPrev > EPS) {
        const prevClose = closes?.get(baseline);
        if (prevClose == null) {
          // A missing baseline only invalidates the account total when the ticker
          // has closes from before it — a genuine hole. A ticker whose history
          // starts after the baseline (an IPO's first session) has no previous
          // close anywhere to find, so it simply has no 1-day change yet.
          return closes && [...closes.keys()].some((ms) => ms < baseline) ? "hole" : null;
        }
        valuePrev = qtyPrev * prevClose;
      }
      return { gain: valueAsOf - valuePrev - buyCash + sellCash, prevValue: valuePrev, buyCash, sellCash };
    };

    // Settlement cash at the baseline close, from its dated history: the latest
    // balance recorded on or before that day. Cash belongs to the portfolio, so it
    // is part of the capital the 1-day percentage is measured on (it earns no
    // part of the change itself — interest isn't tracked day to day).
    const investmentAccountIds = accounts.filter((a) => a.type === "INVESTMENT").map((a) => a.id);
    const baselineCashRows = equityPrevDay != null
      ? await prisma.investmentCashBalance.findMany({
          where: { accountId: { in: investmentAccountIds }, date: { lte: new Date(equityPrevDay) } },
          orderBy: { date: "desc" },
          distinct: ["accountId"],
          select: { accountId: true, balance: true },
        })
      : [];
    const baselineCash = new Map(baselineCashRows.map((r) => [r.accountId, num(r.balance)]));

    // Helper: given a market value and an instrument's weights, compute how much
    // of that value is classified as Cash vs. unclassified (no weights at all).
    const classifyCashAndUntracked = (
      mv: number,
      weights: { assetClassId: string; weight: any }[],
    ): { cashValue: number; untrackedValue: number } => {
      if (weights.length === 0) return { cashValue: 0, untrackedValue: mv };
      const cashValue = weights.reduce((sum, w) => {
        if (!cashAssetClassIds.has(w.assetClassId)) return sum;
        return sum + mv * (parseFloat(w.weight.toString()) / 100);
      }, 0);
      return { cashValue, untrackedValue: 0 };
    };

    const result = accounts.map((account) => {
      let totalMarketValue = 0;
      let totalCost = 0;
      let totalGain = 0;
      let classifiedCashValue = 0;
      let untrackedValue = 0;
      // 1-day change accumulators: null until at least one holding has prev-close data
      let totalDayGain: number | null = null;
      let prevHoldingsValue = 0; // baseline-close value of positions with a change
      let spanBuyCash = 0;
      let spanSellCash = 0;
      // Cleared when a priced holding has history but none for the previous
      // session, so an incomplete sum is reported as unknown rather than as a total.
      let dayGainComplete = true;
      const accountTrades = tradesByAccount.get(account.id);
      const applyDayChange = (r: ReturnType<typeof positionDayChange>) => {
        if (r === "hole") dayGainComplete = false;
        else if (r != null) {
          totalDayGain = (totalDayGain ?? 0) + r.gain;
          prevHoldingsValue += r.prevValue;
          spanBuyCash += r.buyCash;
          spanSellCash += r.sellCash;
        }
      };

      const holdingsSummary = account.holdings.map((holding) => {
        const priceRecord = priceMap.get(holding.ticker);
        const currentPrice = priceRecord ? parseFloat(priceRecord.price.toString()) : null;
        const fields = computeHoldingFields(holding.lots, currentPrice);

        if (fields.marketValue != null) {
          totalMarketValue += fields.marketValue;
          const { cashValue, untrackedValue: uv } = classifyCashAndUntracked(
            fields.marketValue,
            holding.instrument?.weights ?? [],
          );
          classifiedCashValue += cashValue;
          untrackedValue += uv;
        }
        totalCost += fields.totalCost;
        if (fields.totalGain != null) totalGain += fields.totalGain;

        // Accumulate this position's 1-day change, trades in the span included.
        applyDayChange(positionDayChange(
          holding.ticker,
          fields.totalQuantity,
          currentPrice,
          accountTrades?.get(holding.ticker) ?? [],
        ));

        return {
          id: holding.id,
          ticker: holding.ticker,
          name: holding.name,
          group: holding.assetClass ?? null,
          currentPrice,
          priceDate: priceRecord?.priceDate ?? null,
          priceUpdatedAt: priceRecord?.updatedAt ?? null,
          lotCount: holding.lots.length,
          ...fields,
        };
      });

      // Positions sold out of inside the span have no holding left, but their
      // sale is still part of the day: its proceeds against the baseline close.
      const heldHere = new Set(account.holdings.map((h) => h.ticker));
      for (const [ticker, trades] of accountTrades ?? []) {
        if (!heldHere.has(ticker)) applyDayChange(positionDayChange(ticker, 0, null, trades));
      }

      // Add manual investment totals
      for (const m of account.manualInvestments) {
        const mv = parseFloat(m.marketValue.toString());
        const tc = m.totalCost != null ? parseFloat(m.totalCost.toString()) : 0;
        totalMarketValue += mv;
        totalCost += tc;
        totalGain += mv - tc;
        const { cashValue, untrackedValue: uv } = classifyCashAndUntracked(
          mv,
          m.instrument?.weights ?? [],
        );
        classifiedCashValue += cashValue;
        untrackedValue += uv;
      }

      // For banking accounts, use the stored balance as market value
      if (account.type === "CHECKING" || account.type === "SAVINGS") {
        totalMarketValue = parseFloat(account.balance.toString());
      }

      // Add settlement cash to investment account totals (no cost basis — cash has no gain)
      const cashBalance = account.type === "INVESTMENT" && account.cashBalance != null
        ? parseFloat(account.cashBalance.toString())
        : null;
      if (cashBalance != null) {
        totalMarketValue += cashBalance;
      }

      // Capital the 1-day change was earned on: the positions' baseline value plus
      // settlement cash at the baseline close. Cash with no history on or before
      // that day is rolled back from today's balance through the span's trades.
      // Buys are normally paid from that cash; when they cost more than it held,
      // the difference came in from outside during the day and is at work too.
      const cashAtBaseline = account.type !== "INVESTMENT"
        ? 0
        : baselineCash.get(account.id)
          ?? Math.max(0, (cashBalance ?? 0) - spanSellCash + spanBuyCash);
      const prevDayValue = prevHoldingsValue + Math.max(cashAtBaseline, spanBuyCash);
      return {
        id: account.id,
        name: account.name,
        type: account.type,
        balance: account.balance,
        balanceUpdatedAt: account.balanceUpdatedAt,
        color: account.color,
        isJoint: account.isJoint,
        holdings: holdingsSummary,
        manualCount: account.manualInvestments.length,
        totalMarketValue,
        totalCost,
        totalGain,
        totalGainPct: totalCost > 0 ? (totalGain / totalCost) * 100 : 0,
        totalDayGain: dayGainComplete ? totalDayGain : null,
        totalDayGainPct: dayGainComplete && totalDayGain != null && prevDayValue > 0
          ? (totalDayGain / prevDayValue) * 100
          : null,
        // The capital the day's change was earned on, cash included, so a
        // portfolio-wide percentage can be summed across accounts on the same
        // footing. Reported even with no change to report (a cash-only account),
        // since that cash is still part of the portfolio's capital.
        prevDayValue: dayGainComplete ? prevDayValue : null,
        // True when a stale price history — not an absence of holdings — is what
        // made totalDayGain null, so callers can tell "unknown" from "nothing yet".
        totalDayGainStale: !dayGainComplete,
        cashBalance,
        cashBalanceUpdatedAt: account.cashBalanceUpdatedAt,
        isTaxAdvantaged: account.isTaxAdvantaged,
        taxAdvantageType: account.taxAdvantageType,
        isManaged: account.isManaged,
        // Composition helpers (investment accounts only; 0 for banking accounts)
        classifiedCashValue,
        untrackedValue,
      };
    });

    res.json(result);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: { message: "Failed to fetch investment accounts" } });
  }
});

// ── GET /api/investments/holdings/:accountId ───────────────────────────────

investmentRoutes.get("/holdings/:accountId", async (req, res) => {
  try {
    const userId = getUserId(req);
    const { accountId } = req.params;

    const account = await prisma.account.findFirst({
      where: { id: accountId, isActive: true, userId },
    });
    if (!account) return res.status(404).json({ error: { message: "Account not found" } });

    const holdings = await prisma.investmentHolding.findMany({
      where: { accountId, ...openHoldingWhere },
      include: { lots: { orderBy: { acquiredDate: "asc" } } },
      orderBy: { ticker: "asc" },
    });

    const tickers = holdings.map((h) => h.ticker);
    const cachedPrices = await prisma.tickerPrice.findMany({
      where: { ticker: { in: tickers } },
    });
    const priceMap = new Map(cachedPrices.map((p) => [p.ticker, p]));

    const result = holdings.map((holding) => {
      const priceRecord = priceMap.get(holding.ticker);
      const currentPrice = priceRecord ? parseFloat(priceRecord.price.toString()) : null;
      const fields = computeHoldingFields(holding.lots, currentPrice);

      return {
        id: holding.id,
        accountId: holding.accountId,
        ticker: holding.ticker,
        name: holding.name,
        type: holding.type ?? null,
        group: holding.assetClass ?? null,
        currentPrice,
        priceDate: priceRecord?.priceDate ?? null,
        priceUpdatedAt: priceRecord?.updatedAt ?? null,
        lots: holding.lots.map((lot) => ({
          id: lot.id,
          holdingId: lot.holdingId,
          quantity: lot.quantity.toString(),
          costPerShare: lot.costPerShare.toString(),
          acquiredDate: lot.acquiredDate ? lot.acquiredDate.toISOString() : null,
          fromOptionsPositionId: lot.fromOptionsPositionId ?? null,
        })),
        ...fields,
      };
    });

    res.json(result);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: { message: "Failed to fetch holdings" } });
  }
});

// ── Instrument resolution helper ──────────────────────────────────────────
// Resolves the Instrument id for a ticker: checks alias tickers first, then
// upserts on primaryTicker, then reactivates in case it was soft-deleted.
// Shared by the manual add-holding route and the lot import route so both
// paths always produce a holding with a valid instrumentId.

async function resolveInstrumentId(ticker: string, name: string): Promise<string> {
  const alias = await prisma.instrumentTicker.findUnique({
    where: { ticker },
    select: { instrumentId: true },
  });
  const id = alias
    ? alias.instrumentId
    : (
        await prisma.instrument.upsert({
          where: { primaryTicker: ticker },
          update: {},
          create: { primaryTicker: ticker, name },
          select: { id: true },
        })
      ).id;
  await prisma.instrument.update({ where: { id }, data: { isActive: true } });
  return id;
}

// ── POST /api/investments/holdings ────────────────────────────────────────

const createHoldingSchema = z.object({
  accountId: z.string(),
  ticker: z.string().min(1).max(20).transform((s) => s.toUpperCase().trim()),
  name: z.string().min(1).max(200),
  type: z.string().max(50).nullable().optional(),
  group: z.string().max(100).nullable().optional(),
  coinGeckoId: z.string().max(100).nullable().optional(),
});

investmentRoutes.post("/holdings", async (req, res) => {
  try {
    const userId = getUserId(req);
    const body = createHoldingSchema.parse(req.body);

    const account = await prisma.account.findFirst({
      where: { id: body.accountId, isActive: true, type: "INVESTMENT", userId },
    });
    if (!account) return res.status(404).json({ error: { message: "Investment account not found" } });

    const instrumentId = await resolveInstrumentId(body.ticker, body.name);

    // A managed account keeps (and hides) the holding row of a fully-sold
    // position; reuse it rather than failing the unique (accountId, ticker) check.
    if (account.isManaged) {
      const closed = await prisma.investmentHolding.findFirst({
        where: { accountId: body.accountId, ticker: body.ticker, lots: { none: {} } },
        include: { lots: true },
      });
      if (closed) {
        await refreshTickerPrice(body.ticker);
        return res.status(201).json({ ...closed, group: closed.assetClass ?? null });
      }
    }

    const holding = await prisma.investmentHolding.create({
      data: {
        accountId: body.accountId,
        ticker: body.ticker,
        name: body.name,
        type: body.type ?? null,
        assetClass: body.group ?? null,
        coinGeckoId: body.coinGeckoId ?? null,
        instrumentId,
      },
      include: { lots: true },
    });

    await refreshTickerPrice(body.ticker);
    res.status(201).json({ ...holding, group: holding.assetClass ?? null });
  } catch (err) {
    if (err instanceof z.ZodError) return res.status(400).json({ error: { message: err.errors[0]?.message } });
    const e = err as any;
    if (e?.code === "P2002") return res.status(409).json({ error: { message: "This ticker already exists in this account" } });
    console.error(err);
    res.status(500).json({ error: { message: "Failed to create holding" } });
  }
});

// ── PATCH /api/investments/holdings/:id ───────────────────────────────────
// Update mutable holding fields: group label (and optionally name).

const patchHoldingSchema = z.object({
  group: z.string().max(100).nullable().optional(),
  name: z.string().min(1).max(200).optional(),
});

investmentRoutes.patch("/holdings/:id", async (req, res) => {
  try {
    const userId = getUserId(req);
    const body = patchHoldingSchema.parse(req.body);

    const existing = await prisma.investmentHolding.findFirst({
      where: { id: req.params.id, account: { userId } },
    });
    if (!existing) return res.status(404).json({ error: { message: "Holding not found" } });

    const holding = await prisma.investmentHolding.update({
      where: { id: req.params.id },
      data: { name: body.name, assetClass: body.group },
      include: { lots: true },
    });
    res.json({ ...holding, group: holding.assetClass ?? null });
  } catch (err) {
    if (err instanceof z.ZodError) return res.status(400).json({ error: { message: err.errors[0]?.message } });
    const e = err as any;
    if (e?.code === "P2025") return res.status(404).json({ error: { message: "Holding not found" } });
    console.error(err);
    res.status(500).json({ error: { message: "Failed to update holding" } });
  }
});

// ── DELETE /api/investments/holdings/:id ──────────────────────────────────
// ?force=true bypasses the HAS_SALES warning.

investmentRoutes.delete("/holdings/:id", async (req, res) => {
  try {
    const userId = getUserId(req);
    const holdingId = req.params.id;
    const force = req.query.force === "true";

    const saleCount = await prisma.investmentActivity.count({
      where: { holdingId, type: "SALE" },
    });

    if (saleCount > 0 && !force) {
      return res.status(409).json({
        code: "HAS_SALES",
        message:
          "This holding has recorded sales. Deleting it will orphan sale history. " +
          "Consider keeping the holding or confirm deletion with ?force=true.",
      });
    }

    const holding = await prisma.investmentHolding.findFirst({
      where: { id: holdingId, account: { userId } },
      select: { instrumentId: true },
    });
    if (!holding) return res.status(404).json({ error: { message: "Holding not found" } });

    await prisma.$transaction(async (tx) => {
      // If no sales, delete the associated purchase activities (user correcting a mistake)
      if (saleCount === 0) {
        await tx.investmentActivity.deleteMany({
          where: { holdingId, type: "PURCHASE" },
        });
      }
      await tx.investmentHolding.delete({ where: { id: holdingId } });
      await deactivateIfOrphaned(tx, holding?.instrumentId);
    });
    res.status(204).send();
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: { message: "Failed to delete holding" } });
  }
});

// ── POST /api/investments/lots ────────────────────────────────────────────

const createLotSchema = z.object({
  holdingId: z.string(),
  quantity: z.number().positive(),
  costPerShare: z.number().nonnegative(),
  // Null for managed holdings where the acquisition date is unavailable
  acquiredDate: z.string().nullable().optional().transform((s) => s != null ? new Date(s) : null),
});

investmentRoutes.post("/lots", async (req, res) => {
  try {
    const userId = getUserId(req);
    const body = createLotSchema.parse(req.body);

    const holding = await prisma.investmentHolding.findFirst({
      where: { id: body.holdingId, account: { userId } },
      select: { accountId: true, ticker: true },
    });
    if (!holding) return res.status(404).json({ error: { message: "Holding not found" } });

    const lot = await prisma.$transaction(async (tx) => {
      // For managed lots (no acquiredDate), replace any existing null-date lots
      // so the position is updated rather than accumulated.
      if (body.acquiredDate == null) {
        await tx.investmentLot.deleteMany({
          where: { holdingId: body.holdingId, acquiredDate: null },
        });
      }

      const newLot = await tx.investmentLot.create({
        data: { ...body, acquiredDate: body.acquiredDate ?? null },
      });
      if (body.acquiredDate) {
        await tx.investmentActivity.create({
          data: {
            accountId: holding.accountId,
            holdingId: body.holdingId,
            lotId: newLot.id,
            ticker: holding.ticker,
            type: "PURCHASE",
            date: body.acquiredDate,
            shares: body.quantity,
            pricePerShare: body.costPerShare,
            amount: Math.round(body.quantity * body.costPerShare * 100) / 100,
            updatedAt: new Date(),
          },
        });
      }
      return newLot;
    });

    await refreshTickerPrice(holding.ticker);
    res.status(201).json({
      ...lot,
      quantity: lot.quantity.toString(),
      costPerShare: lot.costPerShare.toString(),
      acquiredDate: lot.acquiredDate ? lot.acquiredDate.toISOString() : null,
    });
  } catch (err) {
    if (err instanceof z.ZodError) return res.status(400).json({ error: { message: err.errors[0]?.message } });
    console.error(err);
    res.status(500).json({ error: { message: "Failed to create lot" } });
  }
});

// ── PUT /api/investments/lots/:id ─────────────────────────────────────────

const updateLotSchema = z.object({
  quantity: z.number().positive().optional(),
  costPerShare: z.number().nonnegative().optional(),
  acquiredDate: z.string().nullable().optional().transform((s) => s != null ? new Date(s) : null),
});

investmentRoutes.put("/lots/:id", async (req, res) => {
  try {
    const userId = getUserId(req);
    const lotId = req.params.id;
    const body = updateLotSchema.parse(req.body);

    // Fetch the current lot and its holding so we can sync the activity
    const existingLot = await prisma.investmentLot.findFirst({
      where: { id: lotId, holding: { account: { userId } } },
      select: {
        holdingId: true,
        acquiredDate: true,
        quantity: true,
        costPerShare: true,
        holding: { select: { accountId: true, ticker: true } },
      },
    });
    if (!existingLot) return res.status(404).json({ error: { message: "Lot not found" } });

    // Find any linked PURCHASE activity (created when the lot was originally added)
    const existingActivity = await prisma.investmentActivity.findFirst({
      where: { lotId, type: "PURCHASE" },
      select: { id: true },
    });

    // Effective acquiredDate after the update
    const newAcquiredDate =
      body.acquiredDate !== undefined ? body.acquiredDate : existingLot.acquiredDate;

    const lot = await prisma.$transaction(async (tx) => {
      // 1. Update the lot itself
      const updated = await tx.investmentLot.update({
        where: { id: lotId },
        data: body,
      });

      // Resolved numeric values after the update
      const quantity = parseFloat(updated.quantity.toString());
      const costPerShare = parseFloat(updated.costPerShare.toString());
      const amount = Math.round(quantity * costPerShare * 100) / 100;

      // 2. Sync the linked PURCHASE activity
      if (existingActivity) {
        if (newAcquiredDate == null) {
          // Date was cleared — the activity no longer makes sense, remove it
          await tx.investmentActivity.delete({ where: { id: existingActivity.id } });
        } else {
          // Update to match the new lot values
          await tx.investmentActivity.update({
            where: { id: existingActivity.id },
            data: {
              date: newAcquiredDate,
              shares: quantity,
              pricePerShare: costPerShare,
              amount,
            },
          });
        }
      } else if (newAcquiredDate != null) {
        // Lot now has a date but never had an activity (e.g. date added after the fact)
        await tx.investmentActivity.create({
          data: {
            accountId: existingLot.holding.accountId,
            holdingId: existingLot.holdingId,
            lotId,
            ticker: existingLot.holding.ticker,
            type: "PURCHASE",
            date: newAcquiredDate,
            shares: quantity,
            pricePerShare: costPerShare,
            amount,
            updatedAt: new Date(),
          },
        });
      }
      // else: no activity and still no date — nothing to do

      return updated;
    });

    res.json({
      ...lot,
      quantity: lot.quantity.toString(),
      costPerShare: lot.costPerShare.toString(),
      acquiredDate: lot.acquiredDate ? lot.acquiredDate.toISOString() : null,
    });
  } catch (err) {
    if (err instanceof z.ZodError) return res.status(400).json({ error: { message: err.errors[0]?.message } });
    console.error(err);
    res.status(500).json({ error: { message: "Failed to update lot" } });
  }
});

// ── DELETE /api/investments/lots/:id ─────────────────────────────────────
// ?force=true bypasses the HAS_SALES warning.

investmentRoutes.delete("/lots/:id", async (req, res) => {
  try {
    const userId = getUserId(req);
    const lotId = req.params.id;
    const force = req.query.force === "true";

    // Find the lot + its holding (to scope sale check to this holding)
    const lot = await prisma.investmentLot.findFirst({
      where: { id: lotId, holding: { account: { userId } } },
      select: { holdingId: true },
    });
    if (!lot) return res.status(404).json({ error: { message: "Lot not found" } });

    if (!force) {
      const saleCount = await prisma.investmentActivity.count({
        where: { holdingId: lot.holdingId, type: "SALE" },
      });
      if (saleCount > 0) {
        return res.status(409).json({
          code: "HAS_SALES",
          message:
            "This holding has recorded sales. Deleting a lot when sales exist may produce incorrect history. " +
            "Use the sell function to reduce a position, or confirm deletion with ?force=true.",
        });
      }
    }

    // Delete the linked PURCHASE activity first (user-initiated deletion cleans up history)
    await prisma.investmentActivity.deleteMany({ where: { lotId } });
    await prisma.investmentLot.delete({ where: { id: lotId } });
    res.status(204).send();
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: { message: "Failed to delete lot" } });
  }
});

// ── GET /api/investments/search?q= ────────────────────────────────────────
// Proxy Yahoo Finance ticker search

investmentRoutes.get("/search", async (req, res) => {
  try {
    const q = (req.query.q as string)?.trim();
    if (!q || q.length < 1) return res.json([]);

    const url = `https://query1.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(q)}&quotesCount=10&newsCount=0&listsCount=0`;
    const yahooRes = await fetch(url, {
      headers: {
        "User-Agent": "Mozilla/5.0",
        Accept: "application/json",
      },
    });

    if (!yahooRes.ok) return res.json([]);

    const data = await yahooRes.json() as any;
    const quotes = data?.quotes ?? [];

    const ALLOWED_TYPES = new Set(["EQUITY", "ETF", "MUTUALFUND"]);

    const results = quotes
      .filter((q: any) => ALLOWED_TYPES.has(q.quoteType))
      .map((q: any) => ({
        ticker: q.symbol as string,
        name: (q.longname || q.shortname || q.symbol) as string,
        type: q.quoteType === "MUTUALFUND" ? "Mutual Fund" : q.quoteType === "ETF" ? "ETF" : "Equity",
        exchange: (q.exchDisp || q.exchange || "") as string,
      }));

    res.json(results);
  } catch (err) {
    console.error(err);
    res.json([]);
  }
});

// ── GET /api/investments/search/resolve?q= ────────────────────────────────
// Resolve a single exact ticker via Tiingo. Called only when the user
// explicitly submits a ticker that returned zero Yahoo search results.
// Returns { ticker, name, type, exchange } on success, 404 if unknown.

investmentRoutes.get("/search/resolve", async (req, res) => {
  try {
    const ticker = ((req.query.q as string) ?? "").trim().toUpperCase();
    if (!ticker) return res.status(400).json({ error: "Missing q parameter" });

    const meta = await getTiingoMeta(ticker);
    if (!meta) return res.status(404).json({ error: "Ticker not found" });

    // Tiingo's exchangeCode "NMFQS" identifies NASDAQ Money Market Fund
    // Quotation System instruments — i.e. money market funds.
    const isMmf = meta.exchangeCode === "NMFQS";
    const type = isMmf ? "Money Market" : "Mutual Fund";

    res.json({ ticker, name: meta.name, type, exchange: meta.exchangeCode });
  } catch (err) {
    console.error("[search/resolve]", err);
    res.status(500).json({ error: "Failed to resolve ticker" });
  }
});

// ── GET /api/investments/search/crypto?q= ─────────────────────────────────
// Proxy CoinGecko coin search. Returns results shaped identically to the
// Yahoo Finance search endpoint so the client can use the same TickerSearchResult type.

investmentRoutes.get("/search/crypto", async (req, res) => {
  try {
    const q = (req.query.q as string)?.trim();
    if (!q || q.length < 1) return res.json([]);

    const coins = await searchCoins(q);

    const results = coins.map((c) => ({
      ticker: c.symbol,
      name: c.name,
      type: "Crypto",
      exchange: "CoinGecko",
      coinGeckoId: c.id,
    }));

    res.json(results);
  } catch (err) {
    console.error("[search/crypto]", err);
    res.json([]);
  }
});

// ── POST /api/investments/holdings/backfill-meta ──────────────────────────
// One-time: populate name/type for holdings where type is null.
// Deduplicates API calls across all accounts sharing the same ticker.

investmentRoutes.post("/holdings/backfill-meta", async (_req, res) => {
  try {
    const holdings = await prisma.investmentHolding.findMany({
      where: { type: null },
      select: { id: true, ticker: true, name: true },
    });

    if (holdings.length === 0) return res.json({ updated: 0, details: [] });

    // Deduplicate: one API call per unique ticker
    const uniqueTickers = [...new Set(holdings.map((h) => h.ticker))];
    const metaByTicker = new Map<string, { name: string; type: string | null }>();
    for (const ticker of uniqueTickers) {
      metaByTicker.set(ticker, await fetchYahooMeta(ticker));
    }

    let updated = 0;
    const details: Array<{ ticker: string; name: string; type: string | null }> = [];

    for (const holding of holdings) {
      const meta = metaByTicker.get(holding.ticker)!;
      const updates: Record<string, string | null> = {};
      if (holding.name === holding.ticker && meta.name !== holding.ticker) updates.name = meta.name;
      if (meta.type !== null) updates.type = meta.type;
      if (Object.keys(updates).length > 0) {
        await prisma.investmentHolding.update({ where: { id: holding.id }, data: updates });
        updated++;
        details.push({ ticker: holding.ticker, name: meta.name, type: meta.type });
      }
    }

    res.json({ updated, details });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: { message: "Failed to backfill holding metadata" } });
  }
});

// ── Price refresh helpers ─────────────────────────────────────────────────

// UTC instant of a wall-clock time ("HH:MM") in ET, on the ET calendar day
// containing `ref`. Uses the offset in effect on that day, so DST is handled.
function etWallClock(ref: Date, time: string): Date {
  const dateParts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(ref);
  const get = (type: string) => dateParts.find((p) => p.type === type)!.value;
  const tzPart = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    timeZoneName: "shortOffset",
  }).formatToParts(ref).find((p) => p.type === "timeZoneName")!.value;
  const offsetMatch = tzPart.match(/GMT([+-])(\d+)/)!;
  const offsetStr = `${offsetMatch[1]}${offsetMatch[2].padStart(2, "0")}:00`;
  return new Date(`${get("year")}-${get("month")}-${get("day")}T${time}:00${offsetStr}`);
}

// Server-side mirror of the client's cutoffToday8pmET — needed for staleness checks.
function cutoffToday8pmET(now: Date): Date {
  return etWallClock(now, "20:00");
}

// Every instrument is on one daily cadence, crypto included. Crypto trades 24/7,
// but the portfolio is only ever valued against a daily close, so refreshing it
// on a separate 5-minute clock bought nothing except a second refresh schedule.
function isTickerStale(updatedAt: Date | null, now: Date): boolean {
  if (!updatedAt) return true;
  return updatedAt < lastTradingCutoff(now);
}

// The most recent 8 PM ET cutoff that has passed *on a trading day* — the last
// moment a new close became available. A price captured after it is current.
//
// This has to walk back over weekends and holidays rather than step back a flat
// 24 hours. In the small hours of Monday ET (Sunday evening Pacific) the previous
// calendar cutoff is Sunday 8 PM, which no price captured on Friday can beat, so
// a flat step declared the whole portfolio stale and refetched Friday's closes on
// what is, for the user, still the weekend.
function lastTradingCutoff(now: Date): Date {
  let cursor = now;
  for (let i = 0; i < 14; i++) {
    const cutoff = cutoffToday8pmET(cursor);
    if (cutoff <= now && isTradingDay(cutoff.getTime())) return cutoff;
    // 26 hours before an 8 PM cutoff is the previous ET day's evening whichever
    // way a DST change falls; a flat 24 from `now` can skip a day near midnight.
    cursor = new Date(cutoff.getTime() - 26 * 60 * 60 * 1000);
  }
  return cutoffToday8pmET(cursor);
}

// Upserts a price into both TickerPrice (current) and TickerPriceHistory (daily).
// The history date is normalized to ET calendar date stored as UTC midnight.
async function upsertTickerPrice(
  ticker: string,
  price: number,
  priceDate: Date,
  priceSource: string,
): Promise<void> {
  const historyDate = new Date(etDayStartMs(priceDate.getTime()));

  await prisma.tickerPrice.upsert({
    where: { ticker },
    create: { ticker, price, priceDate, priceSource },
    update: { price, priceDate, priceSource },
  });

  // A quote's own timestamp is not always trustworthy — money market funds
  // have reported dates years out of date. That is a question about this quote
  // rather than about sessions, so it is checked here and not in the shared
  // writer, which legitimately writes old dates when backfilling a range.
  const ageDays = (Date.now() - historyDate.getTime()) / (24 * 60 * 60 * 1000);
  if (ageDays > 7 || ageDays < -1) {
    console.warn(
      `[price] ${ticker}: implausible quote date ${historyDate.toISOString().slice(0, 10)} — history row skipped`,
    );
    return;
  }

  // Crypto history is not written from a live quote at all. A spot price samples
  // whenever the refresh happened to run — 8 PM one evening, 11:38 the next — so
  // a day's stored value drifted with the user's browsing. fillPriceGaps sources
  // it from the 00:00 UTC daily series instead, which is the same instant every
  // day and close to the 8 PM ET cutoff the equities already settle on. Writing
  // here as well would defeat that: the gap-fill inserts rather than overwrites,
  // so whichever value landed first would stand.
  if (priceSource === "COINGECKO") return;

  // TickerPrice above takes whatever the caller fetched — a settled close, for
  // every current caller. Whether it also belongs in history is still the
  // writer's call, which drops anything dated past the last settled session.
  await writeTickerHistory(ticker, [{ date: historyDate, closePrice: price }], {
    isCrypto: false,
    mode: "overwrite",
  });
}

// ── Helper: bring current prices up to the newest settled close ─────────────
// On a weekend or holiday no quotes are fetched, so a session that passed with
// the app closed — Friday's close, if nobody opened the page Friday evening —
// only ever reaches TickerPriceHistory, via fillPriceGaps. TickerPrice would
// then keep the session before it until the next trading-day refresh, and every
// valuation (holdings, allocation, net worth) and the 1-day change's as-of day
// would lag the chart by a session.
//
// So after the gap-fill, any ticker whose current price was captured before its
// newest history row settled (8 PM ET that day) takes that close instead. That
// condition is keyed on updatedAt rather than priceDate on purpose: some funds
// report a years-old priceDate, and updatedAt is when *we* last priced it.
//
// Crypto is left out: its history is a 00:00 UTC snapshot, older than any quote
// we'd hold. Pinned stable-NAV tickers never move, so there is nothing to copy.
async function syncCurrentPricesFromHistory(
  tickers: string[],
  coinGeckoIdByTicker: Map<string, string>,
): Promise<string[]> {
  const candidates = tickers.filter((t) => !coinGeckoIdByTicker.has(t));
  if (candidates.length === 0) return [];

  const priceRows = await prisma.tickerPrice.findMany({
    where: { ticker: { in: candidates } },
    select: { ticker: true, priceSource: true, updatedAt: true },
  });
  const current = new Map(
    priceRows
      .filter((r) => !isPinnedPrice(r.ticker, r.priceSource))
      .map((r) => [r.ticker, r]),
  );
  if (current.size === 0) return [];

  const latestRows = await prisma.tickerPriceHistory.findMany({
    where: { ticker: { in: [...current.keys()] }, date: { lte: effectiveLastTradingDay() } },
    orderBy: { date: "desc" },
    distinct: ["ticker"],
    select: { ticker: true, date: true, closePrice: true },
  });

  const synced: string[] = [];
  for (const row of latestRows) {
    const tp = current.get(row.ticker)!;
    // History dates are ET days stored as UTC midnight; noon UTC is safely inside
    // that same ET day for resolving its wall-clock times.
    const dayRef = new Date(row.date.getTime() + 12 * 60 * 60 * 1000);
    if (tp.updatedAt >= cutoffToday8pmET(dayRef)) continue;

    await prisma.tickerPrice.update({
      where: { ticker: row.ticker },
      // priceDate is the session's close, matching what a quote taken after the
      // bell carries — that is what anchors the 1-day change's as-of day.
      data: { price: row.closePrice, priceDate: etWallClock(dayRef, "16:00") },
    });
    synced.push(row.ticker);
  }
  return synced;
}

// ── Helper: crypto prices ─────────────────────────────────────────────────────
// Crypto's current price is always the 00:00 UTC daily snapshot, never a live
// quote. That is the instant the crypto history series is sampled at, so the
// header value and the chart's last point agree, and it lands on the same 8 PM ET
// cutoff (7 PM under EST) every other holding settles on — the refresh after
// Saturday's cutoff takes Sunday's 00:00 UTC snapshot, which is Saturday's
// ET-dated row. A live quote instead sampled whenever the page happened to be
// opened. Crypto trades straight through, so this runs on weekends and holidays
// too, when equities pause.
//
// The newest snapshot that exists is the one at the start of the current UTC day.
// The history row is written here too, so the gap-fill after it has nothing to
// fetch for that day; days skipped entirely are still the gap-fill's job.
async function refreshCryptoSnapshots(
  tickers: string[],
  coinGeckoIdByTicker: Map<string, string>,
  onEach?: () => void,
): Promise<string[]> {
  const snapshotMs = Date.now();
  const updated: string[] = [];
  for (const ticker of tickers) {
    const snapshot = await getDailySnapshot(coinGeckoIdByTicker.get(ticker)!, snapshotMs);
    if (snapshot) {
      await prisma.tickerPrice.upsert({
        where: { ticker },
        create: { ticker, price: snapshot.price, priceDate: snapshot.updatedAt, priceSource: "COINGECKO" },
        update: { price: snapshot.price, priceDate: snapshot.updatedAt, priceSource: "COINGECKO" },
      });
      await writeTickerHistory(
        ticker,
        [{ date: new Date(etDayStartMs(snapshot.updatedAt.getTime())), closePrice: snapshot.price }],
        { isCrypto: true, mode: "fill" },
      );
      console.log(
        `[price-refresh] ${ticker}: $${snapshot.price} (${snapshot.updatedAt.toISOString()} snapshot) [COINGECKO]`,
      );
      updated.push(ticker);
    }
    onEach?.();
    await new Promise((r) => setTimeout(r, 200)); // be polite to CoinGecko
  }
  return updated;
}

// ── Full price refresh ────────────────────────────────────────────────────
// Fetch latest prices for all tracked tickers and upsert into both TickerPrice
// and TickerPriceHistory. TickerPrice is always the last settled close — never a
// mid-session quote — so stocks and funds are priced at the same instant and
// the 1-day change compares close to close. It only moves at the 8 PM ET
// cutoff. TickerPriceHistory is also written here so that the chart's
// most-recent data point always matches the header value.
//
// Called only by the scheduled daily job (src/jobs/dailyUpdate.ts) — pages read
// prices and never trigger a refresh. It covers every user's holdings, since
// there is no request, and so no user, behind the job.

export interface PriceRefreshResult {
  // Tickers whose current price was written, crypto snapshots and history
  // catch-ups included.
  updated: string[];
  // Tickers a quote was asked for and none came back. Empty on a clean run.
  failed: string[];
  tickerCount: number;
  historyRowsFilled: number;
  tradingDay: boolean;
}

// The last settled close for one equity ticker, from whichever source it is
// priced by. Shared by the full refresh and the single-ticker refresh below.
async function fetchEquityClose(
  ticker: string,
  viaTiingo: boolean,
): Promise<{ price: number | null; priceDate: Date | null; priceSource: string }> {
  if (viaTiingo) {
    // Tiingo-sourced ticker: use close (unadjusted), correct for MMFs.
    // Scan window: just the last 7 days to get today's NAV efficiently.
    const today = new Date().toISOString().slice(0, 10);
    const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const result = await getDividendScanResult(ticker, weekAgo, today);
    if (result.latestClose != null && result.latestCloseDate != null) {
      return {
        price: result.latestClose,
        priceDate: new Date(result.latestCloseDate + "T00:00:00Z"),
        priceSource: "TIINGO",
      };
    }
    return { price: null, priceDate: null, priceSource: "TIINGO" };
  }
  // Yahoo path: try first; if it fails and no existing row exists,
  // the dividend scan will handle Tiingo promotion when it runs.
  const priceData = await fetchYahooSettledClose(ticker, lastSettledSessionClose());
  if (!priceData) {
    console.warn(`[price-refresh] ${ticker}: no data returned from Yahoo Finance`);
    return { price: null, priceDate: null, priceSource: "YAHOO" };
  }
  return { price: priceData.price, priceDate: priceData.priceDate, priceSource: "YAHOO" };
}

// Brings one ticker's current price (and its history up to the last session)
// up to date the moment it becomes held. A ticker that was held before keeps
// its TickerPrice row after the sale, and only open holdings are refreshed, so
// without this a re-added position shows the price from when it was last held
// until the next nightly run. A price already taken since the last cutoff is
// current and is left alone. Never throws: the holding is saved either way.
export async function refreshTickerPrice(ticker: string): Promise<void> {
  try {
    const existing = await prisma.tickerPrice.findUnique({ where: { ticker } });
    if (existing && isPinnedPrice(existing.ticker, existing.priceSource)) return;
    if (existing && !isTickerStale(existing.updatedAt, new Date())) return;

    const crypto = await prisma.investmentHolding.findFirst({
      where: { ticker, coinGeckoId: { not: null } },
      select: { coinGeckoId: true },
    });
    const coinGeckoIdByTicker = new Map<string, string>();
    if (crypto?.coinGeckoId) coinGeckoIdByTicker.set(ticker, crypto.coinGeckoId);

    // Sessions missed while the ticker wasn't held, so the 1-day change and
    // charts have history to work from. This runs first: the gap check keys off
    // the latest history row, and the current-price write below adds today's,
    // after which the months-old gap behind it would look filled.
    await fillPriceGaps([ticker], coinGeckoIdByTicker);

    if (crypto?.coinGeckoId) {
      await refreshCryptoSnapshots([ticker], coinGeckoIdByTicker);
    } else {
      const { price, priceDate, priceSource } = await fetchEquityClose(
        ticker,
        existing?.priceSource === "TIINGO",
      );
      if (price != null && priceDate != null) {
        await upsertTickerPrice(ticker, price, priceDate, priceSource);
        console.log(
          `[price-refresh] ${ticker}: $${price} (${priceDate.toISOString().slice(0, 10)}) [${priceSource}] on add`,
        );
      }
    }
  } catch (err) {
    console.error(`[price-refresh] ${ticker}: refresh on add failed`, err);
  }
}

export async function refreshAllPrices(
  opts: { source: string },
): Promise<PriceRefreshResult> {
  const { source } = opts;

  const accounts = await prisma.account.findMany({
    where: { type: "INVESTMENT" },
    select: { id: true },
  });
  const accountIds = accounts.map((a) => a.id);

  const holdings = await prisma.investmentHolding.findMany({
    where: { accountId: { in: accountIds }, ...openHoldingWhere },
    select: { ticker: true, coinGeckoId: true },
  });

  const tickers = [...new Set(holdings.map((h) => h.ticker))];
  const now = new Date();
  const tradingDay = isTradingDay(now.getTime());
  if (tickers.length === 0) {
    return { updated: [], failed: [], tickerCount: 0, historyRowsFilled: 0, tradingDay };
  }

  // Build a ticker → coinGeckoId map for crypto holdings (deduplicated by ticker).
  const coinGeckoIdByTicker = new Map<string, string>();
  for (const h of holdings) {
    if (h.coinGeckoId && !coinGeckoIdByTicker.has(h.ticker)) {
      coinGeckoIdByTicker.set(h.ticker, h.coinGeckoId);
    }
  }
  const cryptoTickers = new Set(coinGeckoIdByTicker.keys());

  // Identify tickers already known to require Tiingo (e.g. money market funds).
  // These skip Yahoo entirely — no wasted request, no misleading null warning.
  const tiingoRows = await prisma.tickerPrice.findMany({
    where: { ticker: { in: tickers }, priceSource: "TIINGO" },
    select: { ticker: true },
  });
  const tiingoTickers = new Set(tiingoRows.map((r) => r.ticker));

  // Pinned stable-NAV tickers never move; fillPriceGaps maintains their history.
  // Only ones we already hold a price for — a first sighting still needs one
  // real fetch to create the row.
  const pinnedRows = await prisma.tickerPrice.findMany({
    where: { ticker: { in: tickers } },
    select: { ticker: true, priceSource: true },
  });
  const fixedTickers = new Set(
    pinnedRows.filter((r) => isPinnedPrice(r.ticker, r.priceSource)).map((r) => r.ticker),
  );

  // Crypto takes its daily snapshot on every day type. The snapshot only
  // changes at the cutoff, so a price already taken since then is kept.
  const cryptoRows = await prisma.tickerPrice.findMany({
    where: { ticker: { in: [...cryptoTickers] } },
    select: { ticker: true, updatedAt: true },
  });
  const cryptoUpdatedAt = new Map(cryptoRows.map((r) => [r.ticker, r.updatedAt]));
  const staleCrypto = [...cryptoTickers].filter((t) =>
    isTickerStale(cryptoUpdatedAt.get(t) ?? null, now),
  );
  const refreshed = await refreshCryptoSnapshots(staleCrypto, coinGeckoIdByTicker);
  const failed = staleCrypto.filter((t) => !refreshed.includes(t));

  // No equity quotes to collect on a non-session day, but a session nobody was
  // around to capture still gets repaired from history.
  if (!tradingDay) {
    const filled = await fillPriceGaps(tickers, coinGeckoIdByTicker);
    const synced = await syncCurrentPricesFromHistory(tickers, coinGeckoIdByTicker);
    console.log(
      `[price-refresh] triggered from ${source} — non-trading day, ` +
      `${refreshed.length}/${staleCrypto.length} crypto snapshot(s) taken, ` +
      `${filled} history row(s) backfilled, ${synced.length} current price(s) caught up from history`,
    );
    return {
      updated: [...refreshed, ...synced],
      failed,
      tickerCount: tickers.length,
      historyRowsFilled: filled,
      tradingDay,
    };
  }

  console.log(
    `[price-refresh] triggered from ${source} — ${tickers.length} ticker(s)` +
    (cryptoTickers.size > 0 ? ` (${cryptoTickers.size} crypto via CoinGecko)` : "") +
    (tiingoTickers.size > 0 ? ` (${tiingoTickers.size} via Tiingo)` : ""),
  );

  const results: string[] = [...refreshed];

  for (const ticker of tickers) {
    // Crypto was handled by its snapshot above.
    if (fixedTickers.has(ticker) || cryptoTickers.has(ticker)) continue;

    const viaTiingo = tiingoTickers.has(ticker);
    const { price, priceDate, priceSource } = await fetchEquityClose(ticker, viaTiingo);
    // Small delay to be polite to Yahoo's servers
    if (!viaTiingo) await new Promise((resolve) => setTimeout(resolve, 200));

    if (price != null && priceDate != null) {
      const dateStr = priceDate.toISOString().slice(0, 10);
      console.log(`[price-refresh] ${ticker}: $${price} (${dateStr}) [${priceSource}]`);

      await upsertTickerPrice(ticker, price, priceDate, priceSource);
      results.push(ticker);
    } else {
      failed.push(ticker);
    }
  }

  // Each run only writes the current day, so a session that passed with no run
  // leaves a hole no later run would fill on its own — and a hole makes the 1-day
  // change unreportable. Backfill the missed sessions.
  const filled = await fillPriceGaps(tickers, coinGeckoIdByTicker);
  if (filled > 0) {
    console.log(`[price-refresh] backfilled ${filled} missed history row(s)`);
  }

  console.log(`[price-refresh] done — ${results.length}/${tickers.length} updated`);
  return {
    updated: results,
    failed,
    tickerCount: tickers.length,
    historyRowsFilled: filled,
    tradingDay,
  };
}

// ── POST /api/investments/import ──────────────────────────────────────────
// Bulk-import lots from CSV. Groups by symbol, creates holdings as needed.

const importInvestmentsSchema = z.object({
  accountId: z.string(),
  rows: z.array(
    z.object({
      symbol: z.string().min(1).max(20).transform((s) => s.toUpperCase().trim()),
      purchaseDate: z.string(),
      price: z.number().nonnegative(),
      quantity: z.number().positive(),
    })
  ),
});

investmentRoutes.post("/import", async (req, res) => {
  try {
    const userId = getUserId(req);
    const body = importInvestmentsSchema.parse(req.body);

    const account = await prisma.account.findFirst({
      where: { id: body.accountId, isActive: true, type: "INVESTMENT", userId },
    });
    if (!account)
      return res.status(404).json({ error: { message: "Investment account not found" } });

    let imported = 0;
    const errors: Array<{ row: number; message: string }> = [];

    // Group rows by symbol (preserving original index for error reporting)
    const bySymbol = new Map<string, Array<{ row: typeof body.rows[0]; idx: number }>>();
    body.rows.forEach((row, idx) => {
      if (!bySymbol.has(row.symbol)) bySymbol.set(row.symbol, []);
      bySymbol.get(row.symbol)!.push({ row, idx });
    });

    // Cache symbol → meta to avoid duplicate API calls for the same ticker
    const metaCache = new Map<string, { name: string; type: string | null }>();

    for (const [symbol, entries] of bySymbol) {
      try {
        let holding = await prisma.investmentHolding.findFirst({
          where: { accountId: body.accountId, ticker: symbol },
        });
        if (!holding) {
          // Fetch meta only for new symbols not already in cache
          if (!metaCache.has(symbol)) {
            metaCache.set(symbol, await fetchYahooMeta(symbol));
          }
          const { name, type } = metaCache.get(symbol)!;
          const instrumentId = await resolveInstrumentId(symbol, name);
          holding = await prisma.investmentHolding.create({
            data: { accountId: body.accountId, ticker: symbol, name, type, instrumentId },
          });
        } else if (holding.name === holding.ticker || holding.type === null || !holding.instrumentId) {
          // Holding exists but name/type was never resolved, or instrumentId is missing — fix it
          if (!metaCache.has(symbol)) {
            metaCache.set(symbol, await fetchYahooMeta(symbol));
          }
          const { name, type } = metaCache.get(symbol)!;
          const updates: Record<string, string | null> = {};
          if (holding.name === holding.ticker && name !== symbol) updates.name = name;
          if (holding.type === null && type !== null) updates.type = type;
          if (!holding.instrumentId) updates.instrumentId = await resolveInstrumentId(symbol, name);
          if (Object.keys(updates).length > 0) {
            holding = await prisma.investmentHolding.update({
              where: { id: holding.id },
              data: updates,
            });
          }
        }

        for (const { row, idx } of entries) {
          try {
            const acquiredDate = new Date(row.purchaseDate);
            await prisma.$transaction(async (tx) => {
              const newLot = await tx.investmentLot.create({
                data: {
                  holdingId: holding.id,
                  quantity: row.quantity,
                  costPerShare: row.price,
                  acquiredDate,
                },
              });
              await tx.investmentActivity.create({
                data: {
                  accountId: body.accountId,
                  holdingId: holding.id,
                  lotId: newLot.id,
                  ticker: holding.ticker,
                  type: "PURCHASE",
                  date: acquiredDate,
                  shares: row.quantity,
                  pricePerShare: row.price,
                  amount: Math.round(row.quantity * row.price * 100) / 100,
                  updatedAt: new Date(),
                },
              });
            });
            imported++;
          } catch (e) {
            errors.push({
              row: idx + 1,
              message: `Failed to create lot: ${e instanceof Error ? e.message : "Unknown error"}`,
            });
          }
        }
        await refreshTickerPrice(symbol);
      } catch (e) {
        for (const { idx } of entries) {
          errors.push({
            row: idx + 1,
            message: `Failed to process ${symbol}: ${e instanceof Error ? e.message : "Unknown error"}`,
          });
        }
      }
    }

    res.json({ imported, errors });
  } catch (err) {
    if (err instanceof z.ZodError)
      return res.status(400).json({ error: { message: err.errors[0]?.message } });
    console.error(err);
    res.status(500).json({ error: { message: "Failed to import investments" } });
  }
});

// ── POST /api/investments/prices/backfill-history ─────────────────────────
// Re-runnable backfill: fetches closing price history for every tracked ticker
// and upserts rows into TickerPriceHistory. Uses upsert (not skipDuplicates) so
// re-running this corrects stale or mid-day rows that were written earlier —
// fillPriceGaps cannot, since it only inserts dates that are missing entirely.
//
// Optional ?from=YYYY-MM-DD&to=YYYY-MM-DD narrow the range; both default to the
// old behaviour (Jan 1 of the current year through the last settled session).
// Prefer narrowing it: the cost is one upsert per ticker per session in range,
// and a rewrite also re-sources those rows, so a wide range restates more of the
// history than whatever actually needs repairing.
//
// `to` is always clamped to effectiveLastTradingDay, so this can never store a
// partial candle for an in-progress session.
// NOTE: must be declared before /prices/:ticker to avoid route conflict

const backfillRangeSchema = z.object({
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  // Comma-separated subset, e.g. ?tickers=BTC,ETH,LTC. Worth reaching for
  // whenever the repair is narrower than the portfolio: a rewrite re-sources
  // every row it touches, so scoping keeps a crypto fix from also restating
  // months of equity history.
  tickers: z.string().optional(),
});

investmentRoutes.post("/prices/backfill-history", async (req, res) => {
  try {
    const range = backfillRangeSchema.safeParse(req.query);
    if (!range.success) {
      return res.status(400).json({
        error: { message: "from/to must be YYYY-MM-DD" },
      });
    }

    const parseDay = (s: string): Date | null => {
      const d = new Date(`${s}T00:00:00Z`);
      return Number.isNaN(d.getTime()) ? null : d;
    };

    const year = new Date().getUTCFullYear();
    const fromDate = range.data.from
      ? parseDay(range.data.from)
      : new Date(Date.UTC(year, 0, 1)); // Jan 1 of current year (UTC)
    if (!fromDate) {
      return res.status(400).json({ error: { message: "from is not a valid date" } });
    }

    // Never past the last finalized trading day — same rule as fillPriceGaps.
    const targetDay = effectiveLastTradingDay();
    const requestedTo = range.data.to ? parseDay(range.data.to) : null;
    if (range.data.to && !requestedTo) {
      return res.status(400).json({ error: { message: "to is not a valid date" } });
    }
    const lastDay = requestedTo && requestedTo < targetDay ? requestedTo : targetDay;

    if (fromDate > lastDay) {
      return res.status(400).json({
        error: { message: `from (${fromDate.toISOString().slice(0, 10)}) is after to (${lastDay.toISOString().slice(0, 10)})` },
      });
    }

    // Yahoo's period2 is exclusive, so ask for the day after the last one wanted.
    const toDate = new Date(lastDay.getTime() + 24 * 60 * 60 * 1000);
    const holdings = await prisma.investmentHolding.findMany({
      where: openHoldingWhere,
      select: { ticker: true, coinGeckoId: true },
    });
    let tickers = [...new Set(holdings.map((h) => h.ticker))];
    if (tickers.length === 0) return res.json({ upserted: 0, tickers: [] });

    const requested = range.data.tickers
      ?.split(",")
      .map((t) => t.trim().toUpperCase())
      .filter(Boolean);
    if (requested && requested.length > 0) {
      const held = new Set(tickers);
      const unknown = requested.filter((t) => !held.has(t));
      tickers = requested.filter((t) => held.has(t));
      if (tickers.length === 0) {
        return res.status(400).json({
          error: { message: `none of the requested tickers are held: ${requested.join(", ")}` },
        });
      }
      if (unknown.length > 0) {
        console.warn(`[backfill-history] ignoring tickers with no holding: ${unknown.join(", ")}`);
      }
    }

    // Crypto has to go to CoinGecko, and not merely because Yahoo is the wrong
    // source for it: Yahoo *serves* these symbols, as entirely different listed
    // securities. BTC is Grayscale's Bitcoin Mini Trust, ETH its Ethereum one,
    // LTC is LTC Properties. Sending them to Yahoo returns real, plausible-looking
    // prices for the wrong instrument — and since this route overwrites, it
    // replaced correct CoinGecko history with equity closes two orders of
    // magnitude off, which then read as a $18k one-day gain.
    const coinGeckoIdByTicker = new Map<string, string>();
    for (const h of holdings) {
      if (h.coinGeckoId && !coinGeckoIdByTicker.has(h.ticker)) {
        coinGeckoIdByTicker.set(h.ticker, h.coinGeckoId);
      }
    }

    console.log(
      `[backfill-history] ${fromDate.toISOString().slice(0, 10)} → ` +
      `${lastDay.toISOString().slice(0, 10)}, ${tickers.length} ticker(s)` +
      (requested ? ` (scoped: ${tickers.join(", ")})` : ""),
    );

    const summary: Array<{ ticker: string; upserted: number }> = [];
    let totalUpserted = 0;

    for (const ticker of tickers) {
      const coinGeckoId = coinGeckoIdByTicker.get(ticker);
      let points: HistoryPoint[];

      if (coinGeckoId) {
        // CoinGecko's market chart is length-based rather than a date range, so
        // ask for enough days to reach `fromDate` and discard the rest.
        const span = Math.ceil((lastDay.getTime() - fromDate.getTime()) / (24 * 60 * 60 * 1000)) + 2;
        const all = await getMarketChart(coinGeckoId, Math.min(span, 365));
        points = all.filter((p) => p.date >= fromDate && p.date <= lastDay);
      } else {
        // Yahoo returns bars outside the window it was asked for — notably the
        // live, partial one for the current day — so bound them to the requested
        // range. The writer enforces the session rules on top of that.
        const fetched = await fetchYahooHistory(ticker, fromDate, toDate);
        points = fetched.filter((p) => p.date <= lastDay);
      }

      // Overwrite rather than fill: correcting rows that are present but wrong is
      // the whole point of this route, and the reason fillPriceGaps cannot do it.
      const count = await writeTickerHistory(ticker, points, {
        isCrypto: coinGeckoId != null,
        mode: "overwrite",
      });
      totalUpserted += count;
      summary.push({ ticker, upserted: count });
      await new Promise((r) => setTimeout(r, 200));
    }

    res.json({
      // Echo the resolved range: `to` may have been clamped to the last settled
      // session, so this is what actually ran rather than what was asked for.
      from: fromDate.toISOString().slice(0, 10),
      to: lastDay.toISOString().slice(0, 10),
      upserted: totalUpserted,
      tickers: summary,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: { message: "Failed to backfill price history" } });
  }
});

// ── GET /api/investments/prices/status ────────────────────────────────────
// Returns current price cache status for all tracked tickers
// NOTE: must be declared before /prices/:ticker to avoid route conflict

investmentRoutes.get("/prices/status", async (_req, res) => {
  try {
    const prices = await prisma.tickerPrice.findMany({
      orderBy: { ticker: "asc" },
    });
    res.json(prices.map((p) => ({
      ticker: p.ticker,
      price: parseFloat(p.price.toString()),
      priceDate: p.priceDate,
      updatedAt: p.updatedAt,
    })));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: { message: "Failed to fetch price status" } });
  }
});

// ── GET /api/investments/prices/:ticker ───────────────────────────────────
// Returns the current (or historical) price for a single ticker.
// Optional ?date=YYYY-MM-DD returns the closing price for that date via Tiingo.
// Without ?date, returns the cached or freshly fetched last settled close.

investmentRoutes.get("/prices/:ticker", async (req, res) => {
  const ticker = req.params.ticker.toUpperCase();
  const dateParam = (req.query.date as string | undefined)?.trim();
  // Optional: caller can supply the CoinGecko ID directly (e.g. before a holding
  // is saved to the DB) so we never accidentally fall back to Yahoo Finance.
  const coinGeckoIdParam = (req.query.coinGeckoId as string | undefined)?.trim() || null;

  // ── Historical price lookup (Yahoo Finance) ───────────────────────────────
  if (dateParam) {
    const price = await fetchYahooClosingPrice(ticker, dateParam);
    if (price == null) {
      return res.status(404).json({
        error: { message: `No price data found for ${ticker} on or before ${dateParam}` },
      });
    }
    return res.json({ ticker, price, priceDate: dateParam });
  }

  // ── Current price (cached or fetched) ────────────────────────────────────
  try {
    // Resolve whether this is a crypto ticker.
    // Priority: explicit coinGeckoId query param → DB lookup on existing holding.
    // The query param path handles the "add new holding" flow where no DB row
    // exists yet and we must not fall through to Yahoo Finance (which would
    // return a completely unrelated asset with the same symbol, e.g. "BTC" →
    // Grayscale Bitcoin Mini Trust).
    const resolvedCoinGeckoId =
      coinGeckoIdParam ??
      (await prisma.investmentHolding.findFirst({
        where: { ticker, coinGeckoId: { not: null } },
        select: { coinGeckoId: true },
      }))?.coinGeckoId ??
      null;

    const isCrypto = !!resolvedCoinGeckoId;

    // Return cached price if it's still fresh
    const existing = await prisma.tickerPrice.findUnique({ where: { ticker } });
    // A pinned stable-NAV instrument has no quote to fetch, and fetching one here
    // would overwrite priceSource back to YAHOO and un-pin it.
    if (existing && isPinnedPrice(existing.ticker, existing.priceSource)) {
      return res.json({
        ticker,
        price: parseFloat(existing.price.toString()),
        priceDate: existing.priceDate,
      });
    }
    if (existing) {
      // Every price here — settled close or crypto's daily snapshot — only moves
      // at the 8 PM ET cutoff, so this is the refresh routes' staleness rule.
      const fresh = !isTickerStale(existing.updatedAt, new Date());
      if (fresh) {
        return res.json({
          ticker,
          price: parseFloat(existing.price.toString()),
          priceDate: existing.priceDate,
        });
      }
    }

    let price: number;
    let priceDate: Date;
    let priceSource: string;

    if (isCrypto && resolvedCoinGeckoId) {
      // The newest 00:00 UTC snapshot, same as the refresh routes — a live quote
      // here would leave this one holding priced at a different instant.
      const coinPrice = await getDailySnapshot(resolvedCoinGeckoId, Date.now());
      if (!coinPrice) {
        return res.status(404).json({ error: { message: "Price not available for " + ticker } });
      }
      price = coinPrice.price;
      priceDate = coinPrice.updatedAt;
      priceSource = "COINGECKO";
    } else {
      // The last settled close, same as the refresh routes.
      const priceData = await fetchYahooSettledClose(ticker, lastSettledSessionClose());
      if (!priceData) {
        return res.status(404).json({ error: { message: "Price not available for " + ticker } });
      }
      price = priceData.price;
      priceDate = priceData.priceDate;
      priceSource = "YAHOO";
    }

    const record = await prisma.tickerPrice.upsert({
      where: { ticker },
      create: { ticker, price, priceDate, priceSource, updatedAt: new Date() },
      update: { price, priceDate, priceSource, updatedAt: new Date() },
    });

    res.json({
      ticker,
      price: parseFloat(record.price.toString()),
      priceDate: record.priceDate,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: { message: "Failed to fetch price" } });
  }
});

// ── POST /api/investments/qfx-import/:accountId ──────────────────────────
// Accepts a list of parsed QFX transactions (parsed client-side via DOMParser)
// and upserts them into QfxTransaction using FITID for deduplication so
// overlapping date-range re-imports are safe. Only valid for managed accounts.
// Also accepts an optional cashBalance to update the account's settlement cash.

const qfxTransactionSchema = z.object({
  fitId: z.string().min(1),
  ticker: z.string().min(1),
  type: z.enum(["BUY", "SELL", "REINVEST"]),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  shares: z.number().nonnegative(),
  pricePerShare: z.number().nonnegative(), // 0 is valid for stock splits
  total: z.number(),
});

const qfxImportSchema = z.object({
  transactions: z.array(qfxTransactionSchema),
  cashBalance: z.number().nullable().optional(),
  // The file's statement date (DTASOF), "YYYY-MM-DD": the day cashBalance is as of.
  cashBalanceAsOf: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

// Cost basis rolled forward through QFX trades, from a starting position:
// buys and reinvestments add what was paid, sells remove shares at the running
// average, and a position sold to zero starts over. QFX positions carry no cost
// basis, so the trades (plus any cost the user entered) are the only source.
type QfxCostTrade = { type: string; date: Date; shares: number; pricePerShare: number; total: number };
function rollQfxCost(start: { shares: number; cost: number }, trades: QfxCostTrade[]): { shares: number; cost: number } {
  let { shares, cost } = start;
  const ordered = [...trades]
    // Same-day buys before sells, so a sell never runs ahead of its shares.
    .sort((a, b) => a.date.getTime() - b.date.getTime() || (a.type === "SELL" ? 1 : 0) - (b.type === "SELL" ? 1 : 0));
  for (const t of ordered) {
    if (t.type === "SELL") {
      if (shares > 0) cost -= (cost / shares) * Math.min(t.shares, shares);
      shares -= t.shares;
      if (shares < 0.000001) { shares = 0; cost = 0; }
    } else {
      const paid = Math.abs(t.total);
      cost += paid > 0 ? paid : t.shares * t.pricePerShare;
      shares += t.shares;
    }
  }
  return { shares, cost };
}

const toCostTrade = (t: { type: string; date: Date; shares: Prisma.Decimal | number; pricePerShare: Prisma.Decimal | number; total: Prisma.Decimal | number }): QfxCostTrade => ({
  type: t.type,
  date: t.date,
  shares: Number(t.shares.toString()),
  pricePerShare: Number(t.pricePerShare.toString()),
  total: Number(t.total.toString()),
});

investmentRoutes.post("/qfx-import/:accountId", async (req, res) => {
  try {
    const userId = getUserId(req);
    const { accountId } = req.params;
    const account = await prisma.account.findFirst({
      where: { id: accountId, isActive: true, type: "INVESTMENT", isManaged: true, userId },
    });
    if (!account) {
      return res.status(404).json({ error: { message: "Managed investment account not found" } });
    }

    const body = qfxImportSchema.parse(req.body);
    const { transactions, cashBalance, cashBalanceAsOf } = body;

    // Upsert all transactions — skip duplicates by (accountId, fitId)
    const rows = transactions.map((t) => ({
      accountId,
      fitId: t.fitId,
      ticker: t.ticker,
      type: t.type as "BUY" | "SELL" | "REINVEST",
      date: new Date(t.date),
      shares: t.shares,
      pricePerShare: t.pricePerShare,
      total: t.total,
    }));

    // Which trades this file adds, found before inserting: they are rolled into
    // each holding's current cost, which already includes every earlier import.
    const knownFitIds = new Set(
      (await prisma.qfxTransaction.findMany({
        where: { accountId, fitId: { in: rows.map((r) => r.fitId) } },
        select: { fitId: true },
      })).map((r) => r.fitId),
    );
    const newTradesByTicker = new Map<string, QfxCostTrade[]>();
    for (const r of rows) {
      if (knownFitIds.has(r.fitId)) continue;
      knownFitIds.add(r.fitId); // a FITID repeated within the file is inserted once
      const list = newTradesByTicker.get(r.ticker) ?? [];
      list.push(toCostTrade(r));
      newTradesByTicker.set(r.ticker, list);
    }

    const result = await prisma.qfxTransaction.createMany({
      data: rows,
      skipDuplicates: true,
    });

    // Optionally update the account's settlement cash balance
    if (cashBalance != null) {
      await prisma.$transaction(async (tx) => {
        await tx.account.update({
          where: { id: accountId },
          data: { cashBalance, cashBalanceUpdatedAt: new Date() },
        });
        await recordCashBalance(tx, accountId, clientDayOr(cashBalanceAsOf), "QFX_IMPORT");
      });
    }

    // Sync managed lots from the full QFX transaction history so the holdings
    // table always reflects the current cumulative position. We read all records
    // (not just the new ones) so that re-importing a duplicate file still repairs
    // any stale lots.
    const allQfxTxns = await prisma.qfxTransaction.findMany({ where: { accountId } });
    const netSharesMap = new Map<string, number>();
    for (const t of allQfxTxns) {
      const prev = netSharesMap.get(t.ticker) ?? 0;
      const delta = parseFloat(t.shares.toString()) * (t.type === "SELL" ? -1 : 1);
      netSharesMap.set(t.ticker, prev + delta);
    }

    for (const [ticker, netShares] of netSharesMap) {
      if (netShares < 0.000001) {
        // Position fully sold — drop the managed lot but keep the holding row so
        // its dividend history and pending dividends stay linked, and it is
        // reused if the ticker is bought back (see openHoldingWhere).
        const closed = await prisma.investmentHolding.findFirst({
          where: { accountId, ticker },
          select: { id: true, instrumentId: true },
        });
        if (closed) {
          await prisma.investmentLot.deleteMany({ where: { holdingId: closed.id, acquiredDate: null } });
          await deactivateIfOrphaned(prisma, closed.instrumentId);
        }
        continue;
      }

      const existing = await prisma.investmentHolding.findFirst({
        where: { accountId, ticker },
        include: { lots: { where: { acquiredDate: null }, take: 1 } },
      });

      let holdingId: string;
      // With a cost on the position (entered by the user or carried from the
      // last import), start from it and roll in only this file's new trades.
      // With none (a new ticker, a reopened position, or a lot still at the old
      // $0 placeholder) rebuild the cost from the full trade history.
      const lot = existing?.lots[0];
      const lotShares = lot ? Number(lot.quantity.toString()) : 0;
      const lotCostPerShare = lot ? Number(lot.costPerShare.toString()) : 0;
      const rolled = lotShares > 0 && lotCostPerShare > 0
        ? rollQfxCost({ shares: lotShares, cost: lotShares * lotCostPerShare }, newTradesByTicker.get(ticker) ?? [])
        : rollQfxCost({ shares: 0, cost: 0 }, allQfxTxns.filter((t) => t.ticker === ticker).map(toCostTrade));
      const costPerShare = rolled.shares > 0 ? rolled.cost / rolled.shares : 0;

      if (existing) {
        holdingId = existing.id;
        if (!existing.lots[0] && existing.instrumentId) {
          // Reopening a previously closed position — its instrument may have
          // been deactivated when the last lot was removed.
          await prisma.instrument.update({ where: { id: existing.instrumentId }, data: { isActive: true } });
        }
      } else {
        const instrumentId = await resolveInstrumentId(ticker, ticker);
        const created = await prisma.investmentHolding.create({
          data: { accountId, ticker, name: ticker, instrumentId },
        });
        holdingId = created.id;
      }

      await prisma.$transaction([
        prisma.investmentLot.deleteMany({ where: { holdingId, acquiredDate: null } }),
        prisma.investmentLot.create({ data: { holdingId, quantity: netShares, costPerShare, acquiredDate: null } }),
      ]);
      await refreshTickerPrice(ticker);
    }

    // The trades are saved by now, so a failure here must not fail the import;
    // the next dividend scan runs the same check.
    try {
      await recheckManagedPendingDividends(accountId);
    } catch (err) {
      console.error("Pending dividend recheck after QFX import failed", err);
    }

    res.json({ imported: result.count, total: transactions.length });
  } catch (err) {
    if (err instanceof z.ZodError) {
      return res.status(400).json({ error: { message: err.errors[0]?.message } });
    }
    console.error(err);
    res.status(500).json({ error: { message: "Failed to import QFX transactions" } });
  }
});

// ── GET /api/investments/qfx-last-date/:accountId ────────────────────────
// Returns the date of the most recent QFX transaction for the account so the
// UI can tell the user what date range to export from Wealthfront next time.

investmentRoutes.get("/qfx-last-date/:accountId", async (req, res) => {
  try {
    const userId = getUserId(req);
    const { accountId } = req.params;
    const account = await prisma.account.findFirst({
      where: { id: accountId, isActive: true, type: "INVESTMENT", isManaged: true, userId },
    });
    if (!account) return res.status(404).json({ error: { message: "Account not found" } });

    const latest = await prisma.qfxTransaction.findFirst({
      where: { accountId },
      orderBy: { date: "desc" },
      select: { date: true },
    });

    res.json({ lastDate: latest ? latest.date.toISOString() : null });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: { message: "Failed to fetch last QFX date" } });
  }
});

// ── GET /api/investments/growth/:accountId ────────────────────────────────
// Returns a daily time-series of portfolio market value for an investment
// account. Triggers a lazy gap-fill before computing so the series always
// extends through the most recent trading day.
//
// Self-directed accounts: reconstructs positions from lot-level purchase
// history + SALE activities. Returns both marketValue and costBasis.
//   For each date D: position = remaining lots acquired ≤ D + shares from
//   future sales added back (handles partial/full liquidations).
//
// Managed accounts (isManaged = true): reconstructs positions from imported
// QFX transactions using a forward-accumulation approach. Returns marketValue
// only (costBasis is omitted — lot matching is unreliable for robo accounts).
//   For each date D: position = cumulative buys/reinvests - cumulative sells ≤ D.

investmentRoutes.get("/growth/:accountId", async (req, res) => {
  try {
    const userId = getUserId(req);
    const { accountId } = req.params;

    const account = await prisma.account.findFirst({
      where: { id: accountId, isActive: true, type: "INVESTMENT", userId },
    });
    if (!account) return res.status(404).json({ error: { message: "Account not found" } });

    // ── Managed account path ──────────────────────────────────────────────
    if (account.isManaged) {
      const qfxTxns = await prisma.qfxTransaction.findMany({
        where: { accountId },
        orderBy: { date: "asc" },
      });

      if (qfxTxns.length === 0) return res.json({ points: [] });

      const allTickers = [...new Set(qfxTxns.map((t) => t.ticker))];
      await fillPriceGaps(allTickers);

      const earliestDate = qfxTxns[0].date;
      const priceRows = await prisma.tickerPriceHistory.findMany({
        where: { ticker: { in: allTickers }, date: { gte: earliestDate } },
        orderBy: { date: "asc" },
      });
      if (priceRows.length === 0) return res.json({ points: [] });

      const pricesByTicker = new Map<string, Array<{ date: Date; closePrice: number }>>();
      for (const row of priceRows) {
        if (!pricesByTicker.has(row.ticker)) pricesByTicker.set(row.ticker, []);
        pricesByTicker.get(row.ticker)!.push({
          date: row.date,
          closePrice: parseFloat(row.closePrice.toString()),
        });
      }

      const effectiveDate = effectiveLastTradingDay();
      const dateSet = new Set<string>();
      for (const rows of pricesByTicker.values()) {
        for (const r of rows) {
          if (r.date <= effectiveDate) dateSet.add(r.date.toISOString());
        }
      }
      const sortedDates = [...dateSet].sort();

      function priceAsOf(ticker: string, asOf: Date): number | null {
        const prices = pricesByTicker.get(ticker);
        if (!prices) return null;
        let best: number | null = null;
        for (const p of prices) {
          if (p.date <= asOf) best = p.closePrice;
          else break;
        }
        return best;
      }

      // Parse transactions once into typed objects with numeric shares
      type QfxTxn = { date: Date; ticker: string; type: "BUY" | "SELL" | "REINVEST"; shares: number; pricePerShare: number; total: number };
      const parsedTxns: QfxTxn[] = qfxTxns.map((t) => ({
        date: t.date,
        ticker: t.ticker,
        type: t.type as "BUY" | "SELL" | "REINVEST",
        shares: parseFloat(t.shares.toString()),
        pricePerShare: parseFloat(t.pricePerShare.toString()),
        total: parseFloat(t.total.toString()),
      }));

      type ManagedEventRecord = { type: "BUY" | "SELL"; ticker: string; shares: number; pricePerShare: number | null; netAmount: number };
      const rawEventsByDate = new Map<string, ManagedEventRecord[]>();
      for (const t of parsedTxns) {
        const dateKey = t.date.toISOString().split("T")[0];
        if (!rawEventsByDate.has(dateKey)) rawEventsByDate.set(dateKey, []);
        rawEventsByDate.get(dateKey)!.push({
          type: t.type === "SELL" ? "SELL" : "BUY",
          ticker: t.ticker,
          shares: t.shares,
          pricePerShare: t.pricePerShare,
          netAmount: Math.abs(t.total),
        });
      }

      const points: Array<{
        date: string;
        marketValue: number;
        costBasis: null;
        unrealizedGain: null;
        unrealizedGainPct: null;
        events?: ManagedEventRecord[];
      }> = [];

      // Pre-sort transactions by date and build a running-shares map so we
      // don't re-scan all transactions for every chart date (O(n) not O(n²)).
      let txnIdx = 0;
      const runningShares = new Map<string, number>(); // ticker → cumulative shares
      for (const ticker of allTickers) runningShares.set(ticker, 0);

      for (const dateStr of sortedDates) {
        const asOf = new Date(dateStr);

        // Advance the running totals for all transactions up to this date
        while (txnIdx < parsedTxns.length && parsedTxns[txnIdx].date <= asOf) {
          const t = parsedTxns[txnIdx];
          const prev = runningShares.get(t.ticker) ?? 0;
          runningShares.set(t.ticker, prev + (t.type === "SELL" ? -t.shares : t.shares));
          txnIdx++;
        }

        let marketValue = 0;
        let hasPrice = false;

        for (const ticker of allTickers) {
          const qty = runningShares.get(ticker) ?? 0;
          if (qty <= 0.000001) continue;

          const price = priceAsOf(ticker, asOf);
          if (price == null) continue;
          hasPrice = true;
          marketValue += qty * price;
        }

        if (!hasPrice) continue;

        points.push({
          date: asOf.toISOString().split("T")[0],
          marketValue: Math.round(marketValue * 100) / 100,
          costBasis: null,
          unrealizedGain: null,
          unrealizedGainPct: null,
        });
      }

      // Snap events to chart dates
      const chartDateList = points.map((p) => p.date).sort();
      const chartDateSet = new Set(chartDateList);
      const eventsByChartDate = new Map<string, ManagedEventRecord[]>();
      for (const [eventDate, events] of rawEventsByDate) {
        let snapDate: string | undefined;
        if (chartDateSet.has(eventDate)) {
          snapDate = eventDate;
        } else {
          for (const d of chartDateList) {
            if (d <= eventDate) snapDate = d;
            else break;
          }
        }
        if (!snapDate) continue;
        if (!eventsByChartDate.has(snapDate)) eventsByChartDate.set(snapDate, []);
        eventsByChartDate.get(snapDate)!.push(...events);
      }
      for (const point of points) {
        const events = eventsByChartDate.get(point.date);
        if (events?.length) point.events = events;
      }

      return res.json({ points });
    }

    // ── Self-directed account path ────────────────────────────────────────

    // Shares and cost basis held on a past day are rebuilt by rolling today's lots
    // back through every later purchase, sale, and in-kind transfer. Counting
    // "lots acquired by then + shares sold since" instead would treat shares that
    // were bought *and* sold after that day as held on it: once fully sold, a
    // lot is deleted and only its sale remains.
    const holdings = await prisma.investmentHolding.findMany({
      where: { accountId },
      include: { lots: { where: { acquiredDate: { not: null } } } },
    });

    const [activities, transferRows] = await Promise.all([
      prisma.investmentActivity.findMany({
        where: { accountId, type: { in: ["PURCHASE", "SALE"] }, shares: { not: null } },
        orderBy: { date: "asc" },
      }),
      // Both sides of every transfer touching this account: the pair's earlier
      // row is the source, which is how direction is told apart.
      prisma.investmentActivity.findMany({
        where: { type: "TRANSFER", shares: { not: null }, OR: [{ accountId }, { transferAccountId: accountId }] },
        orderBy: { createdAt: "asc" },
      }),
    ]);
    const saleActivities = activities.filter((a) => a.type === "SALE");

    type Change = { date: Date; shares: number; basis: number };
    const changesByTicker = new Map<string, Change[]>();
    const addChange = (ticker: string, c: Change) =>
      (changesByTicker.get(ticker) ?? changesByTicker.set(ticker, []).get(ticker)!).push(c);
    for (const a of activities) {
      const shares = parseFloat(a.shares!.toString());
      if (a.type === "PURCHASE") {
        addChange(a.ticker, { date: a.date, shares, basis: parseFloat(a.amount.toString()) });
      } else {
        addChange(a.ticker, { date: a.date, shares: -shares, basis: -(a.costBasis ? parseFloat(a.costBasis.toString()) : 0) });
      }
    }
    const transferPairs = new Map<string, typeof transferRows>();
    for (const t of transferRows) {
      const key = [t.date.toISOString(), t.ticker, t.shares!.toString(), [t.accountId, t.transferAccountId].sort().join("|")].join("/");
      (transferPairs.get(key) ?? transferPairs.set(key, []).get(key)!).push(t);
    }
    for (const rows of transferPairs.values()) {
      for (let i = 0; i + 1 < rows.length; i += 2) {
        const [out, into] = [rows[i], rows[i + 1]];
        const shares = parseFloat(out.shares!.toString());
        const basis = out.costBasis ? parseFloat(out.costBasis.toString()) : 0;
        if (out.accountId === accountId) addChange(out.ticker, { date: out.date, shares: -shares, basis: -basis });
        if (into.accountId === accountId) addChange(into.ticker, { date: into.date, shares, basis });
      }
    }

    // Today's position per ticker, from the remaining lots
    const currentByTicker = new Map<string, { qty: number; basis: number }>();
    for (const h of holdings) {
      if (h.lots.length === 0) continue;
      currentByTicker.set(h.ticker, {
        qty: h.lots.reduce((s, l) => s + parseFloat(l.quantity.toString()), 0),
        basis: h.lots.reduce((s, l) => s + parseFloat(l.quantity.toString()) * parseFloat(l.costPerShare.toString()), 0),
      });
    }

    // All tickers to chart: those held now OR traded or moved here at some point
    const allTickers = [...new Set([...currentByTicker.keys(), ...changesByTicker.keys()])];

    if (allTickers.length === 0) return res.json({ points: [] });

    // Build coinGeckoId map for crypto holdings in this account
    const coinGeckoIdByTickerGrowth = new Map<string, string>();
    for (const h of holdings) {
      if (h.coinGeckoId) coinGeckoIdByTickerGrowth.set(h.ticker, h.coinGeckoId);
    }

    // A ticker no longer held is here only for the window it was held, which
    // ends at its last sale or transfer out — the reconstructed quantity is zero
    // after that, so no later price is ever read. Cap the fill there instead of
    // topping these up to the present every time the chart is opened. Assigned
    // puts leave a trail of these, and they would otherwise be refreshed forever.
    const fillCeilings = new Map<string, Date>();
    for (const [ticker, changes] of changesByTicker) {
      if (currentByTicker.has(ticker)) continue;
      const lastExit = changes.filter((c) => c.shares < 0).reduce<Date | null>((a, c) => (!a || c.date > a ? c.date : a), null);
      if (lastExit) fillCeilings.set(ticker, new Date(etDayStartMs(lastExit.getTime())));
    }

    // Lazy gap-fill: bring price history current before computing
    await fillPriceGaps(allTickers, coinGeckoIdByTickerGrowth, fillCeilings);

    // Earliest date: the first recorded change, or the first remaining lot when
    // a lot predates every record (e.g. one entered before activities existed)
    const candidateDates = [
      ...[...changesByTicker.values()].flat().map((c) => c.date),
      ...holdings.flatMap((h) => h.lots.map((l) => l.acquiredDate!)),
    ];
    const earliestDate = candidateDates.length > 0
      ? candidateDates.reduce((min, d) => (d < min ? d : min))
      : null;

    if (!earliestDate) return res.json({ points: [] });

    // Load all relevant price history from DB
    const priceRows = await prisma.tickerPriceHistory.findMany({
      where: { ticker: { in: allTickers }, date: { gte: earliestDate } },
      orderBy: { date: "asc" },
    });

    if (priceRows.length === 0) return res.json({ points: [] });

    // Build per-ticker sorted price series
    const pricesByTicker = new Map<string, Array<{ date: Date; closePrice: number }>>();
    for (const row of priceRows) {
      if (!pricesByTicker.has(row.ticker)) pricesByTicker.set(row.ticker, []);
      pricesByTicker.get(row.ticker)!.push({
        date: row.date,
        closePrice: parseFloat(row.closePrice.toString()),
      });
    }

    // The effective last trading day is the most recent day whose prices have
    // settled (i.e. it's past 8 PM ET). Before that cutoff, today's prices
    // aren't considered final, so we stop the chart at the previous trading day.
    // TickerPriceHistory is always consistent with this: fillPriceGaps only
    // writes up to effectiveLastTradingDay, and refreshPrices upserts today's
    // row into TickerPriceHistory at the same time as TickerPrice, so the chart
    // and header are always reading from the same source of truth.
    const effectiveDate = effectiveLastTradingDay();

    // Union of all dates across all tickers, capped at the effective last trading
    // day so we never render data points for days whose prices haven't settled yet.
    const dateSet = new Set<string>();
    for (const rows of pricesByTicker.values()) {
      for (const r of rows) {
        if (r.date <= effectiveDate) dateSet.add(r.date.toISOString());
      }
    }
    const sortedDates = [...dateSet].sort();

    // Returns the most recent known price for a ticker on or before `asOf`
    function priceAsOf(ticker: string, asOf: Date): number | null {
      const prices = pricesByTicker.get(ticker);
      if (!prices) return null;
      let best: number | null = null;
      for (const p of prices) {
        if (p.date <= asOf) best = p.closePrice;
        else break;
      }
      return best;
    }

    // Transaction event records (buy/sell markers on the chart)
    type EventRecord = {
      type: "BUY" | "SELL";
      ticker: string;
      shares: number;
      pricePerShare: number | null;
      netAmount: number;
    };

    // Compute the series
    const points: Array<{
      date: string;
      marketValue: number;
      costBasis: number;
      unrealizedGain: number;
      unrealizedGainPct: number;
      events?: EventRecord[];
    }> = [];

    // Activity dates are stored at various instants within their calendar day,
    // so compare calendar days rather than instants.
    const dayOfDate = (d: Date) => d.toISOString().slice(0, 10);

    for (const dateStr of sortedDates) {
      const asOf = new Date(dateStr);
      const asOfDay = dayOfDate(asOf);
      let marketValue = 0;
      let totalCostBasis = 0;
      let hasPrice = false;

      for (const ticker of allTickers) {
        const current = currentByTicker.get(ticker) ?? { qty: 0, basis: 0 };
        let qty = current.qty;
        let basis = current.basis;
        // Undo every change made after this day
        for (const c of changesByTicker.get(ticker) ?? []) {
          if (dayOfDate(c.date) > asOfDay) {
            qty -= c.shares;
            basis -= c.basis;
          }
        }

        if (qty <= 0.000001) continue;

        const price = priceAsOf(ticker, asOf);
        if (price == null) continue;
        hasPrice = true;

        marketValue += qty * price;
        totalCostBasis += basis;
      }

      if (!hasPrice) continue;

      const unrealizedGain = marketValue - totalCostBasis;
      const unrealizedGainPct = totalCostBasis > 0 ? (unrealizedGain / totalCostBasis) * 100 : 0;

      points.push({
        date: asOf.toISOString().split("T")[0],
        marketValue: Math.round(marketValue * 100) / 100,
        costBasis: Math.round(totalCostBasis * 100) / 100,
        unrealizedGain: Math.round(unrealizedGain * 100) / 100,
        unrealizedGainPct: Math.round(unrealizedGainPct * 100) / 100,
      });
    }

    // ── Attach transaction events to chart points ─────────────────────────
    // Buy events come from PURCHASE activities (persisted on lot creation, survive lot deletion).
    // Sell events come from SALE activities. Events on non-trading days are snapped to the
    // nearest preceding chart date.
    const purchaseActivities = await prisma.investmentActivity.findMany({
      where: { accountId, type: "PURCHASE" },
      orderBy: { date: "asc" },
    });

    const rawEventsByDate = new Map<string, EventRecord[]>();

    for (const act of purchaseActivities) {
      if (act.shares == null) continue;
      const dateKey = act.date.toISOString().split("T")[0];
      if (!rawEventsByDate.has(dateKey)) rawEventsByDate.set(dateKey, []);
      rawEventsByDate.get(dateKey)!.push({
        type: "BUY",
        ticker: act.ticker,
        shares: parseFloat(act.shares.toString()),
        pricePerShare: act.pricePerShare ? parseFloat(act.pricePerShare.toString()) : null,
        netAmount: parseFloat(act.amount.toString()),
      });
    }

    for (const act of saleActivities) {
      if (act.shares == null) continue;
      const dateKey = act.date.toISOString().split("T")[0];
      if (!rawEventsByDate.has(dateKey)) rawEventsByDate.set(dateKey, []);
      rawEventsByDate.get(dateKey)!.push({
        type: "SELL",
        ticker: act.ticker,
        shares: parseFloat(act.shares.toString()),
        pricePerShare: act.pricePerShare ? parseFloat(act.pricePerShare.toString()) : null,
        netAmount: parseFloat(act.amount.toString()) - (act.fees ? parseFloat(act.fees.toString()) : 0),
      });
    }

    // Snap off-market-day events to nearest preceding chart date
    const chartDateList = points.map((p) => p.date).sort();
    const chartDateSet = new Set(chartDateList);
    const eventsByChartDate = new Map<string, EventRecord[]>();

    for (const [eventDate, events] of rawEventsByDate) {
      let snapDate: string | undefined;
      if (chartDateSet.has(eventDate)) {
        snapDate = eventDate;
      } else {
        for (const d of chartDateList) {
          if (d <= eventDate) snapDate = d;
          else break;
        }
      }
      if (!snapDate) continue; // event predates entire chart range
      if (!eventsByChartDate.has(snapDate)) eventsByChartDate.set(snapDate, []);
      eventsByChartDate.get(snapDate)!.push(...events);
    }

    for (const point of points) {
      const events = eventsByChartDate.get(point.date);
      if (events?.length) point.events = events;
    }

    res.json({ points });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: { message: "Failed to compute growth data" } });
  }
});

// ── POST /api/investments/qfx-dividends/:accountId ───────────────────────
// Creates InvestmentActivity (DIVIDEND) + Income records from QFX INCOME
// entries for a managed account. A dividend counts as cash received (and so as
// withdrawn, on the Withdrawals page and in Performance) only when the account
// is set to "Always pay as cash" at import time and the ticker is a holding;
// otherwise (e.g. TIMXX, the cash sweep fund, or a reinvesting account) it
// stays in the account. Uses a two-layer dedup strategy:
//   1. FITID check: activity notes field stores "QFX:{fitId}" — prevents
//      re-importing the same dividend from an overlapping QFX file.
//   2. Date proximity check: skips any dividend where a DIVIDEND activity
//      already exists for the same ticker within ±5 days — prevents creating
//      duplicates against records already confirmed via the Tiingo scan.

const qfxDividendSchema = z.object({
  fitId: z.string().min(1),
  ticker: z.string().min(1),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  total: z.number().positive(),
});

const qfxDividendsSchema = z.object({
  dividends: z.array(qfxDividendSchema),
});

investmentRoutes.post("/qfx-dividends/:accountId", async (req, res) => {
  try {
    const userId = getUserId(req);
    const { accountId } = req.params;
    const account = await prisma.account.findFirst({
      where: { id: accountId, isActive: true, type: "INVESTMENT", isManaged: true, userId },
    });
    if (!account) {
      return res.status(404).json({ error: { message: "Managed investment account not found" } });
    }

    const { dividends } = qfxDividendsSchema.parse(req.body);

    // Build ticker → holdingId map (null is valid — e.g. TIMXX has no holding row)
    const holdings = await prisma.investmentHolding.findMany({
      where: { accountId },
      select: { id: true, ticker: true },
    });
    const holdingByTicker = new Map(holdings.map((h) => [h.ticker, h.id]));
    const paysAsCash = account.dividendElection === "CASH";

    let imported = 0;
    let skipped = 0;

    for (const div of dividends) {
      const paymentDate = new Date(div.date);
      const fiveDays = 5 * 24 * 60 * 60 * 1000;

      // Layer 1: FITID check — was this exact QFX record already imported?
      const fitIdNote = `QFX:${div.fitId}`;
      const byFitId = await prisma.investmentActivity.findFirst({
        where: { accountId, ticker: div.ticker, type: "DIVIDEND", notes: fitIdNote },
      });
      if (byFitId) { skipped++; continue; }

      // Layer 2: date proximity check — does a DIVIDEND record already exist
      // within ±5 days for this ticker (catches Tiingo-confirmed records)?
      const byDate = await prisma.investmentActivity.findFirst({
        where: {
          accountId,
          ticker: div.ticker,
          type: "DIVIDEND",
          date: {
            gte: new Date(paymentDate.getTime() - fiveDays),
            lte: new Date(paymentDate.getTime() + fiveDays),
          },
        },
      });
      if (byDate) { skipped++; continue; }

      const holdingId = holdingByTicker.get(div.ticker) ?? null;

      await prisma.$transaction(async (tx) => {
        const activity = await tx.investmentActivity.create({
          data: {
            accountId,
            holdingId,
            ticker: div.ticker,
            type: "DIVIDEND",
            date: paymentDate,
            amount: div.total,
            notes: fitIdNote,
            updatedAt: new Date(),
          },
        });
        await tx.income.create({
          data: {
            accountId,
            amount: div.total,
            // Income dates are stored at local (Pacific) midnight, like every other income.
            date: parseLocalDate(div.date),
            source: div.ticker,
            subtype: "DIVIDEND",
            isCashReceived: paysAsCash && holdingId !== null,
            depositAccountId: defaultDepositAccountId(account, paysAsCash && holdingId !== null),
            depositDate: parseLocalDate(div.date),
            activityId: activity.id,
            updatedAt: new Date(),
          },
        });
      });

      imported++;
    }

    res.json({ imported, skipped });
  } catch (err) {
    if (err instanceof z.ZodError) {
      return res.status(400).json({ error: { message: err.errors[0]?.message } });
    }
    console.error(err);
    res.status(500).json({ error: { message: "Failed to import QFX dividends" } });
  }
});

// ── DELETE /api/investments/qfx-dividends/:activityId ────────────────────
// Deletes a QFX-imported DIVIDEND activity together with its linked Income
// record. Limited to imported dividends (notes = "QFX:{fitId}") — used to drop
// the imported copy when the same dividend was also confirmed manually.

investmentRoutes.delete("/qfx-dividends/:activityId", async (req, res) => {
  try {
    const userId = getUserId(req);
    const activity = await prisma.investmentActivity.findFirst({
      where: {
        id: req.params.activityId,
        type: "DIVIDEND",
        notes: { startsWith: "QFX:" },
        account: { userId },
      },
      select: { id: true },
    });
    if (!activity) {
      return res.status(404).json({ error: { message: "Imported dividend not found" } });
    }

    await prisma.$transaction([
      prisma.income.deleteMany({ where: { activityId: activity.id } }),
      prisma.investmentActivity.delete({ where: { id: activity.id } }),
    ]);
    res.status(204).send();
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: { message: "Failed to delete imported dividend" } });
  }
});

// ── Manual Investments CRUD ────────────────────────────────────────────────
// Non-public / private securities stored as a single market-value entry
// (no lots, no ticker lookup).

function serializeManual(m: {
  id: string; accountId: string; name: string; assetClass: string | null;
  totalCost: any; marketValue: any; createdAt: Date; updatedAt: Date;
}) {
  return {
    id: m.id,
    accountId: m.accountId,
    name: m.name,
    group: m.assetClass ?? null,
    totalCost: m.totalCost != null ? parseFloat(m.totalCost.toString()) : null,
    marketValue: parseFloat(m.marketValue.toString()),
    createdAt: m.createdAt,
    updatedAt: m.updatedAt,
  };
}

const createManualSchema = z.object({
  accountId: z.string(),
  name: z.string().min(1).max(200),
  group: z.string().max(100).nullable().optional(),
  totalCost: z.number().nonnegative().nullable().optional(),
  marketValue: z.number().nonnegative(),
  // Client's local "YYYY-MM-DD" the value is as of; dates its history row.
  asOfDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

const updateManualSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  group: z.string().max(100).nullable().optional(),
  totalCost: z.number().nonnegative().nullable().optional(),
  marketValue: z.number().nonnegative().optional(),
  asOfDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

// GET /api/investments/manual/:accountId
investmentRoutes.get("/manual/:accountId", async (req, res) => {
  try {
    const userId = getUserId(req);
    const account = await prisma.account.findFirst({
      where: { id: req.params.accountId, userId },
    });
    if (!account) return res.status(404).json({ error: { message: "Account not found" } });

    const entries = await prisma.manualInvestment.findMany({
      where: { accountId: req.params.accountId },
      orderBy: { createdAt: "asc" },
    });
    res.json(entries.map(serializeManual));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: { message: "Failed to fetch manual investments" } });
  }
});

// POST /api/investments/manual
investmentRoutes.post("/manual", async (req, res) => {
  try {
    const userId = getUserId(req);
    const body = createManualSchema.parse(req.body);
    const account = await prisma.account.findFirst({
      where: { id: body.accountId, isActive: true, type: "INVESTMENT", userId },
    });
    if (!account)
      return res.status(404).json({ error: { message: "Investment account not found" } });
    const entry = await prisma.$transaction(async (tx) => {
      const created = await tx.manualInvestment.create({
        data: {
          accountId: body.accountId,
          name: body.name,
          assetClass: body.group ?? null,
          totalCost: body.totalCost ?? null,
          marketValue: body.marketValue,
        },
      });
      await recordManualValuation(tx, created, clientDayOr(body.asOfDate), "MANUAL");
      return created;
    });
    res.status(201).json(serializeManual(entry));
  } catch (err) {
    if (err instanceof z.ZodError)
      return res.status(400).json({ error: { message: err.errors[0]?.message } });
    console.error(err);
    res.status(500).json({ error: { message: "Failed to create manual investment" } });
  }
});

// PUT /api/investments/manual/:id
investmentRoutes.put("/manual/:id", async (req, res) => {
  try {
    const userId = getUserId(req);
    const body = updateManualSchema.parse(req.body);

    const existing = await prisma.manualInvestment.findFirst({
      where: { id: req.params.id, account: { userId } },
    });
    if (!existing) return res.status(404).json({ error: { message: "Manual investment not found" } });

    const entry = await prisma.$transaction(async (tx) => {
      const updated = await tx.manualInvestment.update({
        where: { id: req.params.id },
        data: {
          name: body.name,
          assetClass: body.group,
          totalCost: body.totalCost,
          marketValue: body.marketValue,
        },
      });
      // Only a value or cost change is history; a rename or regroup is not.
      const num = (d: Prisma.Decimal | null) => (d != null ? Number(d) : null);
      if (
        num(updated.marketValue) !== num(existing.marketValue) ||
        num(updated.totalCost) !== num(existing.totalCost)
      ) {
        await recordManualValuation(tx, updated, clientDayOr(body.asOfDate), "MANUAL");
      }
      return updated;
    });
    res.json(serializeManual(entry));
  } catch (err) {
    if (err instanceof z.ZodError)
      return res.status(400).json({ error: { message: err.errors[0]?.message } });
    const e = err as any;
    if (e?.code === "P2025")
      return res.status(404).json({ error: { message: "Manual investment not found" } });
    console.error(err);
    res.status(500).json({ error: { message: "Failed to update manual investment" } });
  }
});

// DELETE /api/investments/manual/:id
investmentRoutes.delete("/manual/:id", async (req, res) => {
  try {
    const userId = getUserId(req);
    const manual = await prisma.manualInvestment.findFirst({
      where: { id: req.params.id, account: { userId } },
    });
    if (!manual) return res.status(404).json({ error: { message: "Manual investment not found" } });

    await prisma.$transaction(async (tx) => {
      // Close out its history with a REMOVED row (an exit at the previous row's
      // value); the delete then detaches the rows rather than dropping them.
      await recordManualValuation(
        tx,
        { ...manual, marketValue: 0, totalCost: 0 },
        clientDayOr(req.query.asOf),
        "REMOVED",
      );
      await tx.manualInvestment.delete({ where: { id: req.params.id } });
      await deactivateIfOrphaned(tx, manual?.instrumentId);
    });
    res.json({ success: true });
  } catch (err) {
    const e = err as any;
    if (e?.code === "P2025")
      return res.status(404).json({ error: { message: "Manual investment not found" } });
    console.error(err);
    res.status(500).json({ error: { message: "Failed to delete manual investment" } });
  }
});

// ── GET /api/investments/activity/:accountId ───────────────────────────────
// Returns all investment activity events for an account (sales, dividends)

export function serializeActivity(a: any) {
  return {
    id: a.id,
    accountId: a.accountId,
    holdingId: a.holdingId,
    ticker: a.ticker,
    type: a.type,
    date: a.date,
    shares: a.shares != null ? parseFloat(a.shares.toString()) : null,
    pricePerShare: a.pricePerShare != null ? parseFloat(a.pricePerShare.toString()) : null,
    amount: parseFloat(a.amount.toString()),
    fees: a.fees != null ? parseFloat(a.fees.toString()) : null,
    costBasis: a.costBasis != null ? parseFloat(a.costBasis.toString()) : null,
    shortTermGain: a.shortTermGain != null ? parseFloat(a.shortTermGain.toString()) : null,
    longTermGain: a.longTermGain != null ? parseFloat(a.longTermGain.toString()) : null,
    notes: a.notes,
    createdAt: a.createdAt,
    updatedAt: a.updatedAt,
  };
}

// PATCH /api/investments/activity/:id — correct pricePerShare and/or fees on a SALE activity.
// All other fields (shares, date, cost basis) are locked because the original lot breakdown is
// no longer available after the sale commits, making an exact re-computation impossible.
const patchSaleActivitySchema = z.object({
  pricePerShare: z.number().positive(),
  fees: z.number().nonnegative().optional(),
});

investmentRoutes.patch("/activity/:id", async (req, res) => {
  try {
    const userId = getUserId(req);
    const { id } = req.params;
    const body = patchSaleActivitySchema.parse(req.body);

    const activity = await prisma.investmentActivity.findFirst({
      where: { id, account: { userId } },
      include: { incomes: true },
    });
    if (!activity) return res.status(404).json({ error: { message: "Activity not found" } });
    if (activity.type !== "SALE")
      return res.status(400).json({ error: { message: "Only SALE activities can be edited" } });
    if (activity.shares == null)
      return res.status(400).json({ error: { message: "Activity is missing share count" } });

    const shares = parseFloat(activity.shares.toString());
    const costBasis = activity.costBasis != null ? parseFloat(activity.costBasis.toString()) : 0;
    const oldStGain = activity.shortTermGain != null ? parseFloat(activity.shortTermGain.toString()) : 0;
    const oldLtGain = activity.longTermGain != null ? parseFloat(activity.longTermGain.toString()) : 0;

    const newFees = body.fees ?? 0;
    const newGrossProceeds = Math.round(shares * body.pricePerShare * 100) / 100;
    const newNetProceeds = Math.round((newGrossProceeds - newFees) * 100) / 100;
    const newTotalGain = Math.round((newNetProceeds - costBasis) * 100) / 100;

    // Split newTotalGain into ST/LT using the same proportion as the original sale.
    // The per-lot share breakdown is not stored, so this proportional approach is the
    // best approximation available. For small price/fee corrections it is effectively exact.
    const oldTotalGain = oldStGain + oldLtGain;
    let newStGain: number;
    let newLtGain: number;
    if (Math.abs(oldTotalGain) < 0.005) {
      // Original was break-even — assign entirely to short-term as a safe default
      newStGain = newTotalGain;
      newLtGain = 0;
    } else {
      newStGain = Math.round((newTotalGain * (oldStGain / oldTotalGain)) * 100) / 100;
      newLtGain = Math.round((newTotalGain - newStGain) * 100) / 100;
    }

    const updated = await prisma.$transaction(async (tx) => {
      const act = await tx.investmentActivity.update({
        where: { id },
        data: {
          pricePerShare: body.pricePerShare,
          amount: newGrossProceeds,
          fees: newFees > 0 ? newFees : null,
          shortTermGain: newStGain,
          longTermGain: newLtGain,
          updatedAt: new Date(),
        },
      });

      // Keep linked Income records in sync (typically exactly one per SALE)
      for (const income of activity.incomes) {
        await tx.income.update({
          where: { id: income.id },
          data: {
            amount: newNetProceeds,
            taxableAmount: newTotalGain,
            updatedAt: new Date(),
          },
        });
      }

      return act;
    });

    res.json(serializeActivity(updated));
  } catch (err) {
    if (err instanceof z.ZodError)
      return res.status(400).json({ error: { message: err.errors[0]?.message } });
    console.error(err);
    res.status(500).json({ error: { message: "Failed to update activity" } });
  }
});

investmentRoutes.get("/activity/:accountId", async (req, res) => {
  try {
    const userId = getUserId(req);
    const { accountId } = req.params;
    const account = await prisma.account.findFirst({ where: { id: accountId, userId } });
    if (!account) return res.status(404).json({ error: { message: "Account not found" } });

    const activities = await prisma.investmentActivity.findMany({
      where: { accountId },
      orderBy: { date: "desc" },
    });

    res.json(activities.map(serializeActivity));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: { message: "Failed to fetch investment activity" } });
  }
});

// ── Shared sell logic ──────────────────────────────────────────────────────

const sellInputSchema = z.object({
  holdingId: z.string(),
  sharesToSell: z.number().positive(),
  pricePerShare: z.number().positive(),
  saleDate: z.string().transform((s) => new Date(s)),
  fees: z.number().nonnegative().default(0),
  // Either costBasisMethod OR lotAllocations must be provided (validated in handler)
  costBasisMethod: z.enum(["FIFO", "LIFO", "MIN_TAX", "MAX_GAIN"]).optional(),
  lotAllocations: z.array(z.object({
    lotId: z.string(),
    shares: z.number().positive(),
  })).optional(),
});

export interface LotAllocation {
  lotId: string;
  acquiredDate: Date | null;
  shares: number;
  costPerShare: number;
  termType: "SHORT" | "LONG";
  proceeds: number;
  costBasis: number;
  gain: number;
}

interface SellCalculation {
  lotBreakdown: LotAllocation[];
  grossProceeds: number;
  fees: number;
  netProceeds: number;
  totalCostBasis: number;
  stShares: number;
  ltShares: number;
  stGain: number;
  ltGain: number;
  totalGain: number;
}

export function computeSell(
  lots: { id: string; quantity: any; costPerShare: any; acquiredDate: Date | null }[],
  sharesToSell: number,
  pricePerShare: number,
  saleDate: Date,
  fees: number,
  costBasisMethod: "FIFO" | "LIFO" | "MIN_TAX" | "MAX_GAIN" | undefined,
  lotAllocations?: { lotId: string; shares: number }[]
): SellCalculation {
  const oneYearBeforeSale = new Date(
    saleDate.getFullYear() - 1,
    saleDate.getMonth(),
    saleDate.getDate()
  );

  // Build the ordered list of (lot, sharesFromLot) pairs
  type LotShare = { lot: typeof lots[0]; shares: number };
  let orderedAllocations: LotShare[];

  if (lotAllocations) {
    // Lot-level selection: use caller-specified allocations directly
    const lotMap = new Map(lots.map((l) => [l.id, l]));
    orderedAllocations = lotAllocations
      .filter((a) => a.shares > 0 && lotMap.has(a.lotId))
      .map((a) => ({ lot: lotMap.get(a.lotId)!, shares: a.shares }));
  } else {
    // Method-based: sort lots, then allocate greedily
    const sorted = [...lots].sort((a, b) => {
      const aCps = parseFloat(a.costPerShare.toString());
      const bCps = parseFloat(b.costPerShare.toString());
      switch (costBasisMethod) {
        case "FIFO": return (a.acquiredDate?.getTime() ?? Infinity) - (b.acquiredDate?.getTime() ?? Infinity);
        case "LIFO": return (b.acquiredDate?.getTime() ?? -Infinity) - (a.acquiredDate?.getTime() ?? -Infinity);
        case "MIN_TAX": return bCps - aCps;
        case "MAX_GAIN": return aCps - bCps;
        default: return 0;
      }
    });
    orderedAllocations = [];
    let remaining = sharesToSell;
    for (const lot of sorted) {
      if (remaining <= 0) break;
      const shares = Math.min(parseFloat(lot.quantity.toString()), remaining);
      orderedAllocations.push({ lot, shares });
      remaining -= shares;
    }
  }

  const lotBreakdown: LotAllocation[] = [];
  let stShares = 0;
  let ltShares = 0;
  let stCostBasis = 0;
  let ltCostBasis = 0;

  for (const { lot, shares } of orderedAllocations) {
    const lotCps = parseFloat(lot.costPerShare.toString());
    const isLongTerm = lot.acquiredDate != null && lot.acquiredDate <= oneYearBeforeSale;
    const lotProceeds = shares * pricePerShare;
    const lotCostBasis = shares * lotCps;
    const lotGain = lotProceeds - lotCostBasis;

    lotBreakdown.push({
      lotId: lot.id,
      acquiredDate: lot.acquiredDate,
      shares,
      costPerShare: lotCps,
      termType: isLongTerm ? "LONG" : "SHORT",
      proceeds: lotProceeds,
      costBasis: lotCostBasis,
      gain: lotGain,
    });

    if (isLongTerm) {
      ltShares += shares;
      ltCostBasis += lotCostBasis;
    } else {
      stShares += shares;
      stCostBasis += lotCostBasis;
    }
  }

  const totalSoldShares = lotAllocations
    ? orderedAllocations.reduce((s, a) => s + a.shares, 0)
    : sharesToSell;
  const grossProceeds = totalSoldShares * pricePerShare;
  const netProceeds = grossProceeds - fees;
  const totalCostBasis = stCostBasis + ltCostBasis;

  const stFees = totalSoldShares > 0 ? fees * (stShares / totalSoldShares) : 0;
  const ltFees = fees - stFees;
  const stGain = stShares > 0
    ? (stShares / totalSoldShares) * grossProceeds - stCostBasis - stFees
    : 0;
  const ltGain = ltShares > 0
    ? (ltShares / totalSoldShares) * grossProceeds - ltCostBasis - ltFees
    : 0;
  const totalGain = stGain + ltGain;

  return {
    lotBreakdown,
    grossProceeds,
    fees,
    netProceeds,
    totalCostBasis,
    stShares,
    ltShares,
    stGain,
    ltGain,
    totalGain,
  };
}

// ── POST /api/investments/sell/preview ────────────────────────────────────
// Computes the lot breakdown for a proposed sale without writing anything

investmentRoutes.post("/sell/preview", async (req, res) => {
  try {
    const userId = getUserId(req);
    const body = sellInputSchema.parse(req.body);
    if (!body.costBasisMethod && !body.lotAllocations) {
      return res.status(400).json({ error: { message: "Either costBasisMethod or lotAllocations must be provided" } });
    }

    const holding = await prisma.investmentHolding.findFirst({
      where: { id: body.holdingId, account: { userId } },
      include: { lots: true },
    });
    if (!holding) return res.status(404).json({ error: { message: "Holding not found" } });

    // Only lots acquired on or before the sale date are eligible
    const eligibleLots = holding.lots.filter(
      (l) => l.acquiredDate == null || l.acquiredDate <= body.saleDate
    );

    if (body.lotAllocations) {
      const eligibleIds = new Set(eligibleLots.map((l) => l.id));
      if (body.lotAllocations.some((a) => !eligibleIds.has(a.lotId))) {
        return res.status(400).json({
          error: { message: "One or more selected lots were purchased after the sale date and cannot be included in this sale." },
        });
      }
    }

    const totalQty = eligibleLots.reduce(
      (sum, l) => sum + parseFloat(l.quantity.toString()),
      0
    );
    const sharesToSell = body.lotAllocations
      ? body.lotAllocations.reduce((s, a) => s + a.shares, 0)
      : body.sharesToSell;
    if (sharesToSell > totalQty + 0.000001) {
      return res.status(400).json({
        error: { message: `Cannot sell ${sharesToSell} shares; only ${totalQty} available from lots acquired on or before the sale date` },
      });
    }

    const calc = computeSell(
      eligibleLots,
      sharesToSell,
      body.pricePerShare,
      body.saleDate,
      body.fees,
      body.costBasisMethod,
      body.lotAllocations
    );

    res.json({
      lotBreakdown: calc.lotBreakdown.map((l) => ({
        ...l,
        acquiredDate: l.acquiredDate?.toISOString() ?? null,
      })),
      grossProceeds: Math.round(calc.grossProceeds * 100) / 100,
      fees: Math.round(calc.fees * 100) / 100,
      netProceeds: Math.round(calc.netProceeds * 100) / 100,
      stShares: calc.stShares,
      ltShares: calc.ltShares,
      stGain: Math.round(calc.stGain * 100) / 100,
      ltGain: Math.round(calc.ltGain * 100) / 100,
      totalGain: Math.round(calc.totalGain * 100) / 100,
    });
  } catch (err) {
    if (err instanceof z.ZodError)
      return res.status(400).json({ error: { message: err.errors[0]?.message } });
    console.error(err);
    res.status(500).json({ error: { message: "Failed to compute sell preview" } });
  }
});

// ── Helper: record assigned-share dispositions ─────────────────────────────
// For each lot consumed by a sale that originated from an assigned CSP
// (lot.fromOptionsPositionId set), append one AssignedShareDisposition row so
// realized P&L on assigned stock survives lot deletion. Premium-excluded:
// salePricePerShare is the raw sale price (direct sale) or the CC strike.
// Must be called INSIDE the sale transaction, after the SALE activity exists.
export async function recordAssignedShareDispositions(
  tx: Prisma.TransactionClient,
  params: {
    userId: string;
    saleActivityId: string;
    accountId: string;
    ticker: string;
    saleDate: Date;
    soldViaPositionId: string | null;
    salePricePerShare: number;
    lotBreakdown: { lotId: string; shares: number }[];
    lots: { id: string; fromOptionsPositionId: string | null }[];
  }
): Promise<void> {
  const cspByLot = new Map<string, string>();
  for (const lot of params.lots) {
    if (lot.fromOptionsPositionId) cspByLot.set(lot.id, lot.fromOptionsPositionId);
  }
  // Keep only consumed lots that came from a CSP assignment.
  const consumed = params.lotBreakdown
    .filter((b) => b.shares > 0 && cspByLot.has(b.lotId))
    .map((b) => ({ shares: b.shares, cspId: cspByLot.get(b.lotId)! }));
  if (consumed.length === 0) return;

  const cspIds = [...new Set(consumed.map((c) => c.cspId))];
  const csps = await tx.optionsPosition.findMany({
    where: { id: { in: cspIds } },
    select: { id: true, strikePrice: true, expirationDate: true },
  });
  const cspMap = new Map(csps.map((c) => [c.id, c]));

  const rows = consumed
    .map((c) => {
      const csp = cspMap.get(c.cspId);
      if (!csp) return null;
      return {
        userId: params.userId,
        saleActivityId: params.saleActivityId,
        fromOptionsPositionId: c.cspId,
        soldViaPositionId: params.soldViaPositionId,
        ticker: params.ticker,
        accountId: params.accountId,
        assignmentStrike: csp.strikePrice,
        assignmentExpiration: csp.expirationDate,
        shares: c.shares,
        salePricePerShare: params.salePricePerShare,
        saleDate: params.saleDate,
      };
    })
    .filter((r): r is NonNullable<typeof r> => r !== null);

  if (rows.length > 0) {
    await tx.assignedShareDisposition.createMany({ data: rows });
  }
}

// ── POST /api/investments/sell ────────────────────────────────────────────
// Commits a sale: reduces lots, creates InvestmentActivity, creates Income record

const sellCommitSchema = sellInputSchema.extend({
  destinationAccountId: z.string(),
  notes: z.string().optional(),
});

investmentRoutes.post("/sell", async (req, res) => {
  try {
    const userId = getUserId(req);
    const body = sellCommitSchema.parse(req.body);
    if (!body.costBasisMethod && !body.lotAllocations) {
      return res.status(400).json({ error: { message: "Either costBasisMethod or lotAllocations must be provided" } });
    }

    // Validate holding exists
    const holding = await prisma.investmentHolding.findFirst({
      where: { id: body.holdingId, account: { userId } },
      include: { lots: true, account: { select: { isTaxAdvantaged: true } } },
    });
    if (!holding) return res.status(404).json({ error: { message: "Holding not found" } });

    // Validate destination account
    const destAccount = await prisma.account.findFirst({
      where: { id: body.destinationAccountId, userId },
    });
    if (!destAccount)
      return res.status(404).json({ error: { message: "Destination account not found" } });
    if (destAccount.type === "CREDIT_CARD")
      return res.status(400).json({ error: { message: "Destination account cannot be a credit card" } });

    // Only lots acquired on or before the sale date are eligible
    const eligibleLots = holding.lots.filter(
      (l) => l.acquiredDate == null || l.acquiredDate <= body.saleDate
    );

    if (body.lotAllocations) {
      const eligibleIds = new Set(eligibleLots.map((l) => l.id));
      if (body.lotAllocations.some((a) => !eligibleIds.has(a.lotId))) {
        return res.status(400).json({
          error: { message: "One or more selected lots were purchased after the sale date and cannot be included in this sale." },
        });
      }
    }

    const sharesToSell = body.lotAllocations
      ? body.lotAllocations.reduce((s, a) => s + a.shares, 0)
      : body.sharesToSell;
    const totalQty = eligibleLots.reduce(
      (sum, l) => sum + parseFloat(l.quantity.toString()),
      0
    );
    if (sharesToSell > totalQty + 0.000001) {
      return res.status(400).json({
        error: { message: `Cannot sell ${sharesToSell} shares; only ${totalQty} available from lots acquired on or before the sale date` },
      });
    }

    // Compute lot breakdown (re-computed server-side, never trust client preview)
    const calc = computeSell(
      eligibleLots,
      sharesToSell,
      body.pricePerShare,
      body.saleDate,
      body.fees,
      body.costBasisMethod,
      body.lotAllocations
    );

    const grossProceeds = Math.round(calc.grossProceeds * 100) / 100;
    const netProceeds = Math.round(calc.netProceeds * 100) / 100;
    const stGain = Math.round(calc.stGain * 100) / 100;
    const ltGain = Math.round(calc.ltGain * 100) / 100;
    const totalGain = stGain + ltGain; // avoid drift: sum after rounding
    const feesStored = body.fees > 0 ? Math.round(body.fees * 100) / 100 : null;

    // Build lot mutation maps
    const lotSharesMap = new Map<string, number>();
    for (const alloc of calc.lotBreakdown) {
      lotSharesMap.set(alloc.lotId, alloc.shares);
    }

    const result = await prisma.$transaction(async (tx) => {
      const purchaseByLot = await purchaseIdsForLots(tx, calc.lotBreakdown.map((l) => l.lotId));
      // 1. Mutate lots
      const holdingLots = await tx.investmentLot.findMany({ where: { holdingId: holding.id } });
      for (const lot of holdingLots) {
        const soldShares = lotSharesMap.get(lot.id) ?? 0;
        if (soldShares === 0) continue;
        const remaining = parseFloat(lot.quantity.toString()) - soldShares;
        if (remaining < 0.000001) {
          await tx.investmentLot.delete({ where: { id: lot.id } });
        } else {
          await tx.investmentLot.update({
            where: { id: lot.id },
            data: { quantity: remaining },
          });
        }
      }

      // 2. Check if holding is now empty; delete if so
      const remainingLots = await tx.investmentLot.count({ where: { holdingId: holding.id } });
      const holdingDeleted = remainingLots === 0;
      if (holdingDeleted) {
        await tx.investmentHolding.delete({ where: { id: holding.id } });
        await deactivateIfOrphaned(tx, holding.instrumentId);
      }

      // 3. Create InvestmentActivity (holdingId set to null if holding was deleted)
      const activity = await tx.investmentActivity.create({
        data: {
          accountId: holding.accountId,
          holdingId: holdingDeleted ? null : holding.id,
          ticker: holding.ticker,
          type: "SALE",
          date: body.saleDate,
          shares: sharesToSell,
          pricePerShare: body.pricePerShare,
          amount: grossProceeds,
          fees: feesStored,
          costBasis: Math.round(calc.totalCostBasis * 100) / 100,
          shortTermGain: stGain,
          longTermGain: ltGain,
          notes: body.notes ?? null,
          updatedAt: new Date(),
        },
      });

      await recordSaleLotDispositions(tx, activity.id, calc.lotBreakdown, purchaseByLot);

      // 3b. Record assigned-share dispositions for any CSP-originated lots sold.
      // Direct sale: salePricePerShare is the real (premium-free) sale price.
      await recordAssignedShareDispositions(tx, {
        userId,
        saleActivityId: activity.id,
        accountId: holding.accountId,
        ticker: holding.ticker,
        saleDate: body.saleDate,
        soldViaPositionId: null,
        salePricePerShare: body.pricePerShare,
        lotBreakdown: calc.lotBreakdown,
        lots: holding.lots,
      });

      // 4. Create Income record only for taxable accounts
      let income = null;
      if (!holding.account.isTaxAdvantaged) {
        // saleDate parses "YYYY-MM-DD" to UTC midnight; the income uses that day's local midnight.
        const saleIncomeDate = parseLocalDate(body.saleDate.toISOString().slice(0, 10));
        income = await tx.income.create({
          data: {
            amount: netProceeds,
            subtype: "CAPITAL_GAIN",
            taxClassification: "CAPITAL_GAIN",
            taxableAmount: totalGain,
            categoryId: await saleCategoryId(tx, userId),
            source: holding.ticker,
            // Income dates are stored at local (Pacific) midnight, like every other income.
            date: saleIncomeDate,
            // Proceeds originate in the holding's account and land in the destination.
            accountId: holding.accountId,
            depositAccountId: body.destinationAccountId,
            depositDate: saleIncomeDate,
            activityId: activity.id,
            notes: body.notes ?? null,
            updatedAt: new Date(),
          },
          include: {
            account: true,
            category: true,
            tags: { include: { tag: true } },
            transactionGroup: true,
            activity: true,
          },
        });
      }

      return { activity: serializeActivity(activity), income, holdingDeleted };
    });

    // Fetch updated holding (if not deleted)
    let updatedHolding = null;
    if (!result.holdingDeleted) {
      const h = await prisma.investmentHolding.findUnique({
        where: { id: holding.id },
        include: { lots: true },
      });
      if (h) {
        // Fetch current price for gain computation
        const tp = await prisma.tickerPrice.findUnique({ where: { ticker: h.ticker } });
        const price = tp ? parseFloat(tp.price.toString()) : null;
        const computed = computeHoldingFields(h.lots, price);
        updatedHolding = {
          id: h.id,
          accountId: h.accountId,
          ticker: h.ticker,
          name: h.name,
          type: h.type,
          currentPrice: price,
          priceDate: tp?.priceDate ?? null,
          priceUpdatedAt: tp?.updatedAt ?? null,
          lots: h.lots.map((l) => ({
            id: l.id,
            holdingId: l.holdingId,
            quantity: l.quantity.toString(),
            costPerShare: l.costPerShare.toString(),
            acquiredDate: l.acquiredDate ? l.acquiredDate.toISOString() : null,
          })),
          ...computed,
        };
      }
    }

    res.json({
      activity: result.activity,
      income: result.income,
      holding: updatedHolding,
    });
  } catch (err) {
    if (err instanceof z.ZodError)
      return res.status(400).json({ error: { message: err.errors[0]?.message } });
    console.error(err);
    res.status(500).json({ error: { message: "Failed to record sale" } });
  }
});

// ── POST /api/investments/transfer ───────────────────────────────────────────
// Moves investment lots from one account to another, preserving cost basis and
// acquisition dates. No taxable event — no gain/loss is recorded.
//
// If the destination account already holds the same ticker, the transferred lots
// are added to the existing holding. If the source holding becomes empty after
// the transfer, it is deleted (sale history on InvestmentActivity is preserved
// since those records carry their own accountId).
//
// Both accounts receive a TRANSFER InvestmentActivity record with transferAccountId
// pointing to the other side for display purposes.

const transferSchema = z.object({
  holdingId: z.string(),
  destinationAccountId: z.string(),
  // Either sharesToTransfer + costBasisMethod OR lotAllocations (validated below)
  sharesToTransfer: z.number().positive().optional(),
  costBasisMethod: z.enum(["FIFO", "LIFO", "MIN_TAX", "MAX_GAIN"]).optional(),
  lotAllocations: z
    .array(z.object({ lotId: z.string(), shares: z.number().positive() }))
    .optional(),
  transferDate: z.string().transform((s) => new Date(s)),
  notes: z.string().optional(),
});

investmentRoutes.post("/transfer", async (req, res) => {
  try {
    const userId = getUserId(req);
    const body = transferSchema.parse(req.body);

    const hasMethod = !!body.costBasisMethod;
    const hasAllocations = !!body.lotAllocations?.length;
    if (!hasMethod && !hasAllocations) {
      return res.status(400).json({
        error: { message: "Either costBasisMethod or lotAllocations must be provided" },
      });
    }
    if (hasMethod && !body.sharesToTransfer) {
      return res.status(400).json({
        error: { message: "sharesToTransfer is required when using costBasisMethod" },
      });
    }

    const holding = await prisma.investmentHolding.findFirst({
      where: { id: body.holdingId, account: { userId } },
      include: { lots: true, account: { select: { isTaxAdvantaged: true } } },
    });
    if (!holding) return res.status(404).json({ error: { message: "Holding not found" } });

    const destAccount = await prisma.account.findFirst({
      where: { id: body.destinationAccountId, userId },
    });
    if (!destAccount)
      return res.status(404).json({ error: { message: "Destination account not found" } });
    if (destAccount.type !== "INVESTMENT")
      return res.status(400).json({ error: { message: "Destination account must be an investment account" } });
    if (destAccount.id === holding.accountId)
      return res.status(400).json({ error: { message: "Source and destination accounts must be different" } });

    // Determine which lots to transfer and how many shares from each
    type LotShare = { lotId: string; shares: number; costPerShare: number; acquiredDate: Date | null; fromOptionsPositionId: string | null };
    let lotAllocations: LotShare[];

    if (body.lotAllocations) {
      const lotMap = new Map(holding.lots.map((l) => [l.id, l]));
      const invalid = body.lotAllocations.find((a) => !lotMap.has(a.lotId));
      if (invalid)
        return res.status(400).json({ error: { message: "One or more lot IDs do not belong to this holding" } });
      lotAllocations = body.lotAllocations.map((a) => {
        const lot = lotMap.get(a.lotId)!;
        const available = parseFloat(lot.quantity.toString());
        if (a.shares > available + 0.000001)
          throw Object.assign(new Error(`Lot ${a.lotId}: cannot transfer ${a.shares} shares, only ${available} available`), { status: 400 });
        return { lotId: lot.id, shares: a.shares, costPerShare: parseFloat(lot.costPerShare.toString()), acquiredDate: lot.acquiredDate, fromOptionsPositionId: lot.fromOptionsPositionId };
      });
    } else {
      const sharesToTransfer = body.sharesToTransfer!;
      const totalQty = holding.lots.reduce((s, l) => s + parseFloat(l.quantity.toString()), 0);
      if (sharesToTransfer > totalQty + 0.000001)
        return res.status(400).json({ error: { message: `Cannot transfer ${sharesToTransfer} shares; only ${totalQty} available` } });

      const sorted = [...holding.lots].sort((a, b) => {
        const aCps = parseFloat(a.costPerShare.toString());
        const bCps = parseFloat(b.costPerShare.toString());
        switch (body.costBasisMethod) {
          case "FIFO":    return (a.acquiredDate?.getTime() ?? Infinity) - (b.acquiredDate?.getTime() ?? Infinity);
          case "LIFO":    return (b.acquiredDate?.getTime() ?? -Infinity) - (a.acquiredDate?.getTime() ?? -Infinity);
          case "MIN_TAX": return bCps - aCps;
          case "MAX_GAIN": return aCps - bCps;
          default:        return 0;
        }
      });

      lotAllocations = [];
      let remaining = sharesToTransfer;
      for (const lot of sorted) {
        if (remaining <= 0.000001) break;
        const shares = Math.min(parseFloat(lot.quantity.toString()), remaining);
        lotAllocations.push({ lotId: lot.id, shares, costPerShare: parseFloat(lot.costPerShare.toString()), acquiredDate: lot.acquiredDate, fromOptionsPositionId: lot.fromOptionsPositionId });
        remaining -= shares;
      }
    }

    const totalTransferredShares = lotAllocations.reduce((s, a) => s + a.shares, 0);
    const totalTransferredCostBasis = Math.round(
      lotAllocations.reduce((s, a) => s + a.shares * a.costPerShare, 0) * 100
    ) / 100;

    // Resolve instrument before opening the transaction — this may hit the network
    // (Yahoo Finance lookup) and would time out the 5 s interactive transaction.
    const instrumentId = await resolveInstrumentId(holding.ticker, holding.name);

    const result = await prisma.$transaction(async (tx) => {
      // 1. Reduce or delete source lots
      for (const alloc of lotAllocations) {
        const lot = holding.lots.find((l) => l.id === alloc.lotId)!;
        const remaining = parseFloat(lot.quantity.toString()) - alloc.shares;
        if (remaining < 0.000001) {
          await tx.investmentLot.delete({ where: { id: alloc.lotId } });
        } else {
          await tx.investmentLot.update({ where: { id: alloc.lotId }, data: { quantity: remaining } });
        }
      }

      // 2. Delete source holding if now empty
      const remainingLots = await tx.investmentLot.count({ where: { holdingId: holding.id } });
      const sourceHoldingDeleted = remainingLots === 0;
      if (sourceHoldingDeleted) {
        await tx.investmentHolding.delete({ where: { id: holding.id } });
      }

      // 3. Upsert destination holding (create if ticker not yet held there)
      let destHolding = await tx.investmentHolding.findUnique({
        where: { accountId_ticker: { accountId: body.destinationAccountId, ticker: holding.ticker } },
      });
      if (!destHolding) {
        destHolding = await tx.investmentHolding.create({
          data: {
            accountId: body.destinationAccountId,
            ticker: holding.ticker,
            name: holding.name,
            type: holding.type,
            assetClass: holding.assetClass,
            instrumentId,
          },
        });
      }

      // Deactivate the instrument only if it is now truly orphaned. This must run
      // AFTER the destination holding is created — otherwise transferring an entire
      // position would momentarily drop the holding count to 0 and wrongly soft-delete
      // the instrument, hiding the still-held ticker from the Securities page.
      if (sourceHoldingDeleted) {
        await deactivateIfOrphaned(tx, holding.instrumentId);
      }

      // 4. Create destination lots with original cost basis, acquisition dates, and CSP link
      for (const alloc of lotAllocations) {
        await tx.investmentLot.create({
          data: {
            holdingId: destHolding.id,
            quantity: alloc.shares,
            costPerShare: alloc.costPerShare,
            acquiredDate: alloc.acquiredDate,
            fromOptionsPositionId: alloc.fromOptionsPositionId ?? undefined,
          },
        });
      }

      // 5. Record TRANSFER activity on source account
      const sourceActivity = await tx.investmentActivity.create({
        data: {
          accountId: holding.accountId,
          holdingId: sourceHoldingDeleted ? null : holding.id,
          ticker: holding.ticker,
          type: "TRANSFER",
          date: body.transferDate,
          shares: totalTransferredShares,
          amount: totalTransferredCostBasis,
          costBasis: totalTransferredCostBasis,
          transferAccountId: body.destinationAccountId,
          notes: body.notes ?? null,
          updatedAt: new Date(),
        },
      });

      // 6. Record TRANSFER activity on destination account
      const destActivity = await tx.investmentActivity.create({
        data: {
          accountId: body.destinationAccountId,
          holdingId: destHolding.id,
          ticker: holding.ticker,
          type: "TRANSFER",
          date: body.transferDate,
          shares: totalTransferredShares,
          amount: totalTransferredCostBasis,
          costBasis: totalTransferredCostBasis,
          transferAccountId: holding.accountId,
          notes: body.notes ?? null,
          updatedAt: new Date(),
        },
      });

      return { sourceActivity, destActivity, sourceHoldingDeleted, destHoldingId: destHolding.id };
    });

    // Fetch updated holdings for the response
    const [updatedSource, updatedDest] = await Promise.all([
      result.sourceHoldingDeleted
        ? Promise.resolve(null)
        : prisma.investmentHolding.findUnique({ where: { id: holding.id }, include: { lots: true } }),
      prisma.investmentHolding.findUnique({ where: { id: result.destHoldingId }, include: { lots: true } }),
    ]);

    function serializeHoldingWithPrice(h: any, price: number | null, priceDate: any, priceUpdatedAt: any) {
      if (!h) return null;
      return {
        id: h.id,
        accountId: h.accountId,
        ticker: h.ticker,
        name: h.name,
        type: h.type,
        currentPrice: price,
        priceDate: priceDate ?? null,
        priceUpdatedAt: priceUpdatedAt ?? null,
        lots: h.lots.map((l: any) => ({
          id: l.id,
          holdingId: l.holdingId,
          quantity: l.quantity.toString(),
          costPerShare: l.costPerShare.toString(),
          acquiredDate: l.acquiredDate ? l.acquiredDate.toISOString() : null,
        })),
        ...computeHoldingFields(h.lots, price),
      };
    }

    const tp = await prisma.tickerPrice.findUnique({ where: { ticker: holding.ticker } });
    const price = tp ? parseFloat(tp.price.toString()) : null;

    res.json({
      sourceActivity: serializeActivity(result.sourceActivity),
      destActivity: serializeActivity(result.destActivity),
      sourceHolding: serializeHoldingWithPrice(updatedSource, price, tp?.priceDate, tp?.updatedAt),
      destHolding: serializeHoldingWithPrice(updatedDest, price, tp?.priceDate, tp?.updatedAt),
    });
  } catch (err: any) {
    if (err instanceof z.ZodError)
      return res.status(400).json({ error: { message: err.errors[0]?.message } });
    if (err.status === 400)
      return res.status(400).json({ error: { message: err.message } });
    console.error(err);
    res.status(500).json({ error: { message: "Failed to transfer holding" } });
  }
});

// ── Realized Gain Snapshots ────────────────────────────────────────────────
// Stores YTD realized gain/loss totals pasted in from a robo-advisor dashboard.
// One row per account per year; GET returns the snapshot for the requested year
// (defaults to current year), PUT upserts it.

function serializeSnapshot(s: any) {
  return {
    id: s.id,
    accountId: s.accountId,
    year: s.year,
    longTermGain: s.longTermGain != null ? parseFloat(s.longTermGain.toString()) : null,
    shortTermGain: s.shortTermGain != null ? parseFloat(s.shortTermGain.toString()) : null,
    longTermLoss: s.longTermLoss != null ? parseFloat(s.longTermLoss.toString()) : null,
    shortTermLoss: s.shortTermLoss != null ? parseFloat(s.shortTermLoss.toString()) : null,
    snapshotDate: s.snapshotDate,
    notes: s.notes,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
  };
}

// Everything detectWashSales replays: all the user's investment accounts (hidden
// ones too) with their purchases, sales, and recorded sale lots.
async function loadWashInputs(userId: string) {
  const accounts = await prisma.account.findMany({
    where: { userId, type: "INVESTMENT" },
    select: { id: true, name: true, isManaged: true, isTaxAdvantaged: true },
  });
  const accountIds = accounts.map((a) => a.id);
  const [activities, dispositions] = await Promise.all([
    prisma.investmentActivity.findMany({
      where: { accountId: { in: accountIds }, type: { in: ["PURCHASE", "SALE"] } },
      select: { id: true, accountId: true, ticker: true, type: true, date: true, shares: true, shortTermGain: true, longTermGain: true, lotId: true },
    }),
    prisma.saleLotDisposition.findMany({
      where: { saleActivity: { accountId: { in: accountIds } } },
      select: { saleActivityId: true, purchaseActivityId: true, acquiredDate: true, shares: true },
    }),
  ]);
  const num = (d: Prisma.Decimal | null) => (d != null ? parseFloat(d.toString()) : null);
  return {
    accounts,
    activities: activities.map((a) => ({ ...a, shares: num(a.shares), shortTermGain: num(a.shortTermGain), longTermGain: num(a.longTermGain) })),
    dispositions: dispositions.map((d) => ({ ...d, shares: num(d.shares)! })),
  };
}

// ── GET /api/investments/recent-purchases?today=YYYY-MM-DD ────────────────
// Stock, ETF, and mutual fund purchases in the last 30 days across self-directed
// accounts, plus the wash sales that selling today's loss lots would cause (see
// lib/washRisk.ts). Managed accounts are left out, as in the wash-sale report.
const NON_SECURITY_TYPES = new Set(["Crypto", "Money Market"]);

investmentRoutes.get("/recent-purchases", async (req, res) => {
  const parsed = z.object({ today: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }).safeParse(req.query);
  if (!parsed.success) return res.status(400).json({ error: { message: "today must be YYYY-MM-DD" } });
  try {
    const userId = getUserId(req);
    const { today } = parsed.data;
    const since = addDays(today, -WASH_WINDOW_DAYS);
    const { accounts, activities, dispositions } = await loadWashInputs(userId);
    const selfDirectedIds = accounts.filter((a) => !a.isManaged).map((a) => a.id);

    const [purchases, holdings] = await Promise.all([
      prisma.investmentActivity.findMany({
        // Stored dates are instants on the intended calendar day (its UTC date part).
        where: {
          accountId: { in: selfDirectedIds },
          type: "PURCHASE",
          date: { gte: new Date(`${since}T00:00:00Z`), lt: new Date(`${addDays(today, 1)}T00:00:00Z`) },
        },
        include: {
          account: { select: { id: true, name: true, isTaxAdvantaged: true } },
          lot: { select: { fromOptionsPositionId: true } },
        },
        orderBy: [{ date: "desc" }, { createdAt: "desc" }],
      }),
      prisma.investmentHolding.findMany({
        where: { accountId: { in: selfDirectedIds } },
        select: { accountId: true, ticker: true, name: true, type: true, coinGeckoId: true, lots: true },
      }),
    ]);

    // By ticker, not by the purchase's own holding: that link is cleared once the
    // position is closed, while another account may still hold the ticker.
    const infoByTicker = new Map(holdings.map((h) => [h.ticker.toUpperCase(), h]));
    const isSecurity = (ticker: string) => {
      const h = infoByTicker.get(ticker.toUpperCase());
      return !STABLE_NAV_TICKERS.has(ticker.toUpperCase()) && !h?.coinGeckoId && !NON_SECURITY_TYPES.has(h?.type ?? "");
    };

    const lots = holdings.filter((h) => isSecurity(h.ticker)).flatMap((h) =>
      h.lots.map((l) => ({
        id: l.id,
        accountId: h.accountId,
        ticker: h.ticker,
        name: h.name,
        quantity: parseFloat(l.quantity.toString()),
        costPerShare: parseFloat(l.costPerShare.toString()),
        acquiredDate: l.acquiredDate,
      }))
    );
    const prices = await prisma.tickerPrice.findMany({
      where: { ticker: { in: [...new Set(lots.map((l) => l.ticker))] } },
      select: { ticker: true, price: true },
    });

    res.json({
      since,
      purchases: purchases.filter((p) => isSecurity(p.ticker)).map((p) => ({
        id: p.id,
        date: p.date.toISOString().slice(0, 10),
        ticker: p.ticker,
        name: infoByTicker.get(p.ticker.toUpperCase())?.name ?? null,
        accountId: p.account.id,
        accountName: p.account.name,
        shares: p.shares != null ? parseFloat(p.shares.toString()) : null,
        pricePerShare: p.pricePerShare != null ? parseFloat(p.pricePerShare.toString()) : null,
        amount: parseFloat(p.amount.toString()),
        source: p.notes?.startsWith("DRIP") ? "REINVESTED" : p.lot?.fromOptionsPositionId ? "ASSIGNED" : null,
      })),
      washRisks: findWashRisks(
        lots,
        new Map(prices.map((p) => [p.ticker.toUpperCase(), parseFloat(p.price.toString())])),
        activities,
        accounts,
        dispositions,
        today
      ),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: { message: "Failed to fetch recent purchases" } });
  }
});

// ── GET /api/investments/wash-sales?year= ─────────────────────────────────
// Wash-sale report (see lib/washSales.ts): loss sales disallowed by a
// same-ticker purchase within ±30 days, deferred losses released when the
// replacement shares are sold, and replacement purchases still carrying a
// deferred loss. The model replays all of the user's activity; `year` only
// filters `sales` by sale date.
investmentRoutes.get("/wash-sales", async (req, res) => {
  try {
    const userId = getUserId(req);
    const year = req.query.year ? parseInt(req.query.year as string, 10) : null;
    const { accounts, activities, dispositions } = await loadWashInputs(userId);
    const report = detectWashSales(activities, accounts, dispositions);
    res.json(year != null ? { ...report, sales: report.sales.filter((s) => s.saleDate.startsWith(`${year}-`)) } : report);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: { message: "Failed to detect wash sales" } });
  }
});

// GET /api/investments/gain-snapshots?year=2026 — all snapshots for a given year
investmentRoutes.get("/gain-snapshots", async (req, res) => {
  try {
    const userId = getUserId(req);
    const year = req.query.year ? parseInt(req.query.year as string, 10) : new Date().getFullYear();
    const snapshots = await prisma.realizedGainSnapshot.findMany({
      where: { year, account: { userId } },
      include: { account: { select: { id: true, name: true, color: true } } },
      orderBy: { account: { name: "asc" } },
    });
    res.json(snapshots.map((s) => ({ ...serializeSnapshot(s), account: s.account })));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: { message: "Failed to fetch gain snapshots" } });
  }
});

// GET /api/investments/gain-snapshot/:accountId?year=2026
investmentRoutes.get("/gain-snapshot/:accountId", async (req, res) => {
  try {
    const userId = getUserId(req);
    const { accountId } = req.params;
    const year = req.query.year ? parseInt(req.query.year as string, 10) : new Date().getFullYear();
    if (isNaN(year)) return res.status(400).json({ error: { message: "Invalid year" } });

    // Verify account ownership
    const account = await prisma.account.findFirst({ where: { id: accountId, userId } });
    if (!account) return res.status(404).json({ error: { message: "Account not found" } });

    const snapshot = await prisma.realizedGainSnapshot.findUnique({
      where: { accountId_year: { accountId, year } },
    });

    if (!snapshot) return res.json(null);
    res.json(serializeSnapshot(snapshot));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: { message: "Failed to fetch gain snapshot" } });
  }
});

// PUT /api/investments/gain-snapshot — upsert for a given account+year
const upsertSnapshotSchema = z.object({
  accountId: z.string(),
  year: z.number().int().min(2000).max(2100),
  longTermGain: z.number().nullable().optional(),
  shortTermGain: z.number().nullable().optional(),
  longTermLoss: z.number().nonnegative().nullable().optional(),
  shortTermLoss: z.number().nonnegative().nullable().optional(),
  snapshotDate: z.string().transform((s) => new Date(s)),
  notes: z.string().max(500).nullable().optional(),
});

investmentRoutes.put("/gain-snapshot", async (req, res) => {
  try {
    const userId = getUserId(req);
    const body = upsertSnapshotSchema.parse(req.body);

    const account = await prisma.account.findFirst({
      where: { id: body.accountId, isActive: true, userId },
    });
    if (!account) return res.status(404).json({ error: { message: "Account not found" } });

    const { accountId, year, ...fields } = body;

    const snapshot = await prisma.realizedGainSnapshot.upsert({
      where: { accountId_year: { accountId, year } },
      create: { id: `${accountId}_${year}`, accountId, year, ...fields },
      update: { ...fields, updatedAt: new Date() },
    });

    res.json(serializeSnapshot(snapshot));
  } catch (err) {
    if (err instanceof z.ZodError) return res.status(400).json({ error: { message: err.errors[0]?.message } });
    console.error(err);
    res.status(500).json({ error: { message: "Failed to save gain snapshot" } });
  }
});

// DELETE /api/investments/gain-snapshot/:accountId/:year
investmentRoutes.delete("/gain-snapshot/:accountId/:year", async (req, res) => {
  try {
    const userId = getUserId(req);
    const year = parseInt(req.params.year, 10);
    if (isNaN(year)) return res.status(400).json({ error: { message: "Invalid year" } });

    // Verify account ownership before deleting
    const account = await prisma.account.findFirst({ where: { id: req.params.accountId, userId } });
    if (!account) return res.status(404).json({ error: { message: "Snapshot not found" } });

    await prisma.realizedGainSnapshot.delete({
      where: { accountId_year: { accountId: req.params.accountId, year } },
    });
    res.status(204).send();
  } catch (err) {
    const e = err as any;
    if (e?.code === "P2025") return res.status(404).json({ error: { message: "Snapshot not found" } });
    console.error(err);
    res.status(500).json({ error: { message: "Failed to delete gain snapshot" } });
  }
});
