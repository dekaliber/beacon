import { test } from "node:test";
import assert from "node:assert/strict";
import { detectWashSales, type WashActivity, type WashAccount, type WashDisposition } from "./washSales.js";

const accounts: WashAccount[] = [
  { id: "tax", name: "Brokerage", isManaged: false, isTaxAdvantaged: false },
  { id: "ira", name: "IRA", isManaged: false, isTaxAdvantaged: true },
  { id: "robo", name: "Robo", isManaged: true, isTaxAdvantaged: false },
];

let n = 0;
function act(p: Partial<WashActivity> & Pick<WashActivity, "type" | "accountId">, date: string, shares: number): WashActivity {
  return {
    id: `a${++n}`,
    ticker: "XYZ",
    date: new Date(`${date}T17:00:00Z`),
    shares,
    shortTermGain: null,
    longTermGain: null,
    ...p,
  };
}
const sale = (r: ReturnType<typeof detectWashSales>, id: string) => r.sales.find((s) => s.saleActivityId === id);

test("buy after a loss sale within 30 days disallows the loss pro rata", () => {
  const s = act({ type: "SALE", accountId: "tax", shortTermGain: -1000 }, "2026-03-01", 100);
  const acts = [act({ type: "PURCHASE", accountId: "tax" }, "2026-01-02", 100), s, act({ type: "PURCHASE", accountId: "tax" }, "2026-03-20", 40)];
  const info = sale(detectWashSales(acts, accounts), s.id)!;
  assert.equal(info.wash!.matchedShares, 40);
  assert.equal(info.wash!.disallowedLoss, 400);
  assert.equal(info.adjustedShortTerm, -600);
});

test("buy on day 31 is outside the window", () => {
  const acts = [
    act({ type: "PURCHASE", accountId: "tax" }, "2026-01-02", 100),
    act({ type: "SALE", accountId: "tax", shortTermGain: -1000 }, "2026-03-01", 100),
    act({ type: "PURCHASE", accountId: "tax" }, "2026-04-01", 100),
  ];
  assert.equal(detectWashSales(acts, accounts).sales.length, 0);
});

test("pre-sale buy that was itself sold is not a replacement", () => {
  const acts = [
    act({ type: "PURCHASE", accountId: "tax" }, "2026-02-20", 100),
    act({ type: "SALE", accountId: "tax", shortTermGain: -500 }, "2026-03-01", 100),
  ];
  assert.equal(detectWashSales(acts, accounts).sales.length, 0);
});

test("pre-sale buy still held after a FIFO sale is a replacement", () => {
  const s = act({ type: "SALE", accountId: "tax", longTermGain: -800 }, "2026-03-01", 100);
  const acts = [act({ type: "PURCHASE", accountId: "tax" }, "2025-01-01", 100), act({ type: "PURCHASE", accountId: "tax" }, "2026-02-20", 100), s];
  assert.equal(sale(detectWashSales(acts, accounts), s.id)!.wash!.disallowedLoss, 800);
});

test("selling part of a single recent lot is not a wash sale (Rev. Rul. 56-602)", () => {
  const buy = act({ type: "PURCHASE", accountId: "tax" }, "2026-02-20", 100);
  const s = act({ type: "SALE", accountId: "tax", shortTermGain: -400 }, "2026-03-01", 50);
  assert.equal(detectWashSales([buy, s], accounts).sales.length, 0);
  // Buying more afterwards still triggers it.
  const rebuy = act({ type: "PURCHASE", accountId: "tax" }, "2026-03-10", 20);
  const w = sale(detectWashSales([buy, s, rebuy], accounts), s.id)!.wash!;
  assert.equal(w.matchedShares, 20);
  assert.equal(w.replacements[0].activityId, rebuy.id);
});

test("shares kept from a recent lot still replace shares sold from an older lot", () => {
  const old = act({ type: "PURCHASE", accountId: "tax" }, "2025-01-01", 100);
  const recent = act({ type: "PURCHASE", accountId: "tax" }, "2026-02-20", 100);
  const s = act({ type: "SALE", accountId: "tax", longTermGain: -1500 }, "2026-03-01", 150); // FIFO: all of old, 50 of recent
  assert.equal(sale(detectWashSales([old, recent, s], accounts), s.id)!.wash!.matchedShares, 50);
});

test("recorded dispositions override FIFO", () => {
  const old = act({ type: "PURCHASE", accountId: "tax" }, "2025-01-01", 100);
  const recent = act({ type: "PURCHASE", accountId: "tax" }, "2026-02-20", 100);
  const s = act({ type: "SALE", accountId: "tax", shortTermGain: -800 }, "2026-03-01", 100);
  // The sale took the recent lot, so the old lot is not a replacement (bought outside the window).
  const disp: WashDisposition[] = [{ saleActivityId: s.id, purchaseActivityId: recent.id, acquiredDate: recent.date, shares: 100 }];
  assert.equal(detectWashSales([old, recent, s], accounts, disp).sales.length, 0);
});

test("IRA replacement is permanent; managed accounts are ignored", () => {
  const s = act({ type: "SALE", accountId: "tax", shortTermGain: -1000 }, "2026-03-01", 100);
  const acts = [
    act({ type: "PURCHASE", accountId: "tax" }, "2026-01-02", 100),
    s,
    act({ type: "PURCHASE", accountId: "robo" }, "2026-03-05", 100),
    act({ type: "PURCHASE", accountId: "ira" }, "2026-03-10", 50),
  ];
  const r = detectWashSales(acts, accounts);
  const w = sale(r, s.id)!.wash!;
  assert.equal(w.matchedShares, 50);
  assert.equal(w.permanentlyDisallowed, 500);
  assert.equal(r.purchases[0].deferredTotal, 0);
});

