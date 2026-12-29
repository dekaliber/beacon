// Wash-sale tracking (IRC §1091), computed on read; stored gains are never
// changed.
//
// A loss on a SALE is (partly) disallowed when shares of the same ticker are
// acquired within 30 days before or after it. The disallowed loss moves into
// the replacement shares' basis, with the sold shares' holding period added to
// theirs, and comes back ("released") when those replacement shares are sold.
// A replacement bought in a tax-advantaged account has no basis to carry the
// loss into, so it is lost for good (Rev. Rul. 2008-5).
//
// The model replays every PURCHASE and SALE in date order, per account and
// ticker, tracking how many shares of each purchase are still held:
// - A sale consumes the lots its SaleLotDisposition rows name. Sales recorded
//   before that table existed have none and consume FIFO instead.
// - A pre-sale purchase can only be a replacement with shares still held
//   after the sale (so the shares just sold never replace themselves).
// - Shares kept from a lot don't replace shares sold from that same lot: selling
//   part of a single recent lot isn't a wash sale (Rev. Rul. 56-602). They can
//   still replace shares the sale took from other lots.
// - Each replacement share covers at most one loss share; losses match the
//   earliest eligible purchases first.
// - When a purchase is later sold, the shares carrying a deferred loss are
//   treated as sold first, and that sale's gain absorbs the carried loss.
//   A sale whose adjusted result is a loss can itself be a wash sale, so
//   carried losses can chain.
//
// Scope: managed accounts are ignored on both sides; loss sales count only in
// taxable accounts. "Substantially identical" = same ticker. TRANSFER rows are
// ignored. The holding period carried over sets the short/long-term character
// of the released amount only; the stored gain on the same shares keeps the
// term its lot's own date gave it.

export const WASH_WINDOW_DAYS = 30;

export interface WashActivity {
  id: string;
  accountId: string;
  ticker: string;
  type: string;
  date: Date;
  shares: number | null;
  shortTermGain: number | null;
  longTermGain: number | null;
  lotId?: string | null;
}

export interface WashAccount {
  id: string;
  name: string;
  isManaged: boolean;
  isTaxAdvantaged: boolean;
}

export interface WashDisposition {
  saleActivityId: string;
  purchaseActivityId: string | null;
  acquiredDate: Date | null;
  shares: number;
}

export type Term = "SHORT" | "LONG";

/** Part of a deferred loss that came back when replacement shares were sold. */
export interface WashRelease {
  saleActivityId: string;
  date: string; // YYYY-MM-DD
  shares: number;
  amount: number; // loss magnitude released (positive)
}

export interface WashReplacement {
  activityId: string;
  accountId: string;
  accountName: string;
  date: string;
  shares: number; // replacement shares matched to this loss
  taxAdvantaged: boolean;
  releases: WashRelease[];
}

export interface WashMatch {
  loss: number; // positive magnitude of the (adjusted) loss
  sharesSold: number;
  matchedShares: number;
  disallowedLoss: number; // deferred + permanent
  permanentlyDisallowed: number;
  releasedLoss: number; // part of the deferred loss released so far
  replacements: WashReplacement[];
}

/** A deferred loss carried into this sale through replacement shares it sold. */
export interface WashCarriedIn {
  fromSaleActivityId: string;
  fromSaleDate: string;
  fromAccountName: string;
  ticker: string;
  shares: number;
  amount: number; // loss magnitude (positive)
  term: Term;
}

export interface WashSaleInfo {
  saleActivityId: string;
  accountId: string;
  accountName: string;
  ticker: string;
  saleDate: string;
  storedShortTerm: number;
  storedLongTerm: number;
  carriedIn: WashCarriedIn[];
  wash: WashMatch | null;
  /** Gain/loss to report: stored + carried-in − disallowed. */
  adjustedShortTerm: number;
  adjustedLongTerm: number;
}

