import { Router } from "express";
import { z } from "zod";
import { prisma } from "../db/client.js";
import { getUserId } from "../middleware/auth.js";
import { dayOf, recordCashBalance } from "../lib/cashHistory.js";
import { withdrawalTarget } from "../lib/withdrawalTarget.js";
import { monthlyCpi } from "../services/cpi.js";

export const withdrawalRoutes = Router();

// ── Income that left the portfolio ───────────────────────────────────────────
// Income counts as withdrawn when its cash left the investment accounts. Rows
// with a deposit account say so directly: it was deposited to a bank. Rows from
// before the deposit fields existed fall back to the per-type tests below,
// which read accountId as wherever the cash landed. Dated by when the cash
// landed (depositDate), falling back to the income date.
export function withdrawnIncomeWhere(
  userId: string,
  ids: { dividendId: string | null; interestId: string | null; capGainsDivId: string | null },
  start: Date,
  end: Date,
) {
  const { dividendId, interestId, capGainsDivId } = ids;
  const toBank = { depositAccount: { type: { in: ["CHECKING", "SAVINGS"] as ("CHECKING" | "SAVINGS")[] } } };
  const legacy = (cond: Record<string, unknown>) => ({ depositAccountId: null, ...cond });
  const notOptionsPremium = { NOT: { OR: [{ optionsPositionId: { not: null } }, { category: { name: "Options Premium" } }] } };
  return {
    account: { isJoint: false, userId },
    AND: [
      { OR: [{ depositDate: { gte: start, lte: end } }, { depositDate: null, date: { gte: start, lte: end } }] },
      {
        OR: [
          // Auto-confirmed dividends
          { subtype: "DIVIDEND" as const, OR: [legacy({ isCashReceived: true }), toBank] },
          // Manually logged dividends
          ...(dividendId
            ? [{ categoryId: dividendId, subtype: { not: "DIVIDEND" as const }, OR: [legacy({ isCashReceived: true }), toBank] }]
            : []),
          // Interest earned inside an investment account (swept out with the cash).
          // Interest on a bank account was never in the portfolio, so it isn't a
          // withdrawal; it's left out of both the total and the ledger.
          ...(interestId
            ? [{ categoryId: interestId, account: { type: "INVESTMENT" as const }, OR: [legacy({}), toBank] }]
            : []),
          // Cap Gains Distribution
          ...(capGainsDivId ? [{ categoryId: capGainsDivId, OR: [legacy({}), toBank] }] : []),
          // Sale proceeds to a banking account. Exclude options-premium income, which is
          // also subtype CAPITAL_GAIN (short-term) and often lands in a cash account but
          // is not a stock-sale withdrawal. Options premium is identified by a linked
          // optionsPositionId OR the "Options Premium" category (the latter also covers
          // historical rows with no leg link); real sale proceeds have neither.
          {
            subtype: "CAPITAL_GAIN" as const,
            ...notOptionsPremium,
            OR: [legacy({ account: { type: { in: ["CHECKING", "SAVINGS"] as ("CHECKING" | "SAVINGS")[] } } }), toBank],
          },
          // Return of capital
          { subtype: "RETURN_OF_CAPITAL" as const, OR: [legacy({}), toBank] },
        ],
      },
    ],
  };
}

// ── Investment settings (singleton) ──────────────────────────────────────────

async function getOrCreateInvestmentSettings(userId: string) {
  const existing = await prisma.investmentSettings.findFirst({ where: { userId } });
  if (existing) return existing;
  return prisma.investmentSettings.create({ data: { userId } });
}

const investmentSettingsSchema = z.object({
  withdrawalRateDenominator: z.number().positive().nullable(),
  withdrawalRateTarget: z.number().min(0).max(1).nullable(),
  withdrawalStartYear: z.number().int().min(1950).max(2100).nullable(),
});

