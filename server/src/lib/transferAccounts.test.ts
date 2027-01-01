import { test } from "node:test";
import assert from "node:assert/strict";
import { transferAccountsError } from "./transferAccounts.js";

const checking = { id: "c", type: "CHECKING", isJoint: false };
const savings = { id: "s", type: "SAVINGS", isJoint: false };
const joint = { id: "j", type: "CHECKING", isJoint: true };
const brokerage = { id: "b", type: "INVESTMENT", isJoint: false };
const jointBrokerage = { id: "jb", type: "INVESTMENT", isJoint: true };
const card = { id: "cc", type: "CREDIT_CARD", isJoint: false };

test("recurring transfers run between bank accounts, joint included", () => {
  assert.equal(transferAccountsError(checking, savings, { recurring: true }), null);
  assert.equal(transferAccountsError(checking, joint, { recurring: true }), null);
});

test("one-off transfers still need one investment and one bank account", () => {
  assert.match(transferAccountsError(checking, savings, { recurring: false })!, /brokerage/);
  assert.match(transferAccountsError(brokerage, joint, { recurring: false })!, /Joint/);
  assert.equal(transferAccountsError(brokerage, checking, { recurring: false }), null);
  assert.equal(transferAccountsError(checking, brokerage, { recurring: false }), null);
});

test("same, missing and unsupported accounts are always rejected", () => {
  for (const recurring of [true, false]) {
    assert.match(transferAccountsError(checking, checking, { recurring })!, /different/);
    assert.match(transferAccountsError(checking, null, { recurring })!, /not found/);
    assert.ok(transferAccountsError(checking, card, { recurring }));
    assert.match(transferAccountsError(checking, jointBrokerage, { recurring })!, /Joint/);
  }
});
