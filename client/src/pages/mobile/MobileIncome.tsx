import React, { useState, useMemo, useRef, useEffect, useCallback } from "react";
import { Plus, X, ChevronDown, ChevronRight, Check, ArrowUp, ArrowRight, Trash2, Calendar, Search, Filter } from "lucide-react";
import { BeaconLoader } from "@/components/BeaconLoader";
import { useApi } from "@/hooks/useApi";
import { getIncome, getAccounts, getFlatCategories, createIncome, updateIncome, deleteIncome } from "@/api";
import { selectableAccounts } from "@/lib/selectableAccounts";
import { formatCurrency, formatDate, localToday, cn, parseAmount } from "@/lib/utils";
import type { Account, Category, Income } from "@/types";
import { SectionLabel } from "@/components/Typography";
import { NoteIndicator } from "@/components/NoteIndicator";
import { useIncomeDepositFields, landingAccount, depositedElsewhere } from "@/lib/incomeDeposit";
import { useIncomeTaxStatus, assignableCategories, isTaxManaged, taxManagedNote } from "@/lib/incomeTaxStatus";

const INCOME_ACCOUNT_TYPES = ["CHECKING", "SAVINGS", "INVESTMENT"];

// ── Category picker with search ───────────────────────────────────────────────

function CategoryPicker({ categories, initialId = "", onChange }: { categories: Category[]; initialId?: string; onChange?: (id: string) => void }) {
  const [selectedId, setSelectedId] = useState(initialId);
  const [search, setSearch] = useState("");
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  const flatOptions = useMemo(() => {
    const parents = categories.filter((c) => !c.parentId);
    const children = categories.filter((c) => c.parentId);
    const opts: { id: string; label: string; parentLabel?: string }[] = [];
    for (const parent of parents) {
      const kids = children.filter((c) => c.parentId === parent.id);
      if (kids.length === 0) {
        opts.push({ id: parent.id, label: parent.name });
      } else {
        for (const child of kids) {
          opts.push({ id: child.id, label: child.name, parentLabel: parent.name });
        }
      }
    }
    return opts;
  }, [categories]);

  const filtered = useMemo(() => {
    const q = search.toLowerCase().trim();
    if (!q) return flatOptions;
    return flatOptions.filter((o) => {
      const text = (o.parentLabel ? o.parentLabel + " " : "") + o.label;
      return text.toLowerCase().includes(q);
    });
  }, [search, flatOptions]);

  const selectedOption = flatOptions.find((o) => o.id === selectedId);
  const selectedLabel = selectedOption
    ? selectedOption.parentLabel
      ? `${selectedOption.parentLabel} › ${selectedOption.label}`
      : selectedOption.label
    : null;

  useEffect(() => {
    function handleClickOutside(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        setOpen(false);
        setSearch("");
      }
    }
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, []);

  const handleOpen = () => {
    setOpen(true);
    setTimeout(() => searchRef.current?.focus(), 50);
  };

  const handleSelect = (id: string) => {
    setSelectedId(id);
    onChange?.(id);
    setOpen(false);
    setSearch("");
  };

  return (
    <div className="relative" ref={ref}>
      <input type="hidden" name="categoryId" value={selectedId} />
      <button
        type="button"
        onClick={handleOpen}
        className="relative w-full rounded-md border border-border bg-[rgba(255,255,255,0.78)] py-2.5 pl-3 pr-8 text-left text-13 text-foreground"
      >
        <span className="text-foreground">
          {selectedLabel ?? "No category"}
        </span>
        <ChevronDown className="pointer-events-none absolute right-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
      </button>

      {open && (
        <div className="absolute left-0 right-0 top-full z-10 mt-1 rounded-md border border-border bg-background shadow-md">
          <div className="border-b border-border p-2">
            <input
              ref={searchRef}
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search categories…"
              className="w-full rounded-md px-3 py-1.5 text-sm focus:outline-none"
            />
          </div>
          <div className="max-h-52 overflow-y-auto">
            <button
              type="button"
              className={`flex w-full items-center justify-between px-3 py-2.5 text-left text-sm hover:bg-muted ${!selectedId ? "font-medium text-primary" : "text-muted-foreground"}`}
              onClick={() => handleSelect("")}
            >
              No category
              {!selectedId && <Check className="h-4 w-4 shrink-0" />}
            </button>
            {filtered.map((o) => (
              <button
                key={o.id}
                type="button"
                className={`flex w-full items-center justify-between px-3 py-2 text-left hover:bg-muted ${selectedId === o.id ? "bg-primary/5" : ""}`}
                onClick={() => handleSelect(o.id)}
              >
                <span className="flex flex-col">
                  {o.parentLabel && (
                    <span className="tp-caption leading-tight">{o.parentLabel}</span>
                  )}
                  <span className={`text-sm ${selectedId === o.id ? "font-medium text-primary" : ""}`}>
                    {o.label}
                  </span>
                </span>
                {selectedId === o.id && <Check className="h-4 w-4 shrink-0 text-primary" />}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

// ── Add / Edit Income Modal ────────────────────────────────────────────────────

function MobileIncomeModal({
  open,
  onClose,
  onSaved,
  accounts,
  categories,
  income = null,
}: {
  open: boolean;
  onClose: () => void;
  onSaved: () => void;
  accounts: Account[];
  categories: Category[];
  income?: Income | null;
}) {
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { taxClassification, setTaxClassification, applyCategory } = useIncomeTaxStatus(open, income, categories);
  const [showMore, setShowMore] = useState(!!income?.notes);
  const deposit = useIncomeDepositFields(open, income, accounts);
  const accountOptions = selectableAccounts(accounts, [
    deposit.accountId, deposit.depositAccountId, income?.accountId, income?.depositAccountId,
  ]);
  const isEditing = income != null;
  const isActivityLinked = income?.activityId != null;
  const taxLocked = income != null && isTaxManaged(income);

  useEffect(() => {
    if (open) {
      setConfirmDelete(false);
      setShowMore(!!income?.notes);
      setError(null);
    }
  }, [open, income]);

  useEffect(() => {
    if (!open) return;
    const scrollY = window.scrollY;
    document.body.style.overflow = "hidden";
    document.body.style.position = "fixed";
    document.body.style.top = `-${scrollY}px`;
    document.body.style.width = "100%";
    return () => {
      document.body.style.overflow = "";
      document.body.style.position = "";
      document.body.style.top = "";
      document.body.style.width = "";
      window.scrollTo(0, scrollY);
    };
  }, [open]);

  if (!open) return null;

  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setError(null);
    const fd = new FormData(e.currentTarget);
    const amount = parseAmount(fd.get("amount") as string);
    if (!fd.get("amount") || isNaN(amount) || amount <= 0) { setError("Amount is required"); return; }
    if (!fd.get("accountId")) { setError("Account is required"); return; }
    if (deposit.depositDate && deposit.depositDate < deposit.date) { setError("Transferred date can't be before the date"); return; }
    setSaving(true);
    try {
      const data: Record<string, unknown> = {
        amount: parseAmount(fd.get("amount") as string),
        source: (fd.get("source") as string) || undefined,
        date: fd.get("date") as string,
        accountId: fd.get("accountId") as string,
        ...deposit.depositPayload(),
        categoryId: (fd.get("categoryId") as string) || undefined,
        taxClassification: taxClassification || null,
        // Textarea only renders while "more" is open: absent → leave notes
        // untouched; present but empty → null so clearing actually clears it.
        notes: fd.has("notes") ? ((fd.get("notes") as string) || null) : undefined,
      };
      if (isEditing) {
        await updateIncome(income.id, data);
      } else {
        await createIncome(data);
      }
      onSaved();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save income");
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[60] flex flex-col bg-background">
      {/* Header */}
      <div className="flex h-14 shrink-0 items-center justify-between border-b border-border px-4">
        <h2 className="tp-panel-title">{isEditing ? "Edit Income" : "Add Income"}</h2>
        <button
          type="button"
          onClick={onClose}
          className="rounded-md p-2 text-muted-foreground hover:bg-muted"
          aria-label="Close"
        >
          <X className="h-5 w-5" />
        </button>
      </div>

      {/* Scrollable form */}
      <form id="mobile-income-form" onSubmit={handleSubmit} noValidate className="flex-1 overflow-y-auto overscroll-contain">
        <div className="space-y-5 p-4">
          {error && (
            <div className="rounded-md bg-down/10 px-3 py-2 text-sm text-down">
              {error}
            </div>
          )}

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="mb-1.5 block text-sm font-medium">Amount</label>
              <div className="relative">
                <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-sm text-muted-foreground">
                  $
                </span>
                <input
                  name="amount"
                  type="text"
                  inputMode="decimal"
                  placeholder="0.00"
                  defaultValue={income ? parseFloat(income.amount).toFixed(2) : undefined}
                  // readOnly, not disabled: a disabled input is left out of the form data
                  readOnly={taxLocked}
                  className="w-full rounded-md border border-border py-2.5 pl-7 pr-3 text-sm read-only:bg-muted read-only:text-muted-foreground focus:border-primary focus:outline-none"
                />
              </div>
              {taxLocked && <p className="mt-1 text-xs text-muted-foreground">{taxManagedNote(income)}</p>}
            </div>
            <div>
              <label className="mb-1.5 block text-sm font-medium">Date</label>
              <div className="relative">
                <input
                  name="date"
                  type="date"
                  value={deposit.date}
                  onChange={(e) => deposit.setDate(e.target.value)}
                  className="w-full appearance-none rounded-md border border-border px-3 py-2.5 pr-8 text-sm text-foreground focus:border-primary focus:outline-none"
                />
                <Calendar className="pointer-events-none absolute right-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              </div>
            </div>
          </div>

          <div>
            <label className="mb-1.5 block text-sm font-medium">
              Source <span className="font-normal text-muted-foreground">(optional)</span>
            </label>
            <input
              name="source"
              type="text"
              placeholder="e.g. ACME Corp dividends, Chase savings interest…"
              defaultValue={income?.source ?? ""}
              className="w-full rounded-md border border-border px-3 py-2.5 text-sm focus:border-primary focus:outline-none"
            />
          </div>

          <div>
            <label className="mb-1.5 block text-sm font-medium">Category</label>
            <CategoryPicker
              categories={assignableCategories(categories, income)}
              initialId={income?.categoryId ?? ""}
              onChange={applyCategory}
            />
          </div>

          <div>
            <label className="mb-1.5 block text-sm font-medium">Account</label>
            <div className="relative">
              <select
                name="accountId"
                value={deposit.accountId}
                onChange={(e) => deposit.setAccountId(e.target.value)}
                className="appearance-none w-full rounded-md border border-border py-2.5 pl-2 pr-6 text-sm text-foreground"
              >
                <option value="" disabled>Select account…</option>
                {accountOptions.map((a) => (
                  <option key={a.id} value={a.id}>{a.name}</option>
                ))}
              </select>
              <ChevronDown className="pointer-events-none absolute right-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            </div>
          </div>

          {/* Where and when the cash landed: follows Date and Account until set */}
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="mb-1.5 block text-sm font-medium">Deposited To</label>
              <div className="relative">
                <select
                  value={deposit.depositAccountId}
                  onChange={(e) => deposit.setDepositAccountId(e.target.value)}
                  className="appearance-none w-full rounded-md border border-border py-2.5 pl-2 pr-6 text-sm text-foreground"
                >
                  <option value="">Same as account</option>
                  {accountOptions.map((a) => (
                    <option key={a.id} value={a.id}>{a.name}</option>
                  ))}
                </select>
                <ChevronDown className="pointer-events-none absolute right-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              </div>
            </div>
            <div>
              <label className="mb-1.5 block text-sm font-medium">Deposit Date</label>
              <div className="relative">
                <input
                  type="date"
                  value={deposit.depositDate}
                  min={deposit.date || undefined}
                  onChange={(e) => deposit.setDepositDate(e.target.value)}
                  className="w-full appearance-none rounded-md border border-border px-3 py-2.5 pr-8 text-sm text-foreground focus:border-primary focus:outline-none"
                />
                <Calendar className="pointer-events-none absolute right-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              </div>
            </div>
          </div>

          <div>
            <label className="mb-1.5 block text-sm font-medium">Tax Status</label>
            <div className="relative">
              <select
                value={taxClassification}
                onChange={(e) => setTaxClassification(e.target.value)}
                disabled={taxLocked}
                className="appearance-none w-full rounded-md border border-border py-2.5 pl-2 pr-6 text-sm text-foreground disabled:bg-muted disabled:text-muted-foreground"
              >
                <option value="">Not specified</option>
                <option value="CAPITAL_GAIN">Capital Gain</option>
                <option value="ORDINARY">Ordinary</option>
                <option value="QUALIFIED">Qualified</option>
                <option value="RETURN_OF_CAPITAL">Return of Capital</option>
                <option value="TAX_EXEMPT">Tax-Exempt</option>
              </select>
              <ChevronDown className="pointer-events-none absolute right-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            </div>
          </div>

          {/* Collapsible "More options" section */}
          <div className="border-t border-border pt-4">
            <button
              type="button"
              onClick={() => setShowMore((v) => !v)}
              className="flex items-center gap-1.5 text-sm font-medium text-muted-foreground"
            >
              {showMore
                ? <ChevronDown className="h-4 w-4" />
                : <ChevronRight className="h-4 w-4" />}
              More options
            </button>

            {showMore && (
              <div className="mt-4 space-y-4">
                <div>
                  <label className="mb-1.5 block text-sm font-medium">Notes</label>
                  <textarea
                    name="notes"
                    rows={3}
                    placeholder="Additional notes…"
                    defaultValue={income?.notes ?? ""}
                    className="w-full rounded-md border border-border px-3 py-2.5 text-sm focus:border-primary focus:outline-none"
                  />
                </div>
              </div>
            )}
          </div>
        </div>
      </form>

      {/* Sticky footer */}
      <div className="shrink-0 border-t border-border p-4">
        <div className="flex gap-3">
          {isEditing && (
            confirmDelete ? (
              <button
                type="button"
                disabled={deleting}
                onClick={async () => {
                  setDeleting(true);
                  try {
                    await deleteIncome(income.id);
                    onSaved();
                    onClose();
                  } catch {
                    setError("Failed to delete income");
                    setDeleting(false);
                    setConfirmDelete(false);
                  }
                }}
                className="rounded-md bg-down px-3 py-2.5 text-sm font-medium text-white disabled:opacity-50 transition-colors"
              >
                {deleting ? "Deleting…" : "Confirm?"}
              </button>
            ) : (
              <button
                type="button"
                onClick={() => { if (!isActivityLinked) setConfirmDelete(true); }}
                title={isActivityLinked ? "Investment-linked transactions cannot be manually deleted" : undefined}
                className={`rounded-md border border-border p-2.5 transition-colors ${
                  isActivityLinked
                    ? "cursor-not-allowed opacity-40 text-muted-foreground"
                    : "text-muted-foreground hover:border-down hover:text-down"
                }`}
                aria-label="Delete income"
              >
                <Trash2 className="h-4 w-4" />
              </button>
            )
          )}
          <button
            type="button"
            onClick={() => { onClose(); setConfirmDelete(false); }}
            className="flex-1 rounded-md border border-border bg-card shadow-soft backdrop-blur-sm backdrop-saturate-[130%] py-2.5 text-sm font-medium text-muted-foreground hover:bg-white/[.88] transition-colors"
          >
            Cancel
          </button>
          <button
            type="submit"
            form="mobile-income-form"
            disabled={saving}
            className="flex-1 rounded-md bg-gradient-to-b from-primary to-primary-deep py-2.5 text-sm font-medium border border-primary/60 shadow-accent text-white hover:brightness-105 active:brightness-95 disabled:opacity-50"
          >
            {saving ? "Saving…" : isEditing ? "Save Changes" : "Add Income"}
          </button>
        </div>
      </div>
    </div>
  );
}

// ── Income row ─────────────────────────────────────────────────────────────────

function IncomeRow({
  income,
  upcoming = false,
  onTap,
}: {
  income: Income;
  upcoming?: boolean;
  onTap?: () => void;
}) {
  const notReceived = !upcoming && !income.isCashReceived;
  // Category is omitted: it mostly repeats the Dividend/Options/Sale badge.
  // Fall back to it only when there's no source, so the row is never blank.
  const title = income.source || income.category?.name || "—";

  return (
    <div
      className={`py-3 px-4 ${upcoming ? "italic opacity-60" : notReceived ? "bg-muted" : ""} ${onTap ? "cursor-pointer active:opacity-60" : ""}`}
      onClick={onTap}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <p className={`truncate font-medium ${notReceived ? "text-muted-foreground" : ""}`}>
            {title}
          </p>
          <NoteIndicator notes={income.notes} tooltip={false} />
          {income.subtype === "DIVIDEND" && (
            <span className="shrink-0 rounded-full px-1.5 py-0.5 text-10 font-medium bg-violet-soft text-violet-deep">Dividend</span>
          )}
          {(() => {
            const isOptions = income.optionsPositionId != null || income.category?.name === "Options Premium";
            if (isOptions) return <span className="shrink-0 rounded-full px-1.5 py-0.5 text-10 font-medium bg-teal-soft text-teal-deep">Options</span>;
            if (income.subtype === "CAPITAL_GAIN") return <span className="shrink-0 rounded-full px-1.5 py-0.5 text-10 font-medium bg-blue-soft text-blue-deep">Sale</span>;
            return null;
          })()}
        </div>
        <span className={`shrink-0 font-semibold ${!upcoming && income.isCashReceived ? "text-up" : "text-muted-foreground"}`}>
          +{formatCurrency(income.amount)}
        </span>
      </div>
      <div className={`mt-0.5 flex items-center gap-1.5 text-sm ${notReceived ? "text-muted-foreground/70" : "text-muted-foreground"}`}>
        <span className="truncate">{formatDate(income.date)} · {income.account.name}</span>
        {depositedElsewhere(income) && (
          <>
            <ArrowRight className="h-3 w-3 shrink-0" aria-label="deposited to" />
            <span className="truncate">{landingAccount(income).name}</span>
          </>
        )}
      </div>
    </div>
  );
}

// ── Filter state ──────────────────────────────────────────────────────────────

interface IncomeFilterState {
  accountIds: string[];
  categoryIds: string[];
  startDate: string;
  endDate: string;
  datePreset: string;
  showOnlyReceived: boolean;
  hasNotes: boolean;
}

const INCOME_DEFAULT_FILTERS: IncomeFilterState = {
  accountIds: [],
  categoryIds: [],
  startDate: `${new Date().getFullYear()}-01-01`,
  endDate: "",
  datePreset: "This year",
  showOnlyReceived: true,
  hasNotes: false,
};

function loadIncomeFilters(): IncomeFilterState {
  try {
    const get = (key: string) => {
      const item = localStorage.getItem(`beacon-income-${key}`);
      return item !== null ? JSON.parse(item) : null;
    };
    return {
      accountIds: get("accountIds") ?? INCOME_DEFAULT_FILTERS.accountIds,
      categoryIds: get("categoryIds") ?? INCOME_DEFAULT_FILTERS.categoryIds,
      startDate: get("startDate") ?? INCOME_DEFAULT_FILTERS.startDate,
      endDate: get("endDate") ?? INCOME_DEFAULT_FILTERS.endDate,
      datePreset: get("datePreset") ?? INCOME_DEFAULT_FILTERS.datePreset,
      showOnlyReceived: get("showOnlyReceived") ?? INCOME_DEFAULT_FILTERS.showOnlyReceived,
      hasNotes: get("hasNotes") ?? INCOME_DEFAULT_FILTERS.hasNotes,
    };
  } catch {
    return { ...INCOME_DEFAULT_FILTERS };
  }
}

function saveIncomeFilters(filters: IncomeFilterState) {
  localStorage.setItem("beacon-income-accountIds", JSON.stringify(filters.accountIds));
  localStorage.setItem("beacon-income-categoryIds", JSON.stringify(filters.categoryIds));
  localStorage.setItem("beacon-income-startDate", JSON.stringify(filters.startDate));
  localStorage.setItem("beacon-income-endDate", JSON.stringify(filters.endDate));
  localStorage.setItem("beacon-income-datePreset", JSON.stringify(filters.datePreset));
  localStorage.setItem("beacon-income-showOnlyReceived", JSON.stringify(filters.showOnlyReceived));
  localStorage.setItem("beacon-income-hasNotes", JSON.stringify(filters.hasNotes));
}

// ── Filter sheet ──────────────────────────────────────────────────────────────

function MobileIncomeFilterSheet({
  open,
  onClose,
  staged,
  setStaged,
  onApply,
  onReset,
  accounts,
  categories,
  dateRangePresets,
  todayStr,
}: {
  open: boolean;
  onClose: () => void;
  staged: IncomeFilterState;
  setStaged: React.Dispatch<React.SetStateAction<IncomeFilterState>>;
  onApply: () => void;
  onReset: () => void;
  accounts: Account[];
  categories: Category[];
  dateRangePresets: { label: string; start: string; end: string }[];
  todayStr: string;
}) {
  const [accountOpen, setAccountOpen] = useState(false);
  const [categoryOpen, setCategoryOpen] = useState(false);
  const [dateOpen, setDateOpen] = useState(true);
  const [catSearch, setCatSearch] = useState("");

  useEffect(() => {
    if (!open) return;
    const scrollY = window.scrollY;
    document.body.style.overflow = "hidden";
    document.body.style.position = "fixed";
    document.body.style.top = `-${scrollY}px`;
    document.body.style.width = "100%";
    return () => {
      document.body.style.overflow = "";
      document.body.style.position = "";
      document.body.style.top = "";
      document.body.style.width = "";
      window.scrollTo(0, scrollY);
    };
  }, [open]);

  const visibleAccounts = selectableAccounts(accounts, staged.accountIds);
  const personalAccounts = visibleAccounts.filter((a) => !a.isJoint);
  const jointAccounts = visibleAccounts.filter((a) => a.isJoint);

  const flatCatOptions = useMemo(() => {
    const parents = categories.filter((c) => !c.parentId);
    const children = categories.filter((c) => c.parentId);
    const opts: { id: string; label: string; parentLabel?: string }[] = [];
    for (const parent of parents) {
      const kids = children.filter((c) => c.parentId === parent.id);
      if (kids.length === 0) {
        opts.push({ id: parent.id, label: parent.name });
      } else {
        for (const child of kids) {
          opts.push({ id: child.id, label: child.name, parentLabel: parent.name });
        }
      }
    }
    return opts;
  }, [categories]);

  const filteredCats = useMemo(() => {
    const q = catSearch.toLowerCase().trim();
    if (!q) return flatCatOptions;
    return flatCatOptions.filter((o) => {
      const text = (o.parentLabel ? o.parentLabel + " " : "") + o.label;
      return text.toLowerCase().includes(q);
    });
  }, [catSearch, flatCatOptions]);

  const toggleAccount = (id: string) =>
    setStaged((s) => ({
      ...s,
      accountIds: s.accountIds.includes(id)
        ? s.accountIds.filter((x) => x !== id)
        : [...s.accountIds, id],
    }));

  const toggleCategory = (id: string) =>
    setStaged((s) => ({
      ...s,
      categoryIds: s.categoryIds.includes(id)
        ? s.categoryIds.filter((x) => x !== id)
        : [...s.categoryIds, id],
    }));

  return (
    <>
      {/* Backdrop */}
      <div
        className={cn(
          "fixed inset-0 z-[55] bg-black/50 transition-opacity duration-200",
          open ? "opacity-100" : "pointer-events-none opacity-0"
        )}
        onClick={onClose}
      />

      {/* Sheet */}
      <div
        className={cn(
          "fixed bottom-0 left-0 right-0 z-[60] flex flex-col bg-background rounded-t-2xl max-h-[85vh] overflow-hidden shadow-xl transition-transform duration-250 ease-out",
          open ? "translate-y-0" : "translate-y-full"
        )}
      >
        {/* Drag handle */}
        <div className="mx-auto mt-3 mb-6 h-1 w-10 rounded-full bg-muted-foreground/30" />

        {/* Header */}
        <div className="flex items-center justify-between px-4 pb-3 shrink-0 border-b border-border">
          <h2 className="tp-panel-title">Filters</h2>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md p-2 text-muted-foreground hover:bg-muted"
            aria-label="Close filters"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Scrollable content */}
        <div className="flex-1 overflow-y-auto overscroll-contain divide-y divide-border">

          {/* Account */}
          <div>
            <div
              className="flex cursor-pointer items-center px-4 py-3"
              onClick={() => setAccountOpen((v) => !v)}
            >
              <span className="flex-1 text-sm font-medium">Account{staged.accountIds.length > 0 && <span className="ml-1.5 font-normal text-muted-foreground">({staged.accountIds.length} selected)</span>}</span>
              {accountOpen && (
                <div className="mr-3 flex items-center gap-2 shrink-0" onClick={(e) => e.stopPropagation()}>
                  <button type="button" onClick={() => setStaged((s) => ({ ...s, accountIds: visibleAccounts.map((a) => a.id) }))} className="text-xs text-primary">All</button>
                  <span className="tp-caption/40">·</span>
                  <button type="button" onClick={() => setStaged((s) => ({ ...s, accountIds: [] }))} className="tp-caption">None</button>
                </div>
              )}
              <ChevronDown className={`h-4 w-4 text-muted-foreground transition-transform duration-150 ${accountOpen ? "rotate-180" : ""}`} />
            </div>
            {accountOpen && (
              <div className="px-4 pb-3">
                <div className="grid grid-cols-2 gap-x-3 gap-y-2">
                  <div className="space-y-1.5">
                    {personalAccounts.length > 0 && (
                      <SectionLabel>Personal</SectionLabel>
                    )}
                    {personalAccounts.map((a) => {
                      const sel = staged.accountIds.includes(a.id);
                      return (
                        <button
                          key={a.id}
                          type="button"
                          onClick={() => toggleAccount(a.id)}
                          className={`flex w-full items-center gap-2 rounded-md border px-2.5 py-2 text-left text-sm transition-colors ${sel ? "border-primary bg-primary/5" : "border-border"}`}
                        >
                          <span className={`flex h-4 w-4 shrink-0 items-center justify-center rounded border ${sel ? "border-primary bg-primary" : "border-border"}`}>
                            {sel && <Check className="h-2.5 w-2.5 text-white" />}
                          </span>
                          <span className={`truncate text-xs ${sel ? "font-medium text-primary" : ""}`}>{a.name}</span>
                        </button>
                      );
                    })}
                  </div>
                  <div className="space-y-1.5">
                    {jointAccounts.length > 0 && (
                      <SectionLabel>Joint</SectionLabel>
                    )}
                    {jointAccounts.map((a) => {
                      const sel = staged.accountIds.includes(a.id);
                      return (
                        <button
                          key={a.id}
                          type="button"
                          onClick={() => toggleAccount(a.id)}
                          className={`flex w-full items-center gap-2 rounded-md border px-2.5 py-2 text-left text-sm transition-colors ${sel ? "border-primary bg-primary/5" : "border-border"}`}
                        >
                          <span className={`flex h-4 w-4 shrink-0 items-center justify-center rounded border ${sel ? "border-primary bg-primary" : "border-border"}`}>
                            {sel && <Check className="h-2.5 w-2.5 text-white" />}
                          </span>
                          <span className={`truncate text-xs ${sel ? "font-medium text-primary" : ""}`}>{a.name}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Categories */}
          <div>
            <div
              className="flex cursor-pointer items-center px-4 py-3"
              onClick={() => setCategoryOpen((v) => !v)}
            >
              <span className="flex-1 text-sm font-medium">Categories{staged.categoryIds.length > 0 && <span className="ml-1.5 font-normal text-muted-foreground">({staged.categoryIds.length} selected)</span>}</span>
              {categoryOpen && (
                <div className="mr-3 flex items-center gap-2 shrink-0" onClick={(e) => e.stopPropagation()}>
                  <button type="button" onClick={() => setStaged((s) => ({ ...s, categoryIds: [...new Set([...s.categoryIds, ...filteredCats.map((o) => o.id)])] }))} className="text-xs text-primary">All</button>
                  <span className="tp-caption/40">·</span>
                  <button type="button" onClick={() => { const ids = new Set(filteredCats.map((o) => o.id)); setStaged((s) => ({ ...s, categoryIds: s.categoryIds.filter((id) => !ids.has(id)) })); }} className="tp-caption">None</button>
                </div>
              )}
              <ChevronDown className={`h-4 w-4 text-muted-foreground transition-transform duration-150 ${categoryOpen ? "rotate-180" : ""}`} />
            </div>
            {categoryOpen && (
              <div className="px-4 pb-3 space-y-2">
                <input
                  type="text"
                  value={catSearch}
                  onChange={(e) => setCatSearch(e.target.value)}
                  placeholder="Search categories…"
                  className="w-full rounded-md px-3 py-2 text-sm focus:outline-none"
                />
                <div className="max-h-44 overflow-y-auto rounded-md border border-border">
                  {filteredCats.length === 0 ? (
                    <p className="px-3 py-2 text-sm text-muted-foreground">No categories found</p>
                  ) : (
                    filteredCats.map((o) => {
                      const sel = staged.categoryIds.includes(o.id);
                      return (
                        <button
                          key={o.id}
                          type="button"
                          onClick={() => toggleCategory(o.id)}
                          className={`flex w-full items-center gap-2.5 px-3 py-2 text-left hover:bg-muted ${sel ? "bg-primary/5" : ""}`}
                        >
                          <span className={`flex h-4 w-4 shrink-0 items-center justify-center rounded border ${sel ? "border-primary bg-primary" : "border-border"}`}>
                            {sel && <Check className="h-2.5 w-2.5 text-white" />}
                          </span>
                          <span className="flex min-w-0 flex-col">
                            {o.parentLabel && (
                              <span className="text-xs leading-tight text-muted-foreground">{o.parentLabel}</span>
                            )}
                            <span className={`text-sm ${sel ? "font-medium text-primary" : ""}`}>{o.label}</span>
                          </span>
                        </button>
                      );
                    })
                  )}
                </div>
              </div>
            )}
          </div>

          {/* Date Range */}
          <div>
            <button
              type="button"
              className="flex w-full items-center justify-between px-4 py-3"
              onClick={() => setDateOpen((v) => !v)}
            >
              <span className="text-sm font-medium">Date Range</span>
              <ChevronDown className={`h-4 w-4 text-muted-foreground transition-transform duration-150 ${dateOpen ? "rotate-180" : ""}`} />
            </button>
            {dateOpen && (
              <div className="px-4 pb-3 space-y-3">
                <div className="relative">
                  <select
                    value={staged.datePreset}
                    onChange={(e) => {
                      const label = e.target.value;
                      if (label === "Custom") {
                        setStaged((s) => ({ ...s, datePreset: "Custom" }));
                      } else {
                        const preset = dateRangePresets.find((p) => p.label === label);
                        if (preset) setStaged((s) => ({ ...s, datePreset: label, startDate: preset.start, endDate: preset.end }));
                      }
                    }}
                    className="appearance-none w-full rounded-md border border-border py-2.5 pl-2 pr-6 text-sm text-foreground focus:border-primary focus:outline-none"
                  >
                    {dateRangePresets.map((p) => (
                      <option key={p.label} value={p.label}>{p.label}</option>
                    ))}
                    <option value="Custom">Custom</option>
                  </select>
                  <ChevronDown className="pointer-events-none absolute right-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <div className="relative">
                    <input
                      type="date"
                      value={staged.startDate}
                      onChange={(e) => setStaged((s) => ({ ...s, startDate: e.target.value, datePreset: "Custom" }))}
                      className="w-full appearance-none rounded-md border border-border px-3 py-2.5 pr-8 text-sm text-foreground focus:border-primary focus:outline-none"
                    />
                    <Calendar className="pointer-events-none absolute right-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                  </div>
                  <div className="relative">
                    <input
                      type="date"
                      value={staged.endDate || todayStr}
                      onChange={(e) => setStaged((s) => ({ ...s, endDate: e.target.value, datePreset: "Custom" }))}
                      className="w-full appearance-none rounded-md border border-border px-3 py-2.5 pr-8 text-sm text-foreground focus:border-primary focus:outline-none"
                    />
                    <Calendar className="pointer-events-none absolute right-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Show only received toggle */}
          <div className="flex items-center gap-3 px-4 py-3">
            <button
              type="button"
              role="switch"
              aria-checked={staged.showOnlyReceived}
              onClick={() => setStaged((s) => ({ ...s, showOnlyReceived: !s.showOnlyReceived }))}
              className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors focus:outline-none ${staged.showOnlyReceived ? "bg-primary" : "bg-border"}`}
            >
              <span className={`pointer-events-none inline-block h-4 w-4 rounded-full bg-white shadow transition-transform ${staged.showOnlyReceived ? "translate-x-4" : "translate-x-0"}`} />
            </button>
            <span
              className="select-none cursor-pointer text-sm"
              onClick={() => setStaged((s) => ({ ...s, showOnlyReceived: !s.showOnlyReceived }))}
            >
              Show only received income
            </span>
          </div>

          {/* Notes-only toggle */}
          <div className="flex items-center gap-3 px-4 py-3">
            <button
              type="button"
              role="switch"
              aria-checked={staged.hasNotes}
              onClick={() => setStaged((s) => ({ ...s, hasNotes: !s.hasNotes }))}
              className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors focus:outline-none ${staged.hasNotes ? "bg-primary" : "bg-border"}`}
            >
              <span className={`pointer-events-none inline-block h-4 w-4 rounded-full bg-white shadow transition-transform ${staged.hasNotes ? "translate-x-4" : "translate-x-0"}`} />
            </button>
            <span
              className="select-none cursor-pointer text-sm"
              onClick={() => setStaged((s) => ({ ...s, hasNotes: !s.hasNotes }))}
            >
              Show only income with notes
            </span>
          </div>

        </div>

        {/* Bottom action buttons */}
        <div className="shrink-0 border-t border-border p-4">
          <div className="flex gap-3">
            <button
              type="button"
              onClick={() => { onReset(); onClose(); }}
              className="flex-1 rounded-md border border-border bg-card shadow-soft backdrop-blur-sm backdrop-saturate-[130%] py-2.5 text-13 font-medium text-muted-foreground transition-colors hover:bg-white/[.88]"
            >
              Reset to defaults
            </button>
            <button
              type="button"
              onClick={() => { onApply(); onClose(); }}
              className="flex-1 rounded-md bg-gradient-to-b from-primary to-primary-deep py-2.5 text-sm font-medium border border-primary/60 shadow-accent text-white hover:brightness-105 active:brightness-95"
            >
              Apply
            </button>
          </div>
        </div>
      </div>
    </>
  );
}

// ── Page ──────────────────────────────────────────────────────────────────────

const UPCOMING_PREVIEW = 4;

export function MobileIncome() {
  const [modalOpen, setModalOpen] = useState(false);
  const [editingIncome, setEditingIncome] = useState<Income | null>(null);
  const [upcomingExpanded, setUpcomingExpanded] = useState(false);
  const [currentPage, setCurrentPage] = useState(1);
  const [allIncomes, setAllIncomes] = useState<Income[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [showBackToTop, setShowBackToTop] = useState(false);
  const [loadingIncome, setLoadingIncome] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const [searchQuery, setSearchQuery] = useState("");
  const [appliedSearch, setAppliedSearch] = useState("");
  const appliedSearchRef = useRef("");
  const [filterOpen, setFilterOpen] = useState(false);
  const [staged, setStaged] = useState<IncomeFilterState>(() => loadIncomeFilters());
  const [applied, setApplied] = useState<IncomeFilterState>(() => loadIncomeFilters());
  const appliedFiltersRef = useRef<IncomeFilterState>(loadIncomeFilters());
  const sentinelRef = useRef<HTMLDivElement>(null);
  const loadingMoreRef = useRef(false);
  const today = localToday();

  const dateRangePresets = useMemo(() => {
    const now = new Date();
    const year = now.getFullYear();
    const pad = (n: number) => String(n).padStart(2, "0");
    const fmt = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    const pastYear = new Date(now); pastYear.setFullYear(pastYear.getFullYear() - 1); pastYear.setDate(pastYear.getDate() + 1);
    const past90 = new Date(now); past90.setDate(past90.getDate() - 90);
    const lastMonthStart = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const lastMonthEnd = new Date(now.getFullYear(), now.getMonth(), 0);
    return [
      { label: "This year", start: `${year}-01-01`, end: "" },
      { label: String(year - 1), start: `${year - 1}-01-01`, end: `${year - 1}-12-31` },
      { label: "Past year", start: fmt(pastYear), end: "" },
      { label: "Past 90 days", start: fmt(past90), end: "" },
      { label: "This month", start: `${year}-${pad(now.getMonth() + 1)}-01`, end: "" },
      { label: "Last month", start: fmt(lastMonthStart), end: fmt(lastMonthEnd) },
    ];
  }, []);

  // Pending: dated after today or transferred after today. Mirrors the applied
  // filters and search so both sections answer the same question.
  const upcomingParams = useMemo(() => {
    const params: Record<string, string> = { pending: "true", today, sortBy: "date", sortOrder: "asc", limit: "100" };
    if (applied.accountIds.length > 0) params.accountIds = applied.accountIds.join(",");
    if (applied.categoryIds.length > 0) params.categoryIds = applied.categoryIds.join(",");
    if (appliedSearch.trim()) params.search = appliedSearch.trim();
    if (applied.hasNotes) params.hasNotes = "true";
    return params;
  }, [today, applied, appliedSearch]);

  useEffect(() => {
    let cancelled = false;
    setLoadingIncome(true);
    const q = appliedSearchRef.current;
    const f = appliedFiltersRef.current;
    const isDefaultDateFilter = (
      f.startDate === INCOME_DEFAULT_FILTERS.startDate &&
      f.endDate === INCOME_DEFAULT_FILTERS.endDate
    );
    const params: Record<string, string> = {
      sortBy: "date", sortOrder: "desc",
      limit: q ? "100" : "50",
      page: currentPage.toString(),
      ...(q ? { search: q } : {}),
    };
    if (f.categoryIds.length > 0) params.categoryIds = f.categoryIds.join(",");
    if (f.accountIds.length > 0) params.accountIds = f.accountIds.join(",");
    if (q && isDefaultDateFilter) {
      params.endDate = today;
    } else {
      params.startDate = f.startDate || INCOME_DEFAULT_FILTERS.startDate;
      const endDate = f.endDate || today;
      params.endDate = endDate > today ? today : endDate;
    }
    if (!f.showOnlyReceived) params.showOnlyReceived = "false";
    if (f.hasNotes) params.hasNotes = "true";
    // Pending income (future date or future transfer) lives in its own section
    params.pending = "false";
    params.today = today;
    getIncome(params)
      .then((result) => {
        if (cancelled || !result) return;
        const { data, pagination: pag } = result;
        if (pag.page === 1) {
          setAllIncomes(data ?? []);
        } else {
          setAllIncomes((prev) => [...prev, ...(data ?? [])]);
        }
        setHasMore(pag.page < pag.totalPages);
        loadingMoreRef.current = false;
        setLoadingIncome(false);
      })
      .catch(() => {
        if (!cancelled) {
          loadingMoreRef.current = false;
          setLoadingIncome(false);
        }
      });
    return () => { cancelled = true; };
  }, [today, currentPage, refreshKey]);

  const { data: upcomingData, refetch: refetchUpcoming } = useApi(
    () => getIncome(upcomingParams),
    [upcomingParams],
    `mobile-income-upcoming-${JSON.stringify(upcomingParams)}`
  );
  const { data: accounts } = useApi(() => getAccounts({ includeHidden: true }), [], "accounts");
  const { data: incomeCategories } = useApi(() => getFlatCategories("INCOME"), [], "categories-INCOME");

  const eligibleAccounts = useMemo(
    () =>
      (accounts ?? [])
        .filter((a) => INCOME_ACCOUNT_TYPES.includes(a.type))
        .sort((a, b) => a.name.localeCompare(b.name)),
    [accounts]
  );

  // Infinite scroll sentinel
  useEffect(() => {
    const sentinel = sentinelRef.current;
    if (!sentinel || !hasMore) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting && !loadingMoreRef.current) {
          loadingMoreRef.current = true;
          setCurrentPage((p) => p + 1);
        }
      },
      { rootMargin: "200px" }
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasMore]);

  // Back to top button
  useEffect(() => {
    const handleScroll = () => setShowBackToTop(window.scrollY > 2500);
    window.addEventListener("scroll", handleScroll, { passive: true });
    return () => window.removeEventListener("scroll", handleScroll);
  }, []);

  const upcomingIncomes = upcomingData?.data ?? [];
  const visibleUpcoming = upcomingExpanded ? upcomingIncomes : upcomingIncomes.slice(0, UPCOMING_PREVIEW);
  const hiddenUpcomingCount = upcomingIncomes.length - UPCOMING_PREVIEW;

  const commitSearch = useCallback((q: string) => {
    appliedSearchRef.current = q;
    setAppliedSearch(q);
    setCurrentPage(1);
    setAllIncomes([]);
    setHasMore(false);
    loadingMoreRef.current = false;
    setRefreshKey((k) => k + 1);
  }, []);

  const applyFilters = useCallback((filters: IncomeFilterState) => {
    appliedFiltersRef.current = filters;
    setApplied(filters);
    saveIncomeFilters(filters);
    setCurrentPage(1);
    setAllIncomes([]);
    setHasMore(false);
    loadingMoreRef.current = false;
    setRefreshKey((k) => k + 1);
  }, []);

  const resetFilters = useCallback(() => {
    const defaults = { ...INCOME_DEFAULT_FILTERS };
    appliedFiltersRef.current = defaults;
    setApplied(defaults);
    setStaged(defaults);
    saveIncomeFilters(defaults);
    setCurrentPage(1);
    setAllIncomes([]);
    setHasMore(false);
    loadingMoreRef.current = false;
    setRefreshKey((k) => k + 1);
  }, []);

  const hasActiveFilters = !!(
    applied.accountIds.length > 0 ||
    applied.categoryIds.length > 0 ||
    applied.startDate !== INCOME_DEFAULT_FILTERS.startDate ||
    (applied.endDate && applied.endDate !== today) ||
    !applied.showOnlyReceived ||
    applied.hasNotes
  );

  const handleSaved = useCallback(() => {
    setCurrentPage(1);
    setAllIncomes([]);
    setHasMore(false);
    loadingMoreRef.current = false;
    setRefreshKey((k) => k + 1);
    refetchUpcoming();
  }, [refetchUpcoming]);

  if (loadingIncome && allIncomes.length === 0) return <BeaconLoader />;

  return (
    <>
      <div className="space-y-6">
        <div className="flex items-center gap-2">
          <h1 className="flex-1 tp-page-title">Income</h1>
          <div className="relative min-w-0 flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => {
                setSearchQuery(e.target.value);
                if (!e.target.value.trim()) commitSearch("");
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") commitSearch(searchQuery);
                if (e.key === "Escape") { setSearchQuery(""); commitSearch(""); }
              }}
              placeholder="Search…"
              className="h-9 w-full rounded-md border border-border bg-background pl-8 pr-3 text-sm focus:border-primary focus:outline-none"
            />
          </div>
          <button
            type="button"
            onClick={() => setFilterOpen(true)}
            aria-label="Filters"
            className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-md border transition-colors ${
              hasActiveFilters
                ? "border-primary/60 bg-gradient-to-b from-primary to-primary-deep shadow-accent text-white"
                : "border-border bg-background text-foreground"
            }`}
          >
            <Filter className="h-4 w-4" />
          </button>
        </div>

        {upcomingIncomes.length > 0 && (
          <section>
            <SectionLabel as="h2" className="mb-2 text-sm">
              Upcoming
            </SectionLabel>
            <div className="relative">
              <div className={`-mx-4 divide-y divide-border ${!upcomingExpanded && hiddenUpcomingCount > 0 ? "fade-bottom-mask" : ""}`}>
                {visibleUpcoming.map((income) => (
                  <IncomeRow key={income.id} income={income} upcoming onTap={() => setEditingIncome(income)} />
                ))}
              </div>
            </div>
            {hiddenUpcomingCount > 0 && (
              <button
                onClick={() => setUpcomingExpanded((v) => !v)}
                className="mt-2 flex w-full items-center justify-center gap-1 text-sm text-muted-foreground hover:text-foreground"
              >
                {upcomingExpanded ? "Show less" : `Show ${hiddenUpcomingCount} more`}
              </button>
            )}
          </section>
        )}

        <section>
          <SectionLabel as="h2" className="mb-2 text-sm">
            All Income
          </SectionLabel>
          {allIncomes.length === 0 && !loadingIncome ? (
            <p className="py-6 text-center text-sm text-muted-foreground">No income this period.</p>
          ) : (
            <div className="-mx-4 divide-y divide-border">
              {allIncomes.map((income) => (
                <IncomeRow
                  key={income.id}
                  income={income}
                  onTap={() => setEditingIncome(income)}
                />
              ))}
            </div>
          )}
        </section>

        {loadingIncome && currentPage > 1 && (
          <p className="py-4 text-center text-sm text-muted-foreground">Loading more...</p>
        )}
        <div ref={sentinelRef} className="h-1" />
      </div>

      {showBackToTop && (
        <button
          onClick={() => window.scrollTo({ top: 0, behavior: "smooth" })}
          className="fixed bottom-22 left-1/2 z-40 flex -translate-x-1/2 items-center gap-2 rounded-full bg-primary px-4 py-2.5 text-sm font-medium text-primary-foreground shadow-lg transition-opacity hover:opacity-90"
          aria-label="Back to top"
        >
          <ArrowUp className="h-4 w-4" />
          Back to top
        </button>
      )}

      {/* Floating add button */}
      <button
        onClick={() => setModalOpen(true)}
        className="fixed bottom-20 right-4 z-40 flex h-14 w-14 items-center justify-center rounded-full bg-gradient-to-b from-primary to-primary-deep border border-primary/60 shadow-accent text-white hover:brightness-105 active:brightness-95"
        aria-label="Add income"
      >
        <Plus className="h-6 w-6" />
      </button>

      <MobileIncomeModal
        key={editingIncome?.id ?? "new"}
        open={modalOpen || editingIncome != null}
        onClose={() => { setModalOpen(false); setEditingIncome(null); }}
        onSaved={handleSaved}
        accounts={eligibleAccounts}
        categories={incomeCategories ?? []}
        income={editingIncome}
      />

      <MobileIncomeFilterSheet
        open={filterOpen}
        onClose={() => setFilterOpen(false)}
        staged={staged}
        setStaged={setStaged}
        onApply={() => applyFilters(staged)}
        onReset={resetFilters}
        accounts={eligibleAccounts}
        categories={incomeCategories ?? []}
        dateRangePresets={dateRangePresets}
        todayStr={today}
      />
    </>
  );
}