// GET /api/withdrawals/settings
withdrawalRoutes.get("/settings", async (req, res) => {
  const userId = getUserId(req);
  const settings = await getOrCreateInvestmentSettings(userId);
  res.json({
    withdrawalRateDenominator: settings.withdrawalRateDenominator
      ? parseFloat(settings.withdrawalRateDenominator.toString())
      : null,
    withdrawalRateTarget: settings.withdrawalRateTarget
      ? parseFloat(settings.withdrawalRateTarget.toString())
      : null,
    withdrawalStartYear: settings.withdrawalStartYear,
  });
});

// PATCH /api/withdrawals/settings
withdrawalRoutes.patch("/settings", async (req, res) => {
  const userId = getUserId(req);
  const parsed = investmentSettingsSchema.partial().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  const settings = await getOrCreateInvestmentSettings(userId);
  const updated = await prisma.investmentSettings.update({
    where: { id: settings.id },
    data: {
      ...(parsed.data.withdrawalRateDenominator !== undefined && {
        withdrawalRateDenominator: parsed.data.withdrawalRateDenominator,
      }),
      ...(parsed.data.withdrawalRateTarget !== undefined && {
        withdrawalRateTarget: parsed.data.withdrawalRateTarget,
      }),
      ...(parsed.data.withdrawalStartYear !== undefined && {
        withdrawalStartYear: parsed.data.withdrawalStartYear,
      }),
    },
  });
  res.json({
    withdrawalRateDenominator: updated.withdrawalRateDenominator
      ? parseFloat(updated.withdrawalRateDenominator.toString())
      : null,
    withdrawalRateTarget: updated.withdrawalRateTarget
      ? parseFloat(updated.withdrawalRateTarget.toString())
      : null,
    withdrawalStartYear: updated.withdrawalStartYear,
  });
});

// ── Withdrawal type helpers ───────────────────────────────────────────────────

type WithdrawalType =
  | "dividend"
  | "interest"
  | "cap_gains_dist"
  | "sale_proceeds"
  | "return_of_capital"
  | "transfer"
  | "reinvestment";

interface WithdrawalEvent {
  id: string;
  date: string;
  type: WithdrawalType;
  description: string;
  account: { id: string; name: string; color: string | null; type: string };
  toAccount?: { id: string; name: string; color: string | null; type: string };
  amount: string;
  isEditable: boolean;
  incomeId?: string;
  transferId?: string;
  // True for a future-dated transfer that has not yet cleared. Shown as a
  // tentative row so it can be edited or deleted; excluded from all totals.
  isPending?: boolean;
}

const DIVIDEND_CATEGORY = "Dividend";
const INTEREST_CATEGORY = "Interest";
const CAP_GAINS_DIST_CATEGORY = "Cap Gains Distribution";

// Fetch the IDs of the special income categories
async function getSpecialCategoryIds(userId: string): Promise<{
  dividendId: string | null;
  interestId: string | null;
  capGainsDivId: string | null;
}> {
  const cats = await prisma.category.findMany({
    where: {
      userId,
      name: { in: [DIVIDEND_CATEGORY, INTEREST_CATEGORY, CAP_GAINS_DIST_CATEGORY] },
      kind: "INCOME",
    },
    select: { id: true, name: true },
  });
  return {
    dividendId: cats.find((c) => c.name === DIVIDEND_CATEGORY)?.id ?? null,
    interestId: cats.find((c) => c.name === INTEREST_CATEGORY)?.id ?? null,
    capGainsDivId: cats.find((c) => c.name === CAP_GAINS_DIST_CATEGORY)?.id ?? null,
  };
}