/** A purchase whose shares are a wash-sale replacement. */
export interface WashPurchaseInfo {
  activityId: string;
  lotId: string | null;
  accountId: string;
  ticker: string;
  date: string;
  taxAdvantaged: boolean;
  matchedShares: number;
  /** Losses carried into these shares' basis and not yet released. */
  deferred: { saleActivityId: string; saleDate: string; shares: number; amount: number }[];
  deferredTotal: number;
  replacementFor: { saleActivityId: string; saleDate: string; shares: number }[];
}

export interface WashReport {
  sales: WashSaleInfo[];
  purchases: WashPurchaseInfo[];
}

const EPS = 1e-6;
const round2 = (n: number) => Math.round(n * 100) / 100 || 0; // no -0

/** Stored dates are instants on the intended calendar day; the UTC date part is that day. */
function dayKey(d: Date): string {
  return d.toISOString().slice(0, 10);
}
function dayNum(d: Date): number {
  return Math.floor(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) / 86_400_000);
}
/** Long-term = sold after the first anniversary of the (carried-over) acquisition day. */
function termFor(acquiredDay: number, soldDay: number): Term {
  const acq = new Date(acquiredDay * 86_400_000);
  const anniversary = dayNum(new Date(Date.UTC(acq.getUTCFullYear() + 1, acq.getUTCMonth(), acq.getUTCDate())));
  return soldDay > anniversary ? "LONG" : "SHORT";
}

interface Segment {
  fromSale: SaleState;
  replacement: WashReplacement;
  shares: number; // still unreleased
  perShare: number; // carried loss per share
  holdDays: number; // original shares' holding period, added to this purchase's
}

interface PurchaseState {
  row: Row;
  remaining: number; // shares still held
  matchedHeld: number; // held shares already used as a replacement
  segments: Segment[];
  replacementFor: WashPurchaseInfo["replacementFor"];
}

interface SaleState {
  row: Row;
  info: WashSaleInfo;
}

interface Row extends WashActivity {
  shares: number;
  day: number;
}

