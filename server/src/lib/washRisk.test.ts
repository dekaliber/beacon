import { test } from "node:test";
import assert from "node:assert/strict";
import { findWashRisks, type RiskLot } from "./washRisk.js";
import type { WashAccount, WashActivity } from "./washSales.js";

const accounts: WashAccount[] = [
  { id: "tax", name: "Brokerage", isManaged: false, isTaxAdvantaged: false },
  { id: "tax2", name: "Brokerage 2", isManaged: false, isTaxAdvantaged: false },
  { id: "ira", name: "IRA", isManaged: false, isTaxAdvantaged: true },
  { id: "robo", name: "Robo", isManaged: true, isTaxAdvantaged: false },
];
const TODAY = "2026-12-29";
let n = 0;
function lot(accountId: string, date: string, quantity: number, costPerShare: number): RiskLot {
  return { id: `l${++n}`, accountId, ticker: "XYZ", name: "XYZ Inc", quantity, costPerShare, acquiredDate: new Date(`${date}T00:00:00Z`) };
}
function run(lots: RiskLot[], price = 90, extra: WashActivity[] = []) {
  const acts: WashActivity[] = lots.map((l) => ({
    id: `p-${l.id}`, accountId: l.accountId, ticker: l.ticker, type: "PURCHASE", date: l.acquiredDate!,
    shares: l.quantity, shortTermGain: null, longTermGain: null, lotId: l.id,
  }));
  return findWashRisks(lots, new Map([["XYZ", price]]), [...acts, ...extra], accounts, [], TODAY);
}

test("recent IRA buy puts a taxable loss at permanent risk, pro rata", () => {
  const [r] = run([lot("tax", "2026-01-05", 100, 100), lot("ira", "2026-12-23", 20, 91)]);
  assert.equal(r.unrealizedLoss, 1000);
  assert.equal(r.disallowedLoss, 200);
  assert.equal(r.permanentlyDisallowed, 200);
  assert.equal(r.fullExitAvoids, false);
  assert.deepEqual(r.recentAccounts, ["IRA"]);
  assert.equal(r.clearDate, "2027-01-23");
});

test("latest recent purchase sets the clear date", () => {
  const [r] = run([lot("tax", "2026-01-05", 100, 100), lot("ira", "2026-12-23", 5, 91), lot("tax2", "2026-12-01", 5, 80)]);
  assert.equal(r.lastPurchaseDate, "2026-12-23");
  assert.equal(r.disallowedLoss, 100);
});

test("window is 30 days inclusive", () => {
  const old = lot("tax", "2026-01-05", 100, 100);
  const [r] = run([old, lot("ira", "2026-11-29", 10, 91)]);
  assert.equal(r.clearDate, "2026-12-30");
  assert.equal(run([old, lot("ira", "2026-11-28", 10, 91)]).length, 0);
});

test("a single recent lot at a loss is no risk", () => {
  assert.equal(run([lot("tax", "2026-12-21", 100, 100)]).length, 0);
});

test("two recent loss lots are only a problem if one is kept", () => {
  const [r] = run([lot("tax", "2026-12-21", 50, 100), lot("tax", "2026-12-22", 50, 95)]);
  assert.equal(r.disallowedLoss, 0);
  assert.equal(r.fullExitAvoids, true);
  assert.equal(r.clearDate, "2027-01-22");
});

test("the loss lot's own date doesn't push out the clear date", () => {
  const [r] = run([lot("tax", "2026-12-20", 50, 85), lot("tax", "2026-12-22", 50, 100)]);
  assert.equal(r.recentShares, 50);
  assert.equal(r.clearDate, "2027-01-20");
});

test("a recent gain lot in the same account replaces the loss lot, but a full exit avoids it", () => {
  const [r] = run([lot("tax", "2026-12-21", 50, 100), lot("tax", "2026-12-22", 50, 85)]);
  assert.equal(r.disallowedLoss, 500);
  assert.equal(r.permanentlyDisallowed, 0);
  assert.equal(r.fullExitAvoids, true);
});

test("no risk when only IRA lots are down, nothing is down, or the recent buy is managed", () => {
  assert.equal(run([lot("ira", "2026-01-05", 100, 100), lot("tax", "2026-12-23", 10, 80)]).length, 0);
  assert.equal(run([lot("tax", "2026-01-05", 100, 80), lot("ira", "2026-12-23", 10, 91)]).length, 0);
  assert.equal(run([lot("tax", "2026-01-05", 100, 100), lot("robo", "2026-12-23", 10, 91)]).length, 0);
});

test("a deferred loss counts toward the lot's tax loss", () => {
  // Sold at a $1,000 loss, rebought at 85: up $5/sh on price, down $5/sh for tax.
  const rep = lot("tax", "2026-12-10", 100, 85);
  const recent = lot("ira", "2026-12-23", 100, 91);
  const [r] = run([rep, recent], 90, [
    { id: "b0", accountId: "tax", ticker: "XYZ", type: "PURCHASE", date: new Date("2026-06-01T00:00:00Z"), shares: 100, shortTermGain: null, longTermGain: null },
    { id: "s0", accountId: "tax", ticker: "XYZ", type: "SALE", date: new Date("2026-12-01T00:00:00Z"), shares: 100, shortTermGain: -1000, longTermGain: null },
  ]);
  assert.equal(r.unrealizedLoss, 500);
  assert.equal(r.disallowedLoss, 500);
});