// Process any unconfirmed portfolio↔banking transfers whose date has passed.
// INVESTMENT→BANKING: debit cashBalance (non-managed only), credit banking balance.
// BANKING→INVESTMENT: debit banking balance, credit cashBalance (non-managed only).
async function processPendingWithdrawalTransfers(userId: string): Promise<void> {
  const now = new Date();
  const bankingTypes = ["CHECKING" as const, "SAVINGS" as const];

  // INVESTMENT → BANKING (withdrawals)
  const pendingOut = await prisma.transfer.findMany({
    where: {
      isConfirmed: false,
      date: { lte: now },
      fromAccount: { type: "INVESTMENT", isJoint: false, userId },
      toAccount: { type: { in: bankingTypes }, isJoint: false, userId },
    },
    include: {
      fromAccount: { select: { id: true, isManaged: true } },
      toAccount: { select: { id: true } },
    },
  });

  for (const t of pendingOut) {
    const amount = parseFloat(t.amount.toString());
    await prisma.$transaction(async (tx) => {
      await tx.transfer.update({ where: { id: t.id }, data: { isConfirmed: true } });
      await tx.account.update({
        where: { id: t.toAccount.id },
        data: { balance: { increment: amount }, balanceUpdatedAt: now },
      });
      if (!t.fromAccount.isManaged) {
        await tx.account.update({
          where: { id: t.fromAccount.id },
          data: { cashBalance: { decrement: amount }, cashBalanceUpdatedAt: now },
        });
        await recordCashBalance(tx, t.fromAccount.id, dayOf(t.date), "TRANSFER");
      }
    });
  }

  // BANKING → INVESTMENT (reinvestments)
  const pendingIn = await prisma.transfer.findMany({
    where: {
      isConfirmed: false,
      date: { lte: now },
      fromAccount: { type: { in: bankingTypes }, isJoint: false, userId },
      toAccount: { type: "INVESTMENT", isJoint: false, userId },
    },
    include: {
      fromAccount: { select: { id: true } },
      toAccount: { select: { id: true, isManaged: true } },
    },
  });

  for (const t of pendingIn) {
    const amount = parseFloat(t.amount.toString());
    await prisma.$transaction(async (tx) => {
      await tx.transfer.update({ where: { id: t.id }, data: { isConfirmed: true } });
      await tx.account.update({
        where: { id: t.fromAccount.id },
        data: { balance: { decrement: amount }, balanceUpdatedAt: now },
      });
      if (!t.toAccount.isManaged) {
        await tx.account.update({
          where: { id: t.toAccount.id },
          data: { cashBalance: { increment: amount }, cashBalanceUpdatedAt: now },
        });
        await recordCashBalance(tx, t.toAccount.id, dayOf(t.date), "TRANSFER");
      }
    });
  }
}

// ── GET /api/withdrawals/summary ─────────────────────────────────────────────

