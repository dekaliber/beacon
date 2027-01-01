/**
 * Accounts to offer in a picker: hidden ones are left out unless already in use
 * (`keepIds`), so an existing selection still shows and can be changed.
 */
export function selectableAccounts<T extends { id: string; isHidden?: boolean }>(
  accounts: T[],
  keepIds: (string | null | undefined)[],
): T[] {
  return accounts.filter((a) => !a.isHidden || keepIds.includes(a.id));
}
