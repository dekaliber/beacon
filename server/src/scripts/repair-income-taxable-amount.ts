/**
 * Repair Income.taxableAmount on rows an edit in the Income page overwrote.
 *
 * Before the fix in lib/incomeTax.ts, saving the income form reset taxableAmount
 * to the full amount (wrong for recorded sales and assigned options), and editing
 * only the amount in the table left the old taxableAmount behind. This recomputes
 * what each row should hold and reports the ones that differ:
 *
 *   sale    linked SALE activity: its short-term + long-term gain
 *   option  linked position: the chain's net premium, less the assigned leg's own
 *           premium (that folds into the stock leg) — as routes/options.ts writes it
 *   other   its own amount, or 0 for a return of capital
 *
 * Only taxableAmount is written. A linked option whose amount no longer matches its
 * position is reported but never changed: that's a different problem, for
 * resync-options-premium-income.ts.
 *
 * Dry-run by default. --apply writes, and saves a JSON log of old and new values.
 * --only limits either mode to the given income ids.
 *
 *   npx tsx src/scripts/repair-income-taxable-amount.ts
 *   npx tsx src/scripts/repair-income-taxable-amount.ts --apply [--only id1,id2]
 *   DATABASE_URL='...' npx tsx src/scripts/repair-income-taxable-amount.ts [--apply]
 */

import { writeFileSync } from "fs";
import { PrismaClient } from "@prisma/client";
import { isRecordedSale, taxableAmountFor } from "../lib/incomeTax.js";
import { legNetPremium } from "../lib/optionPremium.js";

const APPLY = process.argv.includes("--apply");
const onlyAt = process.argv.indexOf("--only");
const ONLY = onlyAt >= 0 ? (process.argv[onlyAt + 1] ?? "").split(",").filter(Boolean) : null;
if (ONLY && ONLY.length === 0) throw new Error("--only needs at least one income id");

const prisma = new PrismaClient();
const round2 = (n: number) => Math.round(n * 100) / 100;
const usd = (n: number | null) => (n === null ? "none" : n.toLocaleString("en-US", { style: "currency", currency: "USD" }));
const day = (d: Date) => d.toISOString().slice(0, 10);

type Repair = { id: string; kind: "sale" | "option" | "other"; source: string | null; before: number | null; after: number | null };

async function main() {
  const rows = await prisma.income.findMany({
    where: ONLY ? { id: { in: ONLY } } : {},
    include: { category: true, account: true, activity: true, optionsPosition: true },
    orderBy: { date: "asc" },
  });

  const repairs: Repair[] = [];
  const mismatched: string[] = [];

  for (const inc of rows) {
    const amount = Number(inc.amount);
    const before = inc.taxableAmount === null ? null : Number(inc.taxableAmount);
    const details: string[] = [];
    let kind: Repair["kind"];
    let after: number | null;

    if (isRecordedSale(inc) && inc.activity?.type === "SALE") {
      const a = inc.activity;
      kind = "sale";
      after = round2(Number(a.shortTermGain ?? 0) + Number(a.longTermGain ?? 0));
      details.push(
        `${Number(a.shares)} shares at ${usd(Number(a.pricePerShare))}, cost basis ${usd(Number(a.costBasis))}`,
        `short-term gain ${usd(Number(a.shortTermGain ?? 0))}, long-term gain ${usd(Number(a.longTermGain ?? 0))}`,
      );
    } else if (inc.optionsPosition) {
      const p = inc.optionsPosition;
      kind = "option";
      const legs = p.groupId ? await prisma.optionsPosition.findMany({ where: { groupId: p.groupId } }) : [p];
      const net = round2(legs.reduce((s, l) => s + legNetPremium(l), 0));
      if (Math.abs(net - amount) >= 0.005) {
        mismatched.push(`${inc.id}  ${day(inc.date)}  ${inc.source}  amount ${usd(amount)}, position says ${usd(net)}`);
        continue;
      }
      const own = round2(legNetPremium(p));
      after = p.outcome === "ASSIGNED" ? round2(net - own) : net;
      details.push(
        `${p.outcome}, ${legs.length} leg${legs.length === 1 ? "" : "s"}; this leg's own premium ${usd(own)}` +
          (p.outcome === "ASSIGNED" ? " (folds into the stock)" : ""),
      );
    } else {
      // A row with no tax status has no taxable amount to keep in step.
      if (inc.taxClassification === null) continue;
      kind = "other";
      after = taxableAmountFor(inc.taxClassification, amount);
    }

    if (before !== null && after !== null && Math.abs(before - after) < 0.011) continue;
    repairs.push({ id: inc.id, kind, source: inc.source, before, after });

    console.log(`${kind.toUpperCase()}  ${day(inc.date)}  ${inc.source ?? "(no source)"}  [${inc.id}]`);
    console.log(`  ${inc.category?.name ?? "No category"} · ${inc.taxClassification} · ${inc.account.name}`);
    for (const d of details) console.log(`  ${d}`);
    console.log(`  amount ${usd(amount)}   taxable ${usd(before)} → ${usd(after)}`);
    console.log(`  created ${day(inc.createdAt)}, last updated ${day(inc.updatedAt)}\n`);
  }

  console.log(`${rows.length} rows checked, ${repairs.length} to repair.`);
  if (mismatched.length) {
    console.log(`\n${mismatched.length} linked option rows don't match their position (not changed):`);
    for (const m of mismatched) console.log(`  ${m}`);
  }

  if (!APPLY) {
    console.log("\nDry run: nothing was changed. Pass --apply to write.");
    return;
  }
  if (repairs.length === 0) return;
  const log = `backfill-income-taxable-amount.${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
  writeFileSync(log, JSON.stringify(repairs, null, 2));
  await prisma.$transaction(
    repairs.map((r) => prisma.income.update({ where: { id: r.id }, data: { taxableAmount: r.after } })),
  );
  console.log(`\nRepaired ${repairs.length} rows. Old and new values saved to ${log}`);
}

main()
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