withdrawalRoutes.get("/summary", async (req, res) => {
  const userId = getUserId(req);
  const todayParamEarly = typeof req.query.today === "string" ? req.query.today : null;
  const todayForYear = todayParamEarly ? new Date(`${todayParamEarly}T12:00:00`) : new Date();
  const year = req.query.year ? parseInt(req.query.year as string) : todayForYear.getFullYear();

  await processPendingWithdrawalTransfers(userId);

  const { dividendId, interestId, capGainsDivId } = await getSpecialCategoryIds(userId);

  const startOfYear = new Date(`${year}-01-01T00:00:00.000Z`);
  const endOfYear = new Date(`${year}-12-31T23:59:59.999Z`);

  // Fetch qualifying income rows for the year
  const incomeRows = (await prisma.income.findMany({
    where: withdrawnIncomeWhere(userId, { dividendId, interestId, capGainsDivId }, startOfYear, endOfYear),
    select: { amount: true, date: true, depositDate: true },
  })).map((r) => ({ amount: r.amount, date: r.depositDate ?? r.date }));

  // INVESTMENT→BANKING confirmed transfers (positive — withdrawals)
  const outTransferRows = await prisma.transfer.findMany({
    where: {
      date: { gte: startOfYear, lte: endOfYear },
      isConfirmed: true,
      fromAccount: { type: "INVESTMENT", isJoint: false, userId },
      toAccount: { type: { in: ["CHECKING", "SAVINGS"] }, isJoint: false, userId },
    },
    select: { amount: true, date: true },
  });

  // BANKING→INVESTMENT confirmed transfers (negative — reinvestments)
  const inTransferRows = await prisma.transfer.findMany({
    where: {
      date: { gte: startOfYear, lte: endOfYear },
      isConfirmed: true,
      fromAccount: { type: { in: ["CHECKING", "SAVINGS"] }, isJoint: false, userId },
      toAccount: { type: "INVESTMENT", isJoint: false, userId },
    },
    select: { amount: true, date: true },
  });

  // Aggregate by month — reinvestments subtract from the total
  const monthTotals: Record<string, number> = {};
  for (const row of [...incomeRows, ...outTransferRows]) {
    const key = row.date.toISOString().slice(0, 7);
    monthTotals[key] = (monthTotals[key] ?? 0) + parseFloat(row.amount.toString());
  }
  for (const row of inTransferRows) {
    const key = row.date.toISOString().slice(0, 7);
    monthTotals[key] = (monthTotals[key] ?? 0) - parseFloat(row.amount.toString());
  }

  // Build month summaries for the year — use client-supplied local date to avoid UTC drift
  const todayParam = typeof req.query.today === "string" ? req.query.today : null;
  const todayLocal = todayParam ? new Date(`${todayParam}T12:00:00`) : new Date();
  const currentYear = todayLocal.getFullYear();
  const currentMonth = todayLocal.getMonth() + 1; // 1-indexed

  const monthlySummaries = [];
  for (let m = 1; m <= 12; m++) {
    const key = `${year}-${String(m).padStart(2, "0")}`;
    if (monthTotals[key] !== undefined || (year < currentYear || m <= currentMonth)) {
      monthlySummaries.push({ month: key, total: monthTotals[key] ?? 0 });
    }
  }

  // YTD total (months 1..currentMonth in current year, or full year if past)
  const ytdMonths = year < currentYear ? 12 : currentMonth;
  const ytdKeys = Array.from({ length: ytdMonths }, (_, i) =>
    `${year}-${String(i + 1).padStart(2, "0")}`
  );
  const ytdTotal = ytdKeys.reduce((sum, k) => sum + (monthTotals[k] ?? 0), 0);

  // The two sides of ytdTotal: everything counted out (income + investment→bank
  // transfers) and the bank→investment reinvestments subtracted from it.
  const inYtd = (d: Date) => ytdKeys.includes(d.toISOString().slice(0, 7));
  const sumYtd = (rows: Array<{ amount: { toString(): string }; date: Date }>) =>
    rows.reduce((s, r) => (inYtd(r.date) ? s + parseFloat(r.amount.toString()) : s), 0);
  const ytdWithdrawals = sumYtd([...incomeRows, ...outTransferRows]);
  const ytdDeposits = sumYtd(inTransferRows);

  const settings = await getOrCreateInvestmentSettings(userId);
  const target = await withdrawalTarget(
    {
      denominator: settings.withdrawalRateDenominator ? Number(settings.withdrawalRateDenominator) : null,
      rate: settings.withdrawalRateTarget ? Number(settings.withdrawalRateTarget) : null,
      startYear: settings.withdrawalStartYear,
    },
    year,
    monthlyCpi,
  );

  res.json({ year, ytdTotal, ytdWithdrawals, ytdDeposits, ytdMonths, monthlySummaries, target });
});

// ── GET /api/withdrawals ─────────────────────────────────────────────────────

