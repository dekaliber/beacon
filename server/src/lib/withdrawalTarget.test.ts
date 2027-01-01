import test from "node:test";
import assert from "node:assert/strict";
import { inflationFactor, withdrawalTarget } from "./withdrawalTarget.js";

const series = (values: Record<string, number>) => new Map(Object.entries(values));
const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} ≠ ${b}`);

test("start year is unadjusted; later years compare Novembers", () => {
  // December and other months are present but must not be used
  const cpi = series({ "2024-11": 100, "2024-12": 90, "2025-06": 150, "2025-11": 103, "2025-12": 200, "2026-11": 105.06 });
  assert.deepEqual(inflationFactor(cpi, 2025, 2025), { factor: 1, provisional: false });
  near(inflationFactor(cpi, 2025, 2026)!.factor, 1.03);
  near(inflationFactor(cpi, 2025, 2027)!.factor, 1.0506);
  assert.equal(inflationFactor(cpi, 2025, 2027)!.provisional, false);
});

test("an unpublished November falls back to the newest earlier month, provisionally", () => {
  const cpi = series({ "2025-11": 100, "2026-08": 102, "2026-09": 103 });
  const r = inflationFactor(cpi, 2026, 2027)!;
  near(r.factor, 1.03);
  assert.equal(r.provisional, true);
});

test("years past the published data hold at the latest figure", () => {
  const r = inflationFactor(series({ "2024-11": 100, "2025-11": 103 }), 2025, 2028)!;
  near(r.factor, 1.03);
  assert.equal(r.provisional, true);
});

test("no base November means no adjustment can be made", () => {
  assert.equal(inflationFactor(series({ "2026-11": 103 }), 2026, 2027), null);
});

test("an adjusted target reports last year's target and inflation", async () => {
  const load = async () => series({ "2024-11": 100, "2025-11": 103, "2026-11": 105.06 });
  const s = { denominator: 1000, rate: 0.04, startYear: 2025 };
  const t = (await withdrawalTarget(s, 2027, load))!;
  near(t.previous!.rate, 0.0412);
  near(t.previous!.inflation, 0.02);
  near(t.rate!, t.previous!.rate * (1 + t.previous!.inflation));
  assert.equal((await withdrawalTarget(s, 2025, load))!.previous, null);
});

test("target status", async () => {
  const load = async () => series({ "2025-11": 100, "2026-11": 104 });
  const s = { denominator: 1000, rate: 0.04, startYear: 2026 };
  assert.equal(await withdrawalTarget({ ...s, rate: null }, 2027, load), null);
  assert.equal((await withdrawalTarget({ ...s, denominator: null }, 2027, load))!.rate, 0.04);
  assert.equal((await withdrawalTarget(s, 2025, load))!.status, "before_start");
  assert.equal((await withdrawalTarget(s, 2026, load))!.rate, 0.04);
  near((await withdrawalTarget(s, 2027, load))!.rate!, 0.0416);
  const down = await withdrawalTarget(s, 2027, async () => new Map());
  assert.deepEqual([down!.rate, down!.status], [null, "unavailable"]);
});
