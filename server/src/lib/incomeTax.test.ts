import { test } from "node:test";
import assert from "node:assert/strict";
import { isSaleCategory, isTaxManaged, resolveTaxEdit, TAX_MANAGED_ERROR } from "./incomeTax.js";

const manual = { subtype: "REGULAR", activityId: null, optionsPositionId: null, amount: "100.00", taxClassification: "ORDINARY" } as const;
const sale = { subtype: "CAPITAL_GAIN", activityId: "a", optionsPositionId: null, amount: "10000.00", taxClassification: "CAPITAL_GAIN" } as const;
const option = { ...sale, activityId: null, optionsPositionId: "p" } as const;
const dividend = { ...manual, subtype: "DIVIDEND", activityId: "a" } as const;

test("resending unchanged fields leaves the taxable amount alone", () => {
  for (const row of [manual, sale, option, dividend])
    assert.deepEqual(resolveTaxEdit(row, { amount: Number(row.amount), taxClassification: row.taxClassification }), {});
  assert.deepEqual(resolveTaxEdit(option, {}), {});
});

test("sales and linked options reject amount and status changes", () => {
  for (const row of [sale, option]) {
    assert.deepEqual(resolveTaxEdit(row, { amount: 5 }), { error: TAX_MANAGED_ERROR });
    assert.deepEqual(resolveTaxEdit(row, { taxClassification: null }), { error: TAX_MANAGED_ERROR });
  }
});

test("other rows follow their amount and status", () => {
  assert.deepEqual(resolveTaxEdit(manual, { amount: 80 }), { taxableAmount: 80 });
  assert.deepEqual(resolveTaxEdit(manual, { taxClassification: "RETURN_OF_CAPITAL" }), { taxableAmount: 0 });
  assert.deepEqual(resolveTaxEdit(manual, { taxClassification: null }), { taxableAmount: null });
  assert.deepEqual(resolveTaxEdit(dividend, { taxClassification: "QUALIFIED" }), { taxableAmount: 100 });
  assert.deepEqual(resolveTaxEdit({ ...manual, taxClassification: null }, { amount: 80 }), { taxableAmount: null });
});

test("unlinked option premium is not managed; only the income Sale category is reserved", () => {
  assert.equal(isTaxManaged({ ...sale, activityId: null }), false);
  assert.equal(isSaleCategory({ name: " sale ", kind: "INCOME" }), true);
  assert.equal(isSaleCategory({ name: "Sale", kind: "EXPENSE" }), false);
  assert.equal(isSaleCategory({ name: "Cap Gains Distribution", kind: "INCOME" }), false);
});