export function detectWashSales(
  activities: WashActivity[],
  accounts: WashAccount[],
  dispositions: WashDisposition[] = []
): WashReport {
  const acctById = new Map(accounts.map((a) => [a.id, a]));
  const rows: Row[] = activities
    .filter((a) => {
      const acct = acctById.get(a.accountId);
      return acct != null && !acct.isManaged && a.ticker && (a.shares ?? 0) > EPS;
    })
    .filter((a) => a.type === "PURCHASE" || a.type === "SALE")
    .map((a) => ({ ...a, ticker: a.ticker.toUpperCase(), shares: a.shares as number, day: dayNum(a.date) }));

  // Purchases before sales on the same day, so a same-day buy can be sold.
  rows.sort((a, b) => a.day - b.day || (a.type === b.type ? a.id.localeCompare(b.id) : a.type === "PURCHASE" ? -1 : 1));

  const purchases = new Map<string, PurchaseState>();
  const purchasesByTicker = new Map<string, PurchaseState[]>(); // date order
  for (const r of rows) {
    if (r.type !== "PURCHASE") continue;
    const p: PurchaseState = { row: r, remaining: r.shares, matchedHeld: 0, segments: [], replacementFor: [] };
    purchases.set(r.id, p);
    if (!purchasesByTicker.has(r.ticker)) purchasesByTicker.set(r.ticker, []);
    purchasesByTicker.get(r.ticker)!.push(p);
  }
  const dispBySale = new Map<string, WashDisposition[]>();
  for (const d of dispositions) {
    if (!dispBySale.has(d.saleActivityId)) dispBySale.set(d.saleActivityId, []);
    dispBySale.get(d.saleActivityId)!.push(d);
  }

  const sales: SaleState[] = [];
  // Shares carrying a wash adjustment are treated as sold first.
  const consume = (p: PurchaseState, shares: number) => {
    p.remaining -= shares;
    p.matchedHeld = Math.max(0, p.matchedHeld - shares);
  };

  for (const r of rows) {
    if (r.type !== "SALE") continue;
    const acct = acctById.get(r.accountId)!;

    // 1. Which purchased shares this sale disposed of.
    const consumed: { p: PurchaseState | null; shares: number; acquiredDay: number | null }[] = [];
    const disp = dispBySale.get(r.id);
    if (disp && disp.length > 0) {
      for (const d of disp) {
        const p = d.purchaseActivityId ? purchases.get(d.purchaseActivityId) ?? null : null;
        const shares = p ? Math.min(d.shares, p.remaining) : d.shares;
        if (p) consume(p, shares);
        consumed.push({ p, shares, acquiredDay: d.acquiredDate ? dayNum(d.acquiredDate) : p?.row.day ?? null });
      }
    } else {
      let need = r.shares;
      for (const p of purchasesByTicker.get(r.ticker) ?? []) {
        if (need <= EPS) break;
        if (p.row.accountId !== r.accountId || p.row.day > r.day || p.remaining <= EPS) continue;
        const take = Math.min(p.remaining, need);
        consume(p, take);
        need -= take;
        consumed.push({ p, shares: take, acquiredDay: p.row.day });
      }
      if (need > EPS) consumed.push({ p: null, shares: need, acquiredDay: null });
    }

    // 2. Deferred losses released by selling replacement shares.
    const carriedIn: WashCarriedIn[] = [];
    for (const c of consumed) {
      if (!c.p) continue;
      let left = c.shares;
      for (const seg of c.p.segments) {
        if (left <= EPS) break;
        if (seg.shares <= EPS) continue;
        const take = Math.min(seg.shares, left);
        seg.shares -= take;
        left -= take;
        const amount = take * seg.perShare;
        seg.replacement.releases.push({ saleActivityId: r.id, date: dayKey(r.date), shares: take, amount });
        if (seg.fromSale.info.wash) seg.fromSale.info.wash.releasedLoss += amount;
        carriedIn.push({
          fromSaleActivityId: seg.fromSale.row.id,
          fromSaleDate: seg.fromSale.info.saleDate,
          fromAccountName: seg.fromSale.info.accountName,
          ticker: r.ticker,
          shares: take,
          amount,
          term: termFor(c.p.row.day - seg.holdDays, r.day),
        });
      }
    }

    const storedST = r.shortTermGain ?? 0;
    const storedLT = r.longTermGain ?? 0;
    let st = storedST - carriedIn.filter((c) => c.term === "SHORT").reduce((s, c) => s + c.amount, 0);
    let lt = storedLT - carriedIn.filter((c) => c.term === "LONG").reduce((s, c) => s + c.amount, 0);

    const state: SaleState = {
      row: r,
      info: {
        saleActivityId: r.id,
        accountId: r.accountId,
        accountName: acct.name,
        ticker: r.ticker,
        saleDate: dayKey(r.date),
        storedShortTerm: storedST,
        storedLongTerm: storedLT,
        carriedIn,
        wash: null,
        adjustedShortTerm: st,
        adjustedLongTerm: lt,
      },
    };

    // 3. Wash check on the (adjusted) loss.
    const loss = -(st + lt);
    if (!acct.isTaxAdvantaged && loss > 0.005) {
      let need = r.shares;
      let consumedIdx = 0;
      let consumedLeft = consumed[0]?.shares ?? 0;
      const replacements: WashReplacement[] = [];
      let permShares = 0;
      for (const p of purchasesByTicker.get(r.ticker) ?? []) {
        if (need <= EPS) break;
        if (Math.abs(p.row.day - r.day) > WASH_WINDOW_DAYS) continue;
        // Pre-sale buys only count with shares still held after this sale
        // (later buys are untouched yet, so `remaining` is all their shares).
        // Shares kept from a lot can't replace shares sold from it.
        const soldFromLot = consumed.reduce((s, c) => (c.p === p ? s + c.shares : s), 0);
        const take = Math.min(p.remaining - p.matchedHeld, need, r.shares - soldFromLot);
        if (take <= EPS) continue;
        p.matchedHeld += take;
        need -= take;
        const pAcct = acctById.get(p.row.accountId)!;
        const rep: WashReplacement = {
          activityId: p.row.id,
          accountId: p.row.accountId,
          accountName: pAcct.name,
          date: dayKey(p.row.date),
          shares: take,
          taxAdvantaged: pAcct.isTaxAdvantaged,
          releases: [],
        };
        replacements.push(rep);
        p.replacementFor.push({ saleActivityId: r.id, saleDate: dayKey(r.date), shares: take });
        if (pAcct.isTaxAdvantaged) {
          permShares += take;
          continue;
        }
        // Carry the loss into the replacement shares, pairing them in order
        // with the sold shares for the holding period carried over.
        let left = take;
        while (left > EPS) {
          while (consumedLeft <= EPS && consumedIdx < consumed.length - 1) consumedLeft = consumed[++consumedIdx].shares;
          const c = consumed[consumedIdx];
          const slice = consumedLeft > EPS ? Math.min(left, consumedLeft) : left;
          consumedLeft -= slice;
          left -= slice;
          p.segments.push({
            fromSale: state,
            replacement: rep,
            shares: slice,
            perShare: loss / r.shares,
            holdDays: c?.acquiredDay != null ? r.day - c.acquiredDay : 0,
          });
        }
      }
      if (replacements.length > 0) {
        const matched = r.shares - need;
        const f = matched / r.shares;
        state.info.wash = {
          loss,
          sharesSold: r.shares,
          matchedShares: matched,
          disallowedLoss: loss * f,
          permanentlyDisallowed: (loss * permShares) / r.shares,
          releasedLoss: 0,
          replacements,
        };
        st *= 1 - f;
        lt *= 1 - f;
        state.info.adjustedShortTerm = st;
        state.info.adjustedLongTerm = lt;
      }
    }
    sales.push(state);
  }

  const saleOut = sales
    .filter((s) => s.info.wash || s.info.carriedIn.length > 0)
    .map(({ info }) => ({
      ...info,
      adjustedShortTerm: round2(info.adjustedShortTerm),
      adjustedLongTerm: round2(info.adjustedLongTerm),
      carriedIn: info.carriedIn.map((c) => ({ ...c, amount: round2(c.amount) })),
      wash: info.wash && {
        ...info.wash,
        loss: round2(info.wash.loss),
        disallowedLoss: round2(info.wash.disallowedLoss),
        permanentlyDisallowed: round2(info.wash.permanentlyDisallowed),
        releasedLoss: round2(info.wash.releasedLoss),
        replacements: info.wash.replacements.map((rep) => ({
          ...rep,
          releases: rep.releases.map((x) => ({ ...x, amount: round2(x.amount) })),
        })),
      },
    }));

  const purchaseOut: WashPurchaseInfo[] = [];
  for (const p of purchases.values()) {
    if (p.replacementFor.length === 0) continue;
    const bySale = new Map<string, { saleActivityId: string; saleDate: string; shares: number; amount: number }>();
    for (const seg of p.segments) {
      if (seg.shares <= EPS) continue;
      const k = seg.fromSale.row.id;
      const cur = bySale.get(k) ?? { saleActivityId: k, saleDate: seg.fromSale.info.saleDate, shares: 0, amount: 0 };
      cur.shares += seg.shares;
      cur.amount += seg.shares * seg.perShare;
      bySale.set(k, cur);
    }
    const deferred = [...bySale.values()].map((d) => ({ ...d, amount: round2(d.amount) }));
    purchaseOut.push({
      activityId: p.row.id,
      lotId: p.row.lotId ?? null,
      accountId: p.row.accountId,
      ticker: p.row.ticker,
      date: dayKey(p.row.date),
      taxAdvantaged: acctById.get(p.row.accountId)!.isTaxAdvantaged,
      matchedShares: p.replacementFor.reduce((s, x) => s + x.shares, 0),
      deferred,
      deferredTotal: round2(deferred.reduce((s, d) => s + d.amount, 0)),
      replacementFor: p.replacementFor,
    });
  }

  return { sales: saleOut, purchases: purchaseOut };
}
