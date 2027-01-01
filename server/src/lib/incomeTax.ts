import type { IncomeSubtype, Prisma, TaxClassification } from "@prisma/client";

// ── Who owns an income row's tax figures ───────────────────────────────────────
// A recorded sale's income, and premium income linked to an options position,
// carry an amount and a taxable amount computed from that sale or position (a
// gain, or $0 for an assigned leg). Editing them as income would overwrite those
// figures, so only the sale or position may change them. Every other row's
// taxable amount follows its own amount and tax status.

type IncomeLinks = { subtype: IncomeSubtype; activityId: string | null; optionsPositionId: string | null };

/** Income written by a sale recorded in an investment account. */
export const isRecordedSale = (i: Pick<IncomeLinks, "subtype" | "activityId">): boolean =>
  i.activityId != null && i.subtype === "CAPITAL_GAIN";

/** Amount and tax status are owned by the linked sale or options position. */
export const isTaxManaged = (i: IncomeLinks): boolean => isRecordedSale(i) || i.optionsPositionId != null;

/** Taxable amount of a row that isn't tax-managed. */
export function taxableAmountFor(taxClassification: TaxClassification | null, amount: number): number | null {
  if (taxClassification === null) return null;
  return taxClassification === "RETURN_OF_CAPITAL" ? 0 : amount;
}

export const TAX_MANAGED_ERROR =
  "The amount and tax status come from the linked sale or option. Edit that instead.";

type TaxPatch = { amount?: number; taxClassification?: TaxClassification | null };

/**
 * What an edit does to the taxable amount. Forms resend every field, so only
 * values that really differ count as changes; with none, it's left alone.
 */
export function resolveTaxEdit(
  existing: IncomeLinks & { amount: unknown; taxClassification: TaxClassification | null },
  patch: TaxPatch,
): { error: string } | { taxableAmount?: number | null } {
  const oldAmount = Number(existing.amount);
  const amountChanged = patch.amount !== undefined && Math.abs(patch.amount - oldAmount) >= 0.005;
  const statusChanged = patch.taxClassification !== undefined && patch.taxClassification !== existing.taxClassification;
  if (!amountChanged && !statusChanged) return {};
  if (isTaxManaged(existing)) return { error: TAX_MANAGED_ERROR };
  return {
    taxableAmount: taxableAmountFor(
      patch.taxClassification !== undefined ? patch.taxClassification : existing.taxClassification,
      patch.amount ?? oldAmount,
    ),
  };
}

// ── Sale category ──────────────────────────────────────────────────────────────
// Reserved for recorded sales: a sale logged by hand has no cost basis or holding
// period, so its gain can't be taxed correctly.

const SALE_CATEGORY = "Sale";

export const MANUAL_SALE_ERROR =
  "Sales can't be logged as income. Record the sale from its Investment Account page instead.";

export const isSaleCategory = (c: { name: string; kind: string } | null | undefined): boolean =>
  c?.kind === "INCOME" && c.name.trim().toLowerCase() === SALE_CATEGORY.toLowerCase();

/** The user's Sale income category, created if they don't have one. */
export async function saleCategoryId(tx: Prisma.TransactionClient, userId: string): Promise<string> {
  const existing = await tx.category.findFirst({
    where: { userId, name: { equals: SALE_CATEGORY, mode: "insensitive" }, kind: "INCOME" },
    select: { id: true },
  });
  if (existing) return existing.id;
  const created = await tx.category.create({
    data: { userId, name: SALE_CATEGORY, kind: "INCOME" },
    select: { id: true },
  });
  return created.id;
}