test("a replacement share is used by only one loss sale", () => {
  const acts = [
    act({ type: "PURCHASE", accountId: "tax" }, "2026-01-02", 200),
    act({ type: "SALE", accountId: "tax", shortTermGain: -100 }, "2026-03-01", 100),
    act({ type: "SALE", accountId: "tax", shortTermGain: -100 }, "2026-03-02", 100),
    act({ type: "PURCHASE", accountId: "tax" }, "2026-03-10", 100),
  ];
  const res = detectWashSales(acts, accounts).sales;
  assert.equal(res.length, 1);
  assert.equal(res[0].saleDate, "2026-03-01");
});

test("losses in tax-advantaged accounts are not flagged", () => {
  const acts = [
    act({ type: "PURCHASE", accountId: "ira" }, "2026-01-02", 100),
    act({ type: "SALE", accountId: "ira", shortTermGain: -100 }, "2026-03-01", 100),
    act({ type: "PURCHASE", accountId: "ira" }, "2026-03-10", 100),
  ];
  assert.equal(detectWashSales(acts, accounts).sales.length, 0);
});

test("COHR: deferred loss is released into the later sale of the replacement", () => {
  const buy = act({ type: "PURCHASE", accountId: "tax", ticker: "COHR" }, "2026-07-02", 100);
  const o = act({ type: "SALE", accountId: "tax", ticker: "COHR", shortTermGain: -2650.79 }, "2026-10-02", 100);
  const rep = act({ type: "PURCHASE", accountId: "tax", ticker: "COHR", lotId: "lot1" }, "2026-10-09", 100);
  // Before the replacement is sold: deferred, carried on the lot.
  let r = detectWashSales([buy, o, rep], accounts);
  assert.equal(sale(r, o.id)!.adjustedShortTerm, 0);
  assert.equal(r.purchases[0].lotId, "lot1");
  assert.equal(r.purchases[0].deferredTotal, 2650.79);
  // Called away: the sale absorbs the carried loss, nothing stays deferred.
  const s = act({ type: "SALE", accountId: "tax", ticker: "COHR", shortTermGain: -9000.07 }, "2026-12-04", 100);
  r = detectWashSales([buy, o, rep, s], accounts);
  const released = sale(r, s.id)!;
  assert.equal(released.adjustedShortTerm, -11650.86);
  assert.equal(released.carriedIn[0].term, "SHORT");
  assert.equal(sale(r, o.id)!.wash!.releasedLoss, 2650.79);
  assert.equal(r.purchases[0].deferredTotal, 0);
});

test("carried holding period can make the released amount long-term", () => {
  const buy = act({ type: "PURCHASE", accountId: "tax" }, "2025-06-01", 10);
  const o = act({ type: "SALE", accountId: "tax", shortTermGain: -100 }, "2026-05-01", 10);
  const rep = act({ type: "PURCHASE", accountId: "tax" }, "2026-05-10", 10);
  const s = act({ type: "SALE", accountId: "tax", shortTermGain: 50 }, "2026-07-01", 10);
  const info = sale(detectWashSales([buy, o, rep, s], accounts), s.id)!;
  // 334 days held + 52 days = over a year → long-term.
  assert.equal(info.carriedIn[0].term, "LONG");
  assert.equal(info.adjustedShortTerm, 50);
  assert.equal(info.adjustedLongTerm, -100);
});

test("partial release when only some replacement shares are sold", () => {
  const o = act({ type: "SALE", accountId: "tax", shortTermGain: -1000 }, "2026-03-01", 100);
  const acts = [
    act({ type: "PURCHASE", accountId: "tax" }, "2026-01-02", 100),
    o,
    act({ type: "PURCHASE", accountId: "tax" }, "2026-03-10", 100),
    act({ type: "SALE", accountId: "tax", shortTermGain: 0 }, "2026-06-01", 40),
  ];
  const r = detectWashSales(acts, accounts);
  assert.equal(sale(r, o.id)!.wash!.releasedLoss, 400);
  assert.equal(r.purchases[0].deferredTotal, 600);
});

test("a released sale that ends in a loss can itself be washed (chain)", () => {
  const o = act({ type: "SALE", accountId: "tax", shortTermGain: -100 }, "2026-03-01", 10);
  const s2 = act({ type: "SALE", accountId: "tax", shortTermGain: 0 }, "2026-04-01", 10);
  const acts = [
    act({ type: "PURCHASE", accountId: "tax" }, "2026-01-02", 10),
    o,
    act({ type: "PURCHASE", accountId: "tax" }, "2026-03-10", 10),
    s2,
    act({ type: "PURCHASE", accountId: "tax", lotId: "lot3" }, "2026-04-15", 10),
  ];
  const r = detectWashSales(acts, accounts);
  const info = sale(r, s2.id)!;
  assert.equal(info.wash!.loss, 100);
  assert.equal(info.adjustedShortTerm, 0);
  assert.equal(r.purchases.find((p) => p.lotId === "lot3")!.deferredTotal, 100);
});