withdrawalRoutes.get("/", async (req, res) => {
  const userId = getUserId(req);
  const year = req.query.year ? parseInt(req.query.year as string) : new Date().getFullYear();

  await processPendingWithdrawalTransfers(userId);

  const { dividendId, interestId, capGainsDivId } = await getSpecialCategoryIds(userId);

  const startOfYear = new Date(`${year}-01-01T00:00:00.000Z`);
  const endOfYear = new Date(`${year}-12-31T23:59:59.999Z`);

  const accountSelect = { id: true, name: true, color: true, type: true };

  // Income rows
  const incomeRows = await prisma.income.findMany({
    where: withdrawnIncomeWhere(userId, { dividendId, interestId, capGainsDivId }, startOfYear, endOfYear),
    include: {
      account: { select: accountSelect },
      depositAccount: { select: accountSelect },
      category: { select: { name: true } },
    },
    orderBy: { date: "desc" },
  });

  // INVESTMENT→BANKING transfer rows (withdrawals). Unconfirmed rows are future-dated
  // transfers that have not cleared yet; they are listed as pending so they remain
  // editable, and are excluded from every total.
  const outTransferRows = await prisma.transfer.findMany({
    where: {
      date: { gte: startOfYear, lte: endOfYear },
      fromAccount: { type: "INVESTMENT", isJoint: false, userId },
      toAccount: { type: { in: ["CHECKING", "SAVINGS"] }, isJoint: false, userId },
    },
    include: {
      fromAccount: { select: accountSelect },
      toAccount: { select: accountSelect },
    },
    orderBy: { date: "desc" },
  });

  // BANKING→INVESTMENT transfer rows (reinvestments — shown as negative offsets)
  const inTransferRows = await prisma.transfer.findMany({
    where: {
      date: { gte: startOfYear, lte: endOfYear },
      fromAccount: { type: { in: ["CHECKING", "SAVINGS"] }, isJoint: false, userId },
      toAccount: { type: "INVESTMENT", isJoint: false, userId },
    },
    include: {
      fromAccount: { select: accountSelect },
      toAccount: { select: accountSelect },
    },
    orderBy: { date: "desc" },
  });

  // Map income rows to WithdrawalEvent
  const incomeEvents: WithdrawalEvent[] = incomeRows.map((row) => {
    let type: WithdrawalType = "dividend";
    if (row.subtype === "CAPITAL_GAIN") type = "sale_proceeds";
    else if (row.subtype === "RETURN_OF_CAPITAL") type = "return_of_capital";
    else if (row.categoryId === interestId) type = "interest";
    else if (row.categoryId === capGainsDivId) type = "cap_gains_dist";

    return {
      id: `income-${row.id}`,
      date: (row.depositDate ?? row.date).toISOString(),
      type,
      description: row.source ?? row.category?.name ?? "",
      account: row.account,
      ...(row.depositAccount && row.depositAccount.id !== row.account.id ? { toAccount: row.depositAccount } : {}),
      amount: row.amount.toString(),
      isEditable: false,
      incomeId: row.id,
    };
  });

  // Map INVESTMENT→BANKING transfer rows (withdrawals, positive amount)
  const transferEvents: WithdrawalEvent[] = outTransferRows.map((row) => ({
    id: `transfer-${row.id}`,
    date: row.date.toISOString(),
    type: "transfer" as WithdrawalType,
    description: row.description,
    account: row.fromAccount,
    toAccount: row.toAccount,
    amount: row.amount.toString(),
    isEditable: true,
    transferId: row.id,
    isPending: !row.isConfirmed,
  }));

  // Map BANKING→INVESTMENT transfer rows (reinvestments, stored as positive but rendered negative)
  const reinvestmentEvents: WithdrawalEvent[] = inTransferRows.map((row) => ({
    id: `transfer-${row.id}`,
    date: row.date.toISOString(),
    type: "reinvestment" as WithdrawalType,
    description: row.description,
    account: row.fromAccount,
    toAccount: row.toAccount,
    amount: row.amount.toString(),
    isEditable: true,
    transferId: row.id,
    isPending: !row.isConfirmed,
  }));

  // Merge all events and sort descending by date
  const events = [...incomeEvents, ...transferEvents, ...reinvestmentEvents].sort(
    (a, b) => new Date(b.date).getTime() - new Date(a.date).getTime()
  );

  res.json(events);
});
