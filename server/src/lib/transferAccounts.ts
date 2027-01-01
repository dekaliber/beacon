export interface TransferAccount {
  id: string;
  type: string;
  isJoint: boolean;
}

const isBanking = (a: TransferAccount) => a.type === "CHECKING" || a.type === "SAVINGS";

/**
 * Error message if money can't move between these accounts, null if it can.
 * Recurring transfers may run between any two bank accounts, joint included.
 * Everything else is a portfolio transfer (Withdrawals page): one non-joint
 * investment account and one non-joint bank account.
 */
export function transferAccountsError(
  from: TransferAccount | null | undefined,
  to: TransferAccount | null | undefined,
  { recurring }: { recurring: boolean },
): string | null {
  if (!from || !to) return "One or both accounts not found.";
  if (from.id === to.id) return "Source and destination accounts must be different.";
  if (recurring && isBanking(from) && isBanking(to)) return null;
  if (from.isJoint || to.isJoint) return "Joint accounts cannot be used for portfolio transfers.";

  const portfolio =
    (from.type === "INVESTMENT" && isBanking(to)) || (isBanking(from) && to.type === "INVESTMENT");
  if (portfolio) return null;
  return recurring
    ? "Recurring transfers must be between bank accounts (Checking/Savings), or a bank and an Investment account."
    : "One account must be a brokerage (Investment) account and the other must be a banking (Checking/Savings) account.";
}
