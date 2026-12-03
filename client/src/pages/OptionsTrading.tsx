import React, { useState, useCallback, useEffect, useLayoutEffect, useRef, useMemo } from"react";
import { useApi } from"@/hooks/useApi";
import { useCursorTooltip } from"@/hooks/useCursorTooltip";
import {
 getOptionsSettings,
 getOptionsPositions,
 getOptionsTickers,
 getOptionsGroups,
 updateOptionsSettings,
 getOptionsCapitalChanges,
 createOptionsCapitalChange,
 deleteOptionsCapitalChange,
 createOptionsTicker,
 createOptionsPosition,
 updateOptionsPosition,
 closeOptionsPosition,
 rollOptionsPosition,
 confirmImportedOpen,
 confirmImportedRoll,
 type RollAllocation,
 confirmImportedDrafts,
 stageRobinhoodImport,
 getLatestImportedFill,
 partialCloseOptionsPosition,
 editClosedPosition,
 deleteOptionsPosition,
 importOptionsPositions,
 getOptionQuote,
 getUnderlyingQuote,
 getUnderlyingQuotes,
 getStockPriceAtOpen,
 searchTickers,
 getAccounts,
 getInvestmentAccounts,
 getOptionAssignedBatches,
 runOptionsScreener,
 getOptionsEarnings,
 getActiveAssignedHoldings,
 getRealizedDispositions,
 getOptionsBenchmark,
 getOptionsShareLink,
 createOptionsShareLink,
 revokeOptionsShareLink,
 saveOptionsPriceSnapshot,
 optionsShareUrl,
 getSharedOptionsEarnings,
 getSharedOptionsBenchmark,
 type OptionsShareLink,
 type OptionsPosition,
 type OptionsTicker,
 type OptionsPositionGroup,
 type OptionsSettings,
 type OptionsCapitalChange,
 type RealizedDisposition,
 type OptionsPositionInput,
 type OptionsCloseInput,
 type RobinhoodStageResult,
 type OptionOutcome,
 type ScreenerResult,
 type ScreenerParams,
 type EarningsInfo,
} from"@/api";
import type { TickerSearchResult } from"@/types";
import { useNotifications } from"@/context/NotificationContext";
import { useSharedOptions } from"@/context/SharedOptionsContext";
import { Card } from"@/components/Card";
import { Tooltip, InfoTooltip, InfoHint } from"@/components/Tooltip";
import { AssignedSharesCard, cappedUnrealizedPnl, type SellCoveredCallSeed } from"@/components/AssignedSharesCard";
import { Button } from"@/components/Button";
import { Modal } from"@/components/Modal";
import { DatePicker } from"@/components/DatePicker";
import { Plus, ChevronDown, ChevronUp, ChevronLeft, ChevronRight, ArrowUp, ArrowDown, Settings, Link, Pencil, Trash2, CircleCheck, Upload, FileText, AlertCircle, Check, CheckCircle2, PlayCircle, RefreshCw, Search, X, ScanSearch, BookmarkPlus, BookmarkCheck, Info, EyeOff, CornerDownRight, AlertTriangle, Share2, Repeat, Copy } from"lucide-react";
import { createPortal } from"react-dom";
import { cn, parseAmount, localToday } from"@/lib/utils";
import { impliedDelta } from"@/lib/blackScholes";
import { earningsBeforeExpiry, earningsWarningText } from"@/lib/earnings";
import { getWeeklyExpiration, nextWeekExpiration, prevWeekExpiration, calcDTE, isNonTradingDay, etDateParts } from"@/lib/marketHolidays";
import { SectionLabel, ColumnHeader, StatValue } from"@/components/Typography";
import { optionsPricesAreFresh } from"@/lib/priceUtils";
import { BeaconLoader } from"@/components/BeaconLoader";
import { SelectionTotalsBar, type SelectionTotal } from"@/components/SelectionTotalsBar";
import {
 ResponsiveContainer,
 BarChart,
 Bar,
 ComposedChart,
 Area,
 Line,
 XAxis,
 YAxis,
 CartesianGrid,
 ReferenceLine,
 Tooltip as RechartsTooltip,
} from"recharts";

// Captured once at module load; used as the"opened at" time for draft positions.
const PAGE_LOAD_TIME = new Date().toISOString();

// ── Helpers ────────────────────────────────────────────────────────────────────

const fmt = (n: number | null | undefined, decimals = 2, prefix ="") =>
 n == null ?"—" :`${prefix}${n.toFixed(decimals)}`;


const fmtUSD = (n: number) =>
 n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const fmtPct = (n: number | null | undefined, decimals = 1) =>
 n == null ?"—" :`${n >= 0 ?"+" :""}${n.toFixed(decimals)}%`;

// Like fmtPct, but abbreviates magnitudes beyond ±1000% as"K" (e.g. +1.5K%).
// Live annualized returns get exaggerated over short durations, so less precision is fine.
const fmtPctLive = (n: number | null | undefined) => {
 if (n == null) return"—";
 if (Math.abs(n) > 1000) return`${n >= 0 ?"+" :"-"}${(Math.abs(n) / 1000).toFixed(1)}K%`;
 return fmtPct(n);
};

/** Convert a local ET datetime string (YYYY-MM-DDTHH:mm) to UTC ISO string */
function etToUtc(localEtString: string): string {
 // The user's machine may not be in ET. We treat the input as an ET wall-clock
 // time; _etToUTC resolves EDT vs EST for that date.
 const [datePart, timePart] = localEtString.split("T");
 const [y, mo, d] = datePart.split("-").map(Number);
 const [h, mi] = timePart.split(":").map(Number);
 return new Date(_etToUTC(y, mo, d, h, mi)).toISOString();
}

const _etInputFmt = new Intl.DateTimeFormat("en-US", {
 timeZone:"America/New_York", year:"numeric", month:"2-digit", day:"2-digit",
 hour:"2-digit", minute:"2-digit", hourCycle:"h23",
});

/** Inverse of etToUtc: a UTC instant as an ET datetime-local string (YYYY-MM-DDTHH:mm) */
function utcToEtInput(utc: string | number | Date): string {
 const parts = _etInputFmt.formatToParts(new Date(utc));
 const g = (t: string) => parts.find((p) => p.type === t)!.value;
 return`${g("year")}-${g("month")}-${g("day")}T${String(Number(g("hour")) % 24).padStart(2,"0")}:${g("minute")}`;
}

// Delta at open for a form, implied from its own inputs via Black-Scholes
// (Tradier's chain greeks can be hours stale). A typed delta overrides the
// estimate until the field is cleared. When editing, `seed` (the stored delta)
// is shown until one of the inputs changes, then the estimate takes over.
function useImpliedDeltaAtOpen(
 inputs: { optionType:"CALL" |"PUT"; strike: string; expirationDate: string; openedAtEt: string; premium: string; stockPrice: string },
 seed?: { delta: number | null; capturedAt: string | null },
) {
 const { optionType, strike, expirationDate, openedAtEt, premium, stockPrice } = inputs;
 const key = [optionType, strike, expirationDate, openedAtEt, premium, stockPrice].join("|");
 const initialKey = useRef(key);
 const [inputsChanged, setInputsChanged] = useState(false);
 useEffect(() => { if (key !== initialKey.current) setInputsChanged(true); }, [key]);
 const [typed, setTyped] = useState<string | null>(null);

 const complete = !!(strike && expirationDate && openedAtEt && premium && stockPrice);
 const openedAtUtc = openedAtEt ? etToUtc(openedAtEt) :"";
 const implied = useMemo(
 () => complete
 ? impliedDelta({ optionType, strike: parseAmount(strike), expirationDate, openedAtUtc, premium: parseAmount(premium), stockPrice: parseAmount(stockPrice) })
 : null,
 [complete, optionType, strike, expirationDate, openedAtUtc, premium, stockPrice]
 );

 const showSeed = seed?.delta != null && !inputsChanged;
 const source: "typed" |"seed" |"implied" |"unavailable" |"none" =
 typed != null ?"typed" : showSeed ?"seed" : implied ?"implied" : complete ?"unavailable" :"none";
 const value =
 source ==="typed" ? typed! : source ==="seed" ? String(Number(seed!.delta)) : implied ? implied.delta.toFixed(4) :"";
 // The estimate is as of the open instant itself; a typed value has no capture time.
 const capturedAt = source ==="seed" ? seed!.capturedAt : source ==="implied" ? openedAtUtc : null;

 return {
 value,
 capturedAt,
 source,
 iv: source ==="implied" ? implied!.iv : null,
 onChange: (v: string) => setTyped(v.trim() ==="" ? null : v),
 };
}

function DeltaAtOpenCaption({ source, iv }: { source: ReturnType<typeof useImpliedDeltaAtOpen>["source"]; iv: number | null }) {
 if (source ==="implied" && iv != null) return <p className="mt-1 tp-caption">Implied from premium · IV {(iv * 100).toFixed(0)}%</p>;
 if (source ==="unavailable") return <p className="mt-1 tp-caption">Can't infer from these inputs</p>;
 return null;
}

function fmtDate(iso: string) {
 // date-only strings (YYYY-MM-DD) should not be timezone-shifted
 const [y, m, d] = iso.split("T")[0].split("-").map(Number);
 return`${m}/${d}/${String(y).slice(2)}`;
}

function fmtDateTimeShort(iso: string) {
 const d = new Date(iso);
 return`${d.getMonth() + 1}/${d.getDate()}/${String(d.getFullYear()).slice(2)}`;
}

// Compact "time ago" from a past instant. Minutes under an hour, then h/m,
// then days — enough to signal how stale a delta quote is at a glance.
function fmtAgo(fromMs: number, nowMs: number = Date.now()): string {
 const mins = Math.max(0, Math.round((nowMs - fromMs) / 60_000));
 if (mins < 1) return"just now";
 if (mins < 60) return`${mins} min ago`;
 const hrs = Math.floor(mins / 60), rem = mins % 60;
 if (hrs < 24) return rem ?`${hrs}h ${rem}m ago` :`${hrs}h ago`;
 return`${Math.round(hrs / 24)}d ago`;
}

function fmtDateTimeFull(iso: string): string {
 return new Date(iso).toLocaleString("en-US", {
 month:"short", day:"numeric", year:"numeric",
 hour:"numeric", minute:"2-digit",
 timeZone:"America/New_York", timeZoneName:"short",
 });
}

const MONTH_NAMES = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];

function getTradingWeekLabel(): string {
 const today = new Date();
 const day = today.getDay(); // 0=Sun … 6=Sat
 const monday = new Date(today);
 monday.setDate(today.getDate() - (day === 0 ? 6 : day - 1));
 const friday = new Date(monday);
 friday.setDate(monday.getDate() + 4);
 const monLabel =`${MONTH_NAMES[monday.getMonth()]} ${monday.getDate()}`;
 const crossesMonth = monday.getMonth() !== friday.getMonth();
 const friLabel = crossesMonth ?`${MONTH_NAMES[friday.getMonth()]} ${friday.getDate()}` :`${friday.getDate()}`;
 return`${monLabel} - ${friLabel}, ${friday.getFullYear()}`;
}

// ── Normalization ──────────────────────────────────────────────────────────────

// Prisma Decimal fields serialize as strings over JSON; coerce them to numbers.
function normalizePosition(p: OptionsPosition): OptionsPosition {
 return {
 ...p,
 strikePrice: Number(p.strikePrice),
 premiumPerShare: Number(p.premiumPerShare),
 contracts: Number(p.contracts),
 feesOpen: p.feesOpen != null ? Number(p.feesOpen) : null,
 shareCostBasis: p.shareCostBasis != null ? Number(p.shareCostBasis) : null,
 assignedFromStrikePrice: p.assignedFromStrikePrice != null ? Number(p.assignedFromStrikePrice) : null,
 stockPriceAtOpen: p.stockPriceAtOpen != null ? Number(p.stockPriceAtOpen) : null,
 closePremiumPerShare: p.closePremiumPerShare != null ? Number(p.closePremiumPerShare) : null,
 feesClose: p.feesClose != null ? Number(p.feesClose) : null,
 contractsAssigned: p.contractsAssigned != null ? Number(p.contractsAssigned) : null,
 stockPriceAtClose: p.stockPriceAtClose != null ? Number(p.stockPriceAtClose) : null,
 currentPremiumPerShare: p.currentPremiumPerShare != null ? Number(p.currentPremiumPerShare) : null,
 currentDelta: p.currentDelta != null ? Number(p.currentDelta) : null,
 excludeFromLivePnl: p.excludeFromLivePnl ?? false,
 isDraft: p.isDraft ?? false,
 ivAtOpen: p.ivAtOpen != null ? Number(p.ivAtOpen) : null,
 stagedBuybackPerShare: p.stagedBuybackPerShare != null ? Number(p.stagedBuybackPerShare) : null,
 stagedFeesClose: p.stagedFeesClose != null ? Number(p.stagedFeesClose) : null,
 };
}

// An imported (broker) draft, and whether it stages a roll.
const isImportedDraft = (p: OptionsPosition) => p.isDraft && !!p.externalId;
const isImportedRollDraft = (p: OptionsPosition) => isImportedDraft(p) && p.importFlags?.kind ==="roll";
// The positions an imported roll draft will close, as the import staged them:
// several when the roll's contracts were spread over separate positions.
const stagedRollSources = (p: OptionsPosition): RollAllocation[] | null =>
 p.importFlags?.rollAllocations?.length
 ? p.importFlags.rollAllocations
 : p.stagedRollFromId ? [{ positionId: p.stagedRollFromId, contracts: p.contracts }] : null;

// Clean enough for bulk confirm — mirrors the server's bulkBlocker.
const isCleanImportedDraft = (p: OptionsPosition) =>
 isImportedDraft(p) &&
 !p.importFlags?.possibleDuplicateOfId &&
 !(p.importFlags?.lotChoices?.length && p.assignedFromStrikePrice == null) &&
 !(isImportedRollDraft(p) && !stagedRollSources(p));

// Split a dollar amount by contracts in whole cents that sum to the total
// (leftover cents to the largest remainders). Mirrors the server's splitCents.
function splitCents(total: number | null, weights: number[]): Array<number | null> {
 if (total == null) return weights.map(() => null);
 const sumW = weights.reduce((a, w) => a + w, 0);
 if (sumW <= 0) return weights.map(() => 0);
 const sign = total < 0 ? -1 : 1;
 const cents = Math.round(Math.abs(total) * 100);
 const exact = weights.map((w) => (cents * w) / sumW);
 const floors = exact.map((x) => Math.floor(x + 1e-9));
 let left = cents - floors.reduce((a, x) => a + x, 0);
 const order = exact
 .map((x, i) => ({ i, frac: x - floors[i], w: weights[i] }))
 .sort((a, b) => b.frac - a.frac || b.w - a.w || a.i - b.i);
 for (const o of order) {
 if (left <= 0) break;
 floors[o.i] += 1;
 left -= 1;
 }
 return floors.map((c) => (sign * c) / 100);
}

// The second line under an imported draft: the roll's closing leg, then any review flags.
function importNotesFor(p: OptionsPosition): Array<{ text: string; tone?:"warn" }> {
 const f = p.importFlags;
 if (!f) return [];
 const notes: Array<{ text: string; tone?:"warn" }> = [];
 if (f.kind ==="roll") {
 const type = p.optionType ==="CALL" ?"C" :"P";
 const from = f.closeLeg ?`$${fmtUSD(f.closeLeg.strike)} ${type} ${fmtDate(f.closeLeg.expiration)}` :"the prior leg";
 notes.push({ text:`Rolls from ${from}` });
 if (p.stagedBuybackPerShare != null) notes.push({ text:`buyback $${fmtUSD(p.stagedBuybackPerShare)}` });
 const net = f.netCreditPerShare ?? (p.stagedBuybackPerShare != null ? p.premiumPerShare - p.stagedBuybackPerShare : null);
 if (net != null) notes.push({ text:`net ${net >= 0 ?"+" :"−"}$${fmtUSD(Math.abs(net))}` });
 const sources = stagedRollSources(p);
 if (!sources) notes.push({ text:`Needs a match: ${f.needsMatch ??"pick the position being rolled"}`, tone:"warn" });
 else if (sources.length > 1) notes.push({ text:`across ${sources.length} positions` });
 }
 if (f.possibleDuplicateOfId) notes.push({ text:"Possible duplicate of a position you entered by hand", tone:"warn" });
 if (f.lotChoices?.length && p.assignedFromStrikePrice == null) notes.push({ text:"Pick a lot when confirming", tone:"warn" });
 if (f.uncovered) notes.push({ text:"Uncovered?", tone:"warn" });
 return notes;
}

// ── Calculations ───────────────────────────────────────────────────────────────

function calcPosition(p: OptionsPosition) {
 const totalPremiumGross = p.premiumPerShare * 100 * p.contracts;
 const totalPremiumNet = totalPremiumGross - (p.feesOpen ?? 0);

 // Cash actually tied up, not accounting cost basis. An assigned put consumed
 // the full strike in cash (a $400 assignment drew $400/share out of the sleeve
 // even though the lot's basis is strike − premium), so a covered call written
 // on that lot has the assigned strike at risk. Shares acquired outside an
 // assignment fall back to their entered basis, then to the price at open.
 const capitalAtRisk =
 p.optionType ==="CALL"
 ? (p.assignedFromStrikePrice ?? p.shareCostBasis ?? p.stockPriceAtOpen ?? p.strikePrice) * 100 * p.contracts
 : p.strikePrice * 100 * p.contracts;

 const breakeven =
 p.optionType ==="CALL"
 ? p.strikePrice + p.premiumPerShare
 : p.strikePrice - p.premiumPerShare;

 // Negative = stock must fall to reach strike (CSP); positive = must rise (CC)
 const pctOtmAtOpen =
 p.stockPriceAtOpen != null
 ? p.optionType ==="CALL"
 ? ((p.strikePrice - p.stockPriceAtOpen) / p.stockPriceAtOpen) * 100
 : ((p.strikePrice - p.stockPriceAtOpen) / p.stockPriceAtOpen) * 100
 : null;

 // Expiry = expiration date at 4 pm ET
 const [ey, em, ed] = p.expirationDate.split("T")[0].split("-").map(Number);
 const expiryUtc = new Date(_etToUTC(ey, em, ed, 16));

 const openedMs = new Date(p.openedAt).getTime();
 const durationDays = (expiryUtc.getTime() - openedMs) / 86_400_000;
 const daysLeft = (expiryUtc.getTime() - Date.now()) / 86_400_000;

 // Calendar days until expiry counted in ET so the display flips at midnight ET,
 // not at 4 pm ET (which is when daysLeft crosses integers).
 const expiryEtDay = Date.UTC(ey, em - 1, ed) / 86_400_000;
 const today = etDateParts(Date.now());
 const todayEtDay = Date.UTC(today.year, today.month - 1, today.day) / 86_400_000;
 const calDaysLeft = expiryEtDay - todayEtDay;

 const annReturnAtExpiry =
 capitalAtRisk > 0 && durationDays > 0
 ? (totalPremiumNet / capitalAtRisk) * (365 / durationDays) * 100
 : null;

 // Closed-position fields
 const totalFees = (p.feesOpen ?? 0) + (p.feesClose ?? 0);
 const closedPremiumNet =
 p.outcome ==="EXPIRED_WORTHLESS"
 ? 0
 : (p.closePremiumPerShare ?? 0) * 100 * p.contracts + (p.feesClose ?? 0);

 const pnl =
 p.status !=="OPEN"
 ? totalPremiumGross - closedPremiumNet - (p.feesOpen ?? 0)
 : null;

 const closeMs = p.closedAt
 ? new Date(p.closedAt).getTime()
 : p.status !=="OPEN"
 ? expiryUtc.getTime()
 : null;
 const daysInTrade = closeMs != null ? (closeMs - openedMs) / 86_400_000 : null;

 const closedAnnReturn =
 pnl != null && capitalAtRisk > 0 && daysInTrade != null && daysInTrade > 0
 ? (pnl / capitalAtRisk) * (365 / daysInTrade) * 100
 : null;

 return {
 totalPremiumNet,
 capitalAtRisk,
 breakeven,
 pctOtmAtOpen,
 durationDays,
 daysLeft,
 calDaysLeft,
 annReturnAtExpiry,
 totalFees,
 pnl,
 daysInTrade,
 closedAnnReturn,
 };
}

// ── Performance Metrics ────────────────────────────────────────────────────────

interface PerformanceMetrics {
 tradeCount: number;
 contractCount: number;
 closedCount: number;
 winRate: number | null;
 assignmentRate: number | null;
 avgActualDays: number | null;
 avgExpectedDays: number | null;
 totalPremium: number;
 ccPremium: number;
 cspPremium: number;
 weightedArr: number | null;
}

// Every PerformanceMetrics field the Performance Details table can sort on,
// plus the ticker symbol itself. Avg Days sorts on the actual figure, not the
// expected one shown beside it.
type PerfSortField =
 |"ticker"
 |"tradeCount"
 |"contractCount"
 |"winRate"
 |"assignmentRate"
 |"avgActualDays"
 |"ccPremium"
 |"cspPremium"
 |"totalPremium"
 |"weightedArr";
type PerfSortState = { field: PerfSortField; order:"asc" |"desc" } | null;

function computePerformanceMetrics(positions: OptionsPosition[]): PerformanceMetrics {
 // ── Separate into chains vs leg-by-leg accounting ────────────────────────────
 // Fully-closed chains (every leg closed) → counted as one logical trade.
 // Chains with any open leg → each leg counted individually (same as today);
 // we don't roll up partial results until the chain is complete.
 // Standalone positions (no groupId) → always counted individually.

 const chainMap = new Map<string, OptionsPosition[]>();
 for (const p of positions) {
 if (!p.groupId) continue;
 const legs = chainMap.get(p.groupId) ?? [];
 legs.push(p);
 chainMap.set(p.groupId, legs);
 }

 // groupIds that still have at least one open leg — account per-leg
 const openChainIds = new Set<string>();
 const closedChainLegs: OptionsPosition[][] = [];

 for (const [groupId, legs] of chainMap) {
 if (legs.every((p) => p.status !=="OPEN")) {
 // Sort by sequence / openedAt so legs[0] is always the first leg
 closedChainLegs.push(
 [...legs].sort((a, b) =>
 a.sequenceInGroup != null && b.sequenceInGroup != null
 ? a.sequenceInGroup - b.sequenceInGroup
 : new Date(a.openedAt).getTime() - new Date(b.openedAt).getTime()
 )
 );
 } else {
 openChainIds.add(groupId);
 }
 }

 //"Flat" pool: only truly standalone (ungrouped) closed positions.
 // Closed legs of partially-open chains are excluded — they'll be rolled up
 // into the chain once the final leg closes. Fully-closed chain legs are
 // already captured in closedChainLegs above.
 const closedFlat = positions.filter((p) => p.status !=="OPEN" && !p.groupId);

 // ── Trade & contract counts ───────────────────────────────────────────────────
 // Closed-only: consistent with every other column in the Performance Details table.
 // Open positions are already shown in the positions table above.
 const tradeCount = closedFlat.length + closedChainLegs.length;
 const contractCount =
 closedFlat.reduce((s, p) => s + p.contracts, 0) +
 closedChainLegs.reduce((s, legs) => s + legs[0].contracts, 0);

 // ── Win rate ─────────────────────────────────────────────────────────────────
 const isLegWin = (p: OptionsPosition) => {
 if (p.outcome ==="EXPIRED_WORTHLESS") return true;
 if (p.outcome ==="ASSIGNED") return false;
 return (p.closePremiumPerShare ?? 0) < p.premiumPerShare;
 };

 let winContracts = 0, winDenomContracts = 0;

 for (const p of closedFlat.filter((p) => p.outcome != null)) {
 winDenomContracts += p.contracts;
 if (isLegWin(p)) winContracts += p.contracts;
 }
 for (const legs of closedChainLegs) {
 const finalLeg = legs[legs.length - 1];
 const chainPnl = legs.reduce((s, p) => s + (calcPosition(p).pnl ?? 0), 0);
 winDenomContracts += legs[0].contracts;
 if (chainPnl > 0 && finalLeg.outcome !=="ASSIGNED") winContracts += legs[0].contracts;
 }

 const winRate = winDenomContracts > 0 ? (winContracts / winDenomContracts) * 100 : null;

 // ── Assignment rate ───────────────────────────────────────────────────────────
 // For chains: assigned if the final leg was assigned.
 let assignedContracts = 0, closedContracts = 0;

 for (const p of closedFlat) {
 closedContracts += p.contracts;
 if (p.outcome ==="ASSIGNED") assignedContracts += p.contracts;
 }
 for (const legs of closedChainLegs) {
 const finalLeg = legs[legs.length - 1];
 closedContracts += legs[0].contracts;
 if (finalLeg.outcome ==="ASSIGNED") assignedContracts += legs[0].contracts;
 }

 const assignmentRate = closedContracts > 0 ? (assignedContracts / closedContracts) * 100 : null;

 // ── Premium / days / ARR ──────────────────────────────────────────────────────
 let sumActual = 0, sumExpected = 0, daysN = 0;
 let totalPremium = 0, ccPremium = 0, cspPremium = 0;
 let arrNumer = 0, arrDenom = 0;

 // Flat (standalone + open-chain legs)
 for (const p of closedFlat) {
 const c = calcPosition(p);
 const pnl = c.pnl ?? 0;
 totalPremium += pnl;
 if (p.optionType ==="CALL") ccPremium += pnl;
 else if (p.optionType ==="PUT") cspPremium += pnl;
 if (c.daysInTrade != null) {
 sumActual += c.daysInTrade * p.contracts;
 sumExpected += c.durationDays * p.contracts;
 daysN += p.contracts;
 }
 if (c.closedAnnReturn != null && c.capitalAtRisk > 0) {
 arrNumer += c.closedAnnReturn * c.capitalAtRisk;
 arrDenom += c.capitalAtRisk;
 }
 }

 // Helper: resolve the effective close timestamp for a closed leg
 const getCloseMs = (p: OptionsPosition): number => {
 if (p.closedAt) return new Date(p.closedAt).getTime();
 const [ey, em, ed] = p.expirationDate.split("T")[0].split("-").map(Number);
 return _etToUTC(ey, em, ed, 16);
 };

 // Fully-closed chains
 for (const legs of closedChainLegs) {
 const firstLeg = legs[0];
 const finalLeg = legs[legs.length - 1];
 const chainPnl = legs.reduce((s, p) => s + (calcPosition(p).pnl ?? 0), 0);

 totalPremium += chainPnl;
 if (firstLeg.optionType ==="CALL") ccPremium += chainPnl;
 else if (firstLeg.optionType ==="PUT") cspPremium += chainPnl;

 // Capital at risk: max across legs (handles rolling up to a higher strike)
 const chainCapitalAtRisk = Math.max(...legs.map((p) => calcPosition(p).capitalAtRisk));

 // Actual duration: first open → last close
 const firstOpenMs = new Date(firstLeg.openedAt).getTime();
 const lastCloseMs = Math.max(...legs.map(getCloseMs));
 const chainDaysInTrade = (lastCloseMs - firstOpenMs) / 86_400_000;

 // Expected duration: first open → final leg's expiry
 const [ey, em, ed] = finalLeg.expirationDate.split("T")[0].split("-").map(Number);
 const finalExpiryMs = _etToUTC(ey, em, ed, 16);
 const chainExpectedDays = (finalExpiryMs - firstOpenMs) / 86_400_000;

 const w = firstLeg.contracts;
 sumActual += chainDaysInTrade * w;
 sumExpected += chainExpectedDays * w;
 daysN += w;

 if (chainCapitalAtRisk > 0 && chainDaysInTrade > 0) {
 const chainArr = (chainPnl / chainCapitalAtRisk) * (365 / chainDaysInTrade) * 100;
 arrNumer += chainArr * chainCapitalAtRisk;
 arrDenom += chainCapitalAtRisk;
 }
 }

 return {
 tradeCount,
 contractCount,
 closedCount: closedFlat.length + closedChainLegs.length,
 winRate,
 assignmentRate,
 avgActualDays: daysN > 0 ? sumActual / daysN : null,
 avgExpectedDays: daysN > 0 ? sumExpected / daysN : null,
 totalPremium,
 ccPremium,
 cspPremium,
 weightedArr: arrDenom > 0 ? arrNumer / arrDenom : null,
 };
}

// ── Open Position Modal ────────────────────────────────────────────────────────

// Seed values for opening the modal in create mode pre-filled — e.g. the
// "Sell covered call" shortcut on an assigned lot. Contracts and cost basis are
// not seeded here; once the batch loads they're applied from its authoritative
// contractsRemaining / weightedCostPerShare (same as picking the lot manually).
export interface PositionPrefill {
 kind: "prefill";
 tickerId: string | null;
 tickerSymbol: string;
 investmentAccountId: string;
 assignedBatchKey: string; // `${strike}|${expiry(YYYY-MM-DD)}`
}

interface PositionModalProps {
 tickers: OptionsTicker[];
 groups: OptionsPositionGroup[];
 editing: OptionsPosition | null;
 prefill?: PositionPrefill;
 // Account to preselect for a brand-new position (most recently used); ignored
 // when editing or when a prefill already carries one.
 defaultInvestmentAccountId?: string | null;
 onClose: () => void;
 onSaved: () => void;
 onDelete: () => Promise<void>;
 onTickerCreated: () => void;
}

function getDefaultExpirationDate() {
 return getWeeklyExpiration();
}

function getDefaultOpenedAt() {
 // Return current wall-clock time expressed as an ET datetime-local string
 return utcToEtInput(Date.now());
}

type TickerDropdownItem =
 | { kind:"existing"; id: string; symbol: string }
 | { kind:"new"; result: TickerSearchResult };

function PositionModal({ tickers, editing, prefill, defaultInvestmentAccountId, onClose, onSaved, onDelete, onTickerCreated }: PositionModalProps) {
 const [tickerQuery, setTickerQuery] = useState(editing?.ticker?.symbol ?? prefill?.tickerSymbol ??"");
 const [selectedExistingId, setSelectedExistingId] = useState<string | null>(editing?.tickerId ?? prefill?.tickerId ?? null);
 const [dropdownItems, setDropdownItems] = useState<TickerDropdownItem[]>([]);
 const [searchLoading, setSearchLoading] = useState(false);
 const [dropdownOpen, setDropdownOpen] = useState(false);
 const [highlightedIndex, setHighlightedIndex] = useState(-1);
 const tickerInputRef = useRef<HTMLInputElement>(null);
 useEffect(() => { tickerInputRef.current?.focus(); }, []);
 const searchDebounce = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
 const [optionType, setOptionType] = useState<"CALL" |"PUT">(editing?.optionType ??"CALL");
 const [strikePrice, setStrikePrice] = useState(editing?.strikePrice?.toString() ??"");
 const [expirationDate, setExpirationDate] = useState(
 editing?.expirationDate ? editing.expirationDate.split("T")[0] : getDefaultExpirationDate()
 );
 // openedAt is stored as UTC; show in ET
 const [openedAt, setOpenedAt] = useState(() => {
 if (editing?.openedAt) return utcToEtInput(editing.openedAt);
 return getDefaultOpenedAt();
 });
 const [isDraft, setIsDraft] = useState(editing?.isDraft ?? false);
 // An imported draft already has its broker fill time, so the field stays live.
 const importedDraft = !!editing && isImportedDraft(editing);
 const [contracts, setContracts] = useState(editing?.contracts?.toString() ??"");
 const [premiumPerShare, setPremiumPerShare] = useState(editing?.premiumPerShare?.toString() ??"");
 const [feesOpen, setFeesOpen] = useState(editing?.feesOpen?.toString() ??"");
 const [shareCostBasis, setShareCostBasis] = useState(editing?.shareCostBasis?.toString() ??"");
 const [stockPriceAtOpen, setStockPriceAtOpen] = useState(editing?.stockPriceAtOpen?.toString() ??"");
 const deltaAtOpen = useImpliedDeltaAtOpen(
 { optionType, strike: strikePrice, expirationDate, openedAtEt: openedAt, premium: premiumPerShare, stockPrice: stockPriceAtOpen },
 editing ? { delta: editing.deltaAtOpen, capturedAt: editing.deltaAtOpenCapturedAt } : undefined,
 );
 const [notes, setNotes] = useState(editing?.notes ??"");
 const [excludeFromLivePnl, setExcludeFromLivePnl] = useState(editing?.excludeFromLivePnl ?? false);
 const [groupId] = useState(editing?.groupId ??"");
 const [investmentAccountId, setInvestmentAccountId] = useState(
 editing ? editing.investmentAccountId ??"" : prefill?.investmentAccountId ??""
 );
 const [selectedBatchKey, setSelectedBatchKey] = useState<string>(() => {
 if (editing?.assignedFromStrikePrice != null && editing?.assignedFromExpirationDate) {
 const expDate = editing.assignedFromExpirationDate.split("T")[0];
 return`${editing.assignedFromStrikePrice}|${expDate}`;
 }
 return"";
 });
 const [saving, setSaving] = useState(false);
 const [error, setError] = useState("");
 const [confirmDelete, setConfirmDelete] = useState(false);
 const [deleting, setDeleting] = useState(false);
 const [priceAtOpenStatus, setPriceAtOpenStatus] = useState<"idle" |"fetching" |"success" |"error">("idle");
 const [priceAtOpenLabel, setPriceAtOpenLabel] = useState("");

 const isCoveredCall = optionType ==="CALL";

 // Investment accounts for account selector
 const { data: investmentAccounts, loading: accountsLoading } = useApi(() => getInvestmentAccounts(), []);

 // Preselect the most recently used account on a brand-new position, but only
 // once the list confirms it's still selectable (an account since closed or
 // switched to managed would otherwise leave the picker on a phantom value).
 // Runs at most once, so a later manual change — including back to None — sticks.
 const defaultAccountSeeded = useRef(false);
 useEffect(() => {
 if (defaultAccountSeeded.current) return;
 if (editing || prefill?.investmentAccountId || !defaultInvestmentAccountId) return;
 if (!investmentAccounts) return;
 defaultAccountSeeded.current = true;
 const eligible = investmentAccounts.some(
 (a) => a.id === defaultInvestmentAccountId && a.type ==="INVESTMENT" && !a.isManaged
 );
 if (eligible) setInvestmentAccountId(defaultInvestmentAccountId);
 }, [investmentAccounts, editing, prefill, defaultInvestmentAccountId]);

 // Assignment batches for CC lot picker: load when ticker + account are both selected
 const selectedTicker = selectedExistingId
 ? tickers.find((t) => t.id === selectedExistingId)?.symbol ?? tickerQuery
 : tickerQuery;
 const { data: assignedBatches } = useApi(
 () =>
 isCoveredCall && selectedTicker && investmentAccountId
 ? getOptionAssignedBatches(selectedTicker, investmentAccountId)
 : Promise.resolve([]),
 [isCoveredCall, selectedTicker, investmentAccountId]
 );
 const hasAssignedBatches = assignedBatches && assignedBatches.length > 0;

 // Upcoming earnings for the selected ticker, so the expiration field can flag
 // an expiry that straddles the call. selectedTicker falls back to the raw input,
 // so debounce it — otherwise every keystroke fires a lookup on a partial symbol.
 const [earningsSymbol, setEarningsSymbol] = useState("");
 useEffect(() => {
 const sym = selectedTicker.trim().toUpperCase();
 const t = setTimeout(() => setEarningsSymbol(sym), 400);
 return () => clearTimeout(t);
 }, [selectedTicker]);
 const { data: earningsMap } = useApi(
 () =>
 earningsSymbol
 ? getOptionsEarnings([earningsSymbol], localToday())
 : Promise.resolve({} as Record<string, EarningsInfo | null>),
 [earningsSymbol]
 );
 // Keyed on the symbol the data was fetched for, so a stale map can't warn
 // against the wrong ticker while a new lookup is in flight.
 const earnings = earningsSymbol ? earningsMap?.[earningsSymbol] ?? null : null;
 const showEarningsWarning = earningsBeforeExpiry(earnings, expirationDate);

 // Prefill path ("Sell covered call" shortcut): once the assigned batches load,
 // select the originating lot and pull its contractsRemaining / cost basis —
 // mirroring what choosing the lot from the picker would set. Runs once.
 const prefillApplied = useRef(false);
 useEffect(() => {
 if (!prefill || prefillApplied.current || !assignedBatches || assignedBatches.length === 0) return;
 const [strike, expiry] = prefill.assignedBatchKey.split("|");
 const batch = assignedBatches.find(
 (b) =>`${parseFloat(b.strikePrice)}|${b.expirationDate}` ===`${parseFloat(strike)}|${expiry}`
 );
 if (!batch) return;
 setSelectedBatchKey(`${batch.strikePrice}|${batch.expirationDate}`);
 setContracts(batch.contractsRemaining.toString());
 if (batch.weightedCostPerShare != null)
 setShareCostBasis(batch.weightedCostPerShare.toFixed(6).replace(/\.?0+$/,""));
 prefillApplied.current = true;
 }, [prefill, assignedBatches]);

 const fetchPrice = useCallback(async (symbol: string) => {
 try {
 const result = await getUnderlyingQuote(symbol);
 setStockPriceAtOpen(result.price.toFixed(2));
 } catch { /* ignore — user can fill manually */ }
 }, []);

 // Only fires for new positions or drafts being opened (not already-open positions)
 const fetchStockPriceAtOpen = useCallback(async (symbol: string, openedAtVal: string) => {
 if (!symbol || !openedAtVal) return;

 // Fetch stock price (timesales)
 setPriceAtOpenStatus("fetching");
 try {
 const result = await getStockPriceAtOpen(symbol, openedAtVal);
 setStockPriceAtOpen(result.price.toFixed(2));
 setPriceAtOpenLabel(result.timeLabel);
 setPriceAtOpenStatus("success");
 } catch {
 setPriceAtOpenStatus("error");
 }
 }, []);

 // Auto-fetch option quote when ticker + type + strike + expiration are all set
 const [quoteFetching, setQuoteFetching] = useState(false);
 const [, setQuoteAutoFilled] = useState(false);
 const quoteDebounce = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

 useEffect(() => {
 // Don't auto-fill premium for existing open positions — the transaction already occurred
 if (editing) return;
 if (quoteDebounce.current) clearTimeout(quoteDebounce.current);
 const strikeNum = parseAmount(strikePrice);
 if (!selectedTicker || !strikePrice || isNaN(strikeNum) || strikeNum <= 0 || !expirationDate) {
 return;
 }
 quoteDebounce.current = setTimeout(async () => {
 setQuoteFetching(true);
 try {
 const quote = await getOptionQuote({ symbol: selectedTicker, type: optionType, strike: strikeNum, expiration: expirationDate });
 if (quote.lastPrice != null) {
 setPremiumPerShare(quote.lastPrice.toFixed(4));
 setQuoteAutoFilled(true);
 }
 } catch { /* ignore — user can fill manually */ }
 finally { setQuoteFetching(false); }
 }, 600);
 return () => { if (quoteDebounce.current) clearTimeout(quoteDebounce.current); };
 }, [editing, selectedTicker, optionType, strikePrice, expirationDate]);

 const handleTickerSearch = (q: string) => {
 const upper = q.toUpperCase();
 setTickerQuery(upper);
 setSelectedExistingId(null);
 setDropdownOpen(true);
 if (searchDebounce.current) clearTimeout(searchDebounce.current);
 if (!upper.trim()) { setDropdownItems([]); setSearchLoading(false); setHighlightedIndex(-1); return; }

 // Immediately show matching existing tickers
 const existingMatches = tickers
 .filter((t) => t.symbol.startsWith(upper))
 .map((t): TickerDropdownItem => ({ kind:"existing", id: t.id, symbol: t.symbol }));
 setDropdownItems(existingMatches);
 setHighlightedIndex(existingMatches.length > 0 ? 0 : -1);

 searchDebounce.current = setTimeout(async () => {
 setSearchLoading(true);
 try {
 const results = await searchTickers(q);
 const existingSymbols = new Set(tickers.map((t) => t.symbol));
 const newItems = results
 .filter((r) => !existingSymbols.has(r.ticker))
 .map((r): TickerDropdownItem => ({ kind:"new", result: r }));
 const merged = [
 ...tickers.filter((t) => t.symbol.startsWith(upper)).map((t): TickerDropdownItem => ({ kind:"existing", id: t.id, symbol: t.symbol })),
 ...newItems,
];
 setDropdownItems(merged);
 setHighlightedIndex(merged.length > 0 ? 0 : -1);
 } catch { /* keep existing matches */ }
 finally { setSearchLoading(false); }
 }, 300);
 };

 const handleDropdownSelect = (item: TickerDropdownItem) => {
 const symbol = item.kind ==="existing" ? item.symbol : item.result.ticker;
 setTickerQuery(symbol);
 setSelectedExistingId(item.kind ==="existing" ? item.id : null);
 setDropdownItems([]);
 setDropdownOpen(false);
 setHighlightedIndex(-1);
 if (!editing) fetchPrice(symbol);
 };

 const handleTickerKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
 if (!dropdownOpen || dropdownItems.length === 0) return;
 if (e.key ==="ArrowDown") {
 e.preventDefault();
 setHighlightedIndex((i) => Math.min(i + 1, dropdownItems.length - 1));
 } else if (e.key ==="ArrowUp") {
 e.preventDefault();
 setHighlightedIndex((i) => Math.max(i - 1, 0));
 } else if (e.key ==="Enter" && highlightedIndex >= 0) {
 e.preventDefault();
 handleDropdownSelect(dropdownItems[highlightedIndex]);
 }
 };

 const handleSubmit = async (e: React.FormEvent) => {
 e.preventDefault();
 setError("");
 setSaving(true);

 try {
 let resolvedTickerId = selectedExistingId;

 if (!resolvedTickerId) {
 const symbol = tickerQuery.trim().toUpperCase();
 if (!symbol) {
 setError("Please select a ticker.");
 setSaving(false);
 return;
 }
 const created = await createOptionsTicker({ symbol });
 resolvedTickerId = created.id;
 onTickerCreated();
 }

 const data: OptionsPositionInput = {
 tickerId: resolvedTickerId,
 groupId: groupId || null,
 optionType,
 side:"SELL",
 strikePrice: parseAmount(strikePrice),
 expirationDate,
 // An untouched time keeps the stored instant (and its seconds).
 openedAt: editing && openedAt === utcToEtInput(editing.openedAt) ? editing.openedAt : etToUtc(openedAt),
 contracts: parseInt(contracts, 10),
 premiumPerShare: parseAmount(premiumPerShare),
 feesOpen: feesOpen ? parseAmount(feesOpen) : null,
 shareCostBasis: isCoveredCall && shareCostBasis ? parseAmount(shareCostBasis) : null,
 stockPriceAtOpen: stockPriceAtOpen ? parseAmount(stockPriceAtOpen) : null,
 deltaAtOpen: deltaAtOpen.value ? parseFloat(deltaAtOpen.value) : null,
 deltaAtOpenCapturedAt: deltaAtOpen.value ? deltaAtOpen.capturedAt : null,
 notes: notes || null,
 excludeFromLivePnl,
 investmentAccountId: investmentAccountId || null,
 assignedFromStrikePrice: selectedBatchKey ? parseFloat(selectedBatchKey.split("|")[0]) : null,
 assignedFromExpirationDate: selectedBatchKey ? selectedBatchKey.split("|")[1] : null,
 isDraft: isDraft,
 };

 if (editing) {
 await updateOptionsPosition(editing.id, data);
 } else {
 await createOptionsPosition(data);
 }
 onSaved();
 } catch {
 setError("Failed to save position.");
 } finally {
 setSaving(false);
 }
 };

 const handleDeleteClick = async () => {
 if (!editing) return;
 if (!confirmDelete) { setConfirmDelete(true); return; }
 setDeleting(true);
 try {
 await onDelete();
 } catch {
 setError("Failed to delete position.");
 setDeleting(false);
 setConfirmDelete(false);
 }
 };

 return (
 <Modal open onClose={onClose} title={editing ?"Edit Position" :"Open New Position / Draft"}>
 <form onSubmit={handleSubmit} noValidate className="space-y-4">
 {/* Ticker */}
 <div>
 <label className="block text-xs font-medium mb-1">Underlying Ticker</label>
 <div className="relative">
 <input
 ref={tickerInputRef}
 value={tickerQuery}
 onChange={(e) => handleTickerSearch(e.target.value)}
 onFocus={() => { if (tickerQuery) setDropdownOpen(true); }}
 onBlur={() => setTimeout(() => setDropdownOpen(false), 150)}
 onKeyDown={handleTickerKeyDown}
 placeholder="Search ticker… (e.g. AAPL)"
 autoComplete="off"
 className="w-full rounded-md border border-border px-3 py-2 focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary"
 required
 />
 {dropdownOpen && (dropdownItems.length > 0 || searchLoading) && (
 <ul className="absolute z-10 mt-1 w-full rounded-md border border-border bg-background shadow-lg max-h-52 overflow-y-auto">
 {searchLoading && dropdownItems.length === 0 && (
 <li className="px-3 py-2 text-muted-foreground">Searching…</li>
 )}
 {dropdownItems.map((item, i) =>
 item.kind ==="existing" ? (
 <li
 key={`existing-${item.id}`}
 onMouseDown={(e) => { e.preventDefault(); handleDropdownSelect(item); }}
 onMouseEnter={() => setHighlightedIndex(i)}
 className={cn("flex items-center justify-between px-3 py-2 cursor-pointer", i === highlightedIndex ?"bg-muted" :"hover:bg-muted")}
 >
 <span className="font-medium">{item.symbol}</span>
 <span className="text-xs text-primary/70 font-medium">tracked</span>
 </li>
 ) : (
 <li
 key={`new-${item.result.ticker}`}
 onMouseDown={(e) => { e.preventDefault(); handleDropdownSelect(item); }}
 onMouseEnter={() => setHighlightedIndex(i)}
 className={cn("flex items-center justify-between px-3 py-2 cursor-pointer", i === highlightedIndex ?"bg-muted" :"hover:bg-muted")}
 >
 <span className="font-medium">{item.result.ticker}</span>
 <span className="text-muted-foreground truncate ml-3">{item.result.name}</span>
 </li>
 )
 )}
 </ul>
 )}
 </div>
 </div>

 {/* Type */}
 <div>
 <label className="block text-xs font-medium mb-1">Option Type</label>
 <div className="flex rounded-md border border-border overflow-hidden text-13 font-medium">
 <button
 type="button"
 onClick={() => setOptionType("CALL")}
 className={`flex-1 py-2 px-3 transition-colors ${optionType ==="CALL" ?"bg-primary text-primary-foreground" :"bg-background text-foreground hover:bg-muted"}`}
 >
 Covered Call
 </button>
 <button
 type="button"
 onClick={() => setOptionType("PUT")}
 className={`flex-1 py-2 px-3 transition-colors border-l border-border ${optionType ==="PUT" ?"bg-primary text-primary-foreground" :"bg-background text-foreground hover:bg-muted"}`}
 >
 Cash-Secured Put
 </button>
 </div>
 </div>

 {/* Investment Account */}
 {(() => {
 const eligibleAccounts = (investmentAccounts ?? []).filter(
 (a) => a.type ==="INVESTMENT" && !a.isManaged
 );
 if (!accountsLoading && eligibleAccounts.length === 0) return null;
 return (
 <div>
 <label className="block text-xs font-medium mb-1">
 Investment Account
 </label>
 <div className="relative">
 <select
 disabled={accountsLoading}
 value={investmentAccountId}
 onChange={(e) => setInvestmentAccountId(e.target.value)}
 className="appearance-none w-full rounded-md border border-border pl-2 pr-6 py-2 text-foreground disabled:text-muted-foreground disabled:bg-muted"
 >
 {accountsLoading
 ? <option value="">Loading…</option>
 : <>
 <option value="">None</option>
 {eligibleAccounts.map((a) => (
 <option key={a.id} value={a.id}>{a.name}</option>
 ))}
 </>
 }
 </select>
 <ChevronDown className="pointer-events-none absolute right-1.5 top-1/2 h-3 w-3 -translate-y-1/2 opacity-50" />
 </div>
 </div>
 );
 })()}

 {/* Assignment batch picker — CC only, appears once ticker + account are selected */}
 {isCoveredCall && hasAssignedBatches && (
 <div>
 <label className="block text-xs font-medium mb-1">
 Written Against Assigned Lot <span className="text-muted-foreground font-normal">(optional)</span>
 </label>
 <div className="relative">
 <select
 value={selectedBatchKey}
 onChange={(e) => {
 const key = e.target.value;
 setSelectedBatchKey(key);
 if (!key) return;
 const [strike, expiry] = key.split("|");
 const batch = assignedBatches!.find(
 (b) =>`${parseFloat(b.strikePrice)}|${b.expirationDate}` ===`${parseFloat(strike)}|${expiry}`
 ) ?? null;
 if (batch) {
 setContracts(batch.contractsRemaining.toString());
 if (batch.weightedCostPerShare != null)
 setShareCostBasis(batch.weightedCostPerShare.toFixed(6).replace(/\.?0+$/,""));
 }
 }}
 className="appearance-none w-full rounded-md border border-border pl-2 pr-6 py-2 text-foreground"
 >
 <option value="">None / not from an assignment</option>
 {assignedBatches!.map((batch) => {
 const expLabel = new Date(batch.expirationDate +"T12:00:00Z").toLocaleDateString("en-US", { month:"numeric", day:"numeric", year:"2-digit" });
 return (
 <option key={`${batch.strikePrice}|${batch.expirationDate}`} value={`${batch.strikePrice}|${batch.expirationDate}`}>
 ${parseFloat(batch.strikePrice).toFixed(2)} · {expLabel} expiry · {batch.contractsRemaining} of {batch.totalContracts} contracts remaining
 </option>
 );
 })}
 </select>
 <ChevronDown className="pointer-events-none absolute right-1.5 top-1/2 h-3 w-3 -translate-y-1/2 opacity-50" />
 </div>
 </div>
 )}

 {/* Strike / Expiration */}
 <div className="grid grid-cols-2 gap-4">
 <div>
 <label className="block text-xs font-medium mb-1">Strike Price</label>
 <div className="relative">
 <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground">$</span>
 <input
 type="text" inputMode="decimal" required
 value={strikePrice} onChange={(e) => setStrikePrice(e.target.value)}
 className="w-full rounded-md border border-border pl-7 pr-3 py-2 focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary"
 />
 </div>
 </div>
 <div>
 <label className="flex items-center gap-1 text-xs font-medium mb-1">
 Expiration Date
 {showEarningsWarning && (
 <InfoTooltip content={earningsWarningText(earnings!)}>
 <span className="inline-flex items-center text-warn">
 <AlertTriangle className="h-3 w-3" />
 </span>
 </InfoTooltip>
 )}
 </label>
 <div className="flex items-center w-full">
 <DatePicker
 required
 value={expirationDate} onChange={setExpirationDate}
 className="w-[120px] shrink-0"
 />
 <div className="ml-auto flex items-center gap-0.5">
 {expirationDate && (
 <span className="mr-1 text-xs text-muted-foreground whitespace-nowrap tabular-nums">
 {calcDTE(expirationDate)} DTE
 </span>
 )}
 <button
 type="button"
 aria-label="Previous week"
 onClick={() => setExpirationDate(prevWeekExpiration(expirationDate))}
 className="rounded p-1 text-ink-3 hover:bg-muted-hover hover:text-ink transition-colors"
 >
 <ChevronLeft className="h-3.5 w-3.5" />
 </button>
 <button
 type="button"
 aria-label="Next week"
 onClick={() => setExpirationDate(nextWeekExpiration(expirationDate))}
 className="rounded p-1 text-ink-3 hover:bg-muted-hover hover:text-ink transition-colors"
 >
 <ChevronRight className="h-3.5 w-3.5" />
 </button>
 </div>
 </div>
 </div>
 </div>

 {/* Opened At / Draft */}
 <div>
 <div className="grid grid-cols-2 gap-4">
 <div>
 <label className="block text-xs font-medium mb-1">Date & Time Opened <span className="text-muted-foreground font-normal">(ET)</span></label>
 <input
 type="datetime-local"
 required={!isDraft || importedDraft}
 disabled={isDraft && !importedDraft}
 value={isDraft && !importedDraft ?"" : openedAt}
 onChange={(e) => { setOpenedAt(e.target.value); setPriceAtOpenStatus("idle"); }}
 onBlur={() => {
 if ((!editing || editing.isDraft) && !isDraft) {
 fetchStockPriceAtOpen(selectedTicker, openedAt);
 }
 }}
 className={cn(
"w-full rounded-md border border-border px-3 py-2",
 isDraft && !importedDraft
 ?"bg-muted text-muted-foreground cursor-not-allowed"
 :"focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary"
 )}
 />
 </div>
 <div className="flex flex-col justify-end pb-[1px]">
 <label className="flex items-center gap-2 cursor-pointer select-none rounded-md border border-border px-3 py-2 font-medium hover:bg-muted transition-colors">
 <input
 type="checkbox"
 checked={isDraft}
 onChange={(e) => {
 const nowDraft = e.target.checked;
 setIsDraft(nowDraft);
 if (!nowDraft && editing?.isDraft) {
 const defaultTime = getDefaultOpenedAt();
 setOpenedAt(defaultTime);
 fetchStockPriceAtOpen(selectedTicker, defaultTime);
 }
 if (nowDraft) setPriceAtOpenStatus("idle");
 }}
 className="h-3.5 w-3.5 rounded border-border accent-primary"
 />
 Draft
 <span className="ml-auto tp-caption font-normal">plan / limit order</span>
 </label>
 </div>
 </div>
 {isDraft && (
 <p className="mt-1 tp-caption">Date confirmed when you open the position.</p>
 )}
 </div>

 {/* Contracts / Premium */}
 <div className="grid grid-cols-2 gap-4">
 <div>
 <label className="block text-xs font-medium mb-1"># Contracts</label>
 <input
 type="text" inputMode="numeric" required
 value={contracts} onChange={(e) => setContracts(e.target.value)}
 className="w-full rounded-md border border-border px-3 py-2 focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary"
 />
 </div>
 <div>
 <label className="block text-xs font-medium mb-1">
 Premium / Share{" "}
 <span className="text-muted-foreground font-normal">
 {quoteFetching ?"(fetching…)" :""}
 </span>
 </label>
 <div className="relative">
 <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground">$</span>
 <input
 type="text" inputMode="decimal" required
 value={premiumPerShare}
 onChange={(e) => { setPremiumPerShare(e.target.value); setQuoteAutoFilled(false); }}
 placeholder={quoteFetching ?"Fetching…" :""}
 className="w-full rounded-md border border-border pl-7 pr-3 py-2 focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary"
 />
 </div>
 </div>
 </div>

 {/* Stock Price at Open + Delta at Open (50/50) */}
 <div className="grid grid-cols-2 gap-4">
 {/* Stock Price at Open */}
 <div>
 <label className="block text-xs font-medium mb-1">Stock Price at Open <span className="text-muted-foreground font-normal">(optional)</span></label>
 <div className="relative">
 <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground">$</span>
 <input
 type="text" inputMode="decimal"
 value={stockPriceAtOpen} onChange={(e) => setStockPriceAtOpen(e.target.value)}
 className="w-full rounded-md border border-border pl-7 pr-3 py-2 focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary"
 />
 </div>
 {priceAtOpenStatus ==="fetching" && <p className="mt-1 tp-caption">Getting open price…</p>}
 {priceAtOpenStatus ==="success" && <p className="mt-1 tp-caption">Price as of {priceAtOpenLabel}</p>}
 {priceAtOpenStatus ==="error" && <p className="mt-1 text-xs text-down">Price fetch failed</p>}
 </div>

 {/* Delta at Open */}
 <div>
 <label className="block text-xs font-medium mb-1">Delta at Open <span className="text-muted-foreground font-normal">(optional)</span></label>
 <input
 type="text" inputMode="decimal"
 value={deltaAtOpen.value}
 onChange={(e) => deltaAtOpen.onChange(e.target.value)}
 className="w-full rounded-md border border-border px-3 py-2 focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary"
 />
 <DeltaAtOpenCaption source={deltaAtOpen.source} iv={deltaAtOpen.iv} />
 </div>
 </div>

 {/* Share Cost Basis — CC only */}
 {isCoveredCall && (
 <div>
 <label className="block text-xs font-medium mb-1">Cost Basis / Share</label>
 <div className="relative">
 <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground">$</span>
 <input
 type="text" inputMode="decimal"
 value={shareCostBasis} onChange={(e) => setShareCostBasis(e.target.value)}
 className="w-full rounded-md border border-border pl-7 pr-3 py-2 focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary"
 />
 </div>
 </div>
 )}

 {/* Fees */}
 <div>
 <label className="block text-xs font-medium mb-1">Fees at Open <span className="text-muted-foreground font-normal">(optional)</span></label>
 <div className="relative">
 <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground">$</span>
 <input
 type="text" inputMode="decimal"
 value={feesOpen} onChange={(e) => setFeesOpen(e.target.value)}
 className="w-full rounded-md border border-border pl-7 pr-3 py-2 focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary"
 />
 </div>
 </div>

 {/* Notes */}
 <div>
 <label className="block text-xs font-medium mb-1">Notes <span className="text-muted-foreground font-normal">(optional)</span></label>
 <textarea
 value={notes} onChange={(e) => setNotes(e.target.value)}
 rows={2}
 className="w-full rounded-md border border-border px-3 py-2 resize-none focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary"
 />
 </div>

 {/* Exclude from Total Live P&L — e.g. a covered call you expect to let get assigned */}
 {!isDraft && (
 <div className="rounded-md border border-border p-3">
 <label className="flex cursor-pointer items-center gap-2">
 <input
 type="checkbox"
 checked={excludeFromLivePnl}
 onChange={(e) => setExcludeFromLivePnl(e.target.checked)}
 className="h-4 w-4 rounded border-border"
 />
 <span className="text-13 font-normal">Exclude from Total Live P&L</span>
 </label>
 <p className="tp-caption mt-1.5 ml-6">Keep this position's mark out of the Total Live P&L rollup — useful for a position you plan to let expire or get assigned rather than close.</p>
 </div>
 )}

 {error && <p className="text-down">{error}</p>}

 <div className="flex items-center justify-between pt-2">
 <div>
 {editing && (
 <button
 type="button"
 onClick={handleDeleteClick}
 disabled={deleting}
 className="flex items-center gap-1.5 rounded-md px-3 py-2 text-13 font-normal text-down hover:bg-down/10 transition-colors"
 >
 <Trash2 className="h-3.5 w-3.5" />
 {deleting ?"Deleting…" : confirmDelete ?"Confirm Delete" :"Delete"}
 </button>
 )}
 </div>
 <div className="flex gap-2">
 <Button variant="secondary" onClick={onClose}>Cancel</Button>
 <Button type="submit" disabled={saving}>
 {saving ?"Saving…" : editing ? (editing.isDraft && !isDraft ?"Open Position" :"Save Changes") : isDraft ?"Save Draft" :"Open Position"}
 </Button>
 </div>
 </div>
 </form>
 </Modal>
 );
}

const LS_LAST_FETCHED_KEY ="options_last_fetched_at";
const LS_LIVE_PRICES_KEY ="options_live_prices";

// Cached live-price entries carry the time they were actually captured, so
// staleness can be judged per ticker rather than trusting a single global
// "we attempted a refresh" flag — a ticker Tradier silently drops from a
// batch response (bad/missing field, rate limit) must not be treated as
// current just because sibling tickers refreshed fine. Older cache entries
// (pre-timestamp format: a bare number) are treated as having ts=0, i.e.
// always stale, so they get refetched rather than trusted blindly.
type LivePriceEntry = { price: number; ts: number };

function readLivePriceCache(): Record<string, LivePriceEntry> {
 try {
 const stored = localStorage.getItem(LS_LIVE_PRICES_KEY);
 if (!stored) return {};
 const raw = JSON.parse(stored) as Record<string, number | LivePriceEntry>;
 const out: Record<string, LivePriceEntry> = {};
 for (const [ticker, v] of Object.entries(raw)) {
 out[ticker] = typeof v ==="number" ? { price: v, ts: 0 } : v;
 }
 return out;
 } catch {
 return {};
 }
}

// Stock price to use for an assignment decision/field. Reuses the page's own
// cached underlying quote (same Tradier-backed source as the table's price
// column) when it was captured at or after the option's 4pm ET expiration
// close — the common case, since refreshing premiums after the close is how
// most of these get reviewed. Otherwise fetches a fresh Tradier quote rather
// than falling back to a second, inconsistent price source.
async function getAssignmentStockPrice(symbol: string, expirationDateStr: string): Promise<number> {
 const expiryCloseMs = new Date(expirationDateStr +"T20:00:00.000Z").getTime();
 const cached = readLivePriceCache()[symbol];
 if (cached != null && cached.ts >= expiryCloseMs) return cached.price;
 const quote = await getUnderlyingQuote(symbol);
 return quote.price;
}

// ── Close Position Modal ───────────────────────────────────────────────────────

interface CloseModalProps {
 position: OptionsPosition;
 onClose: () => void;
 onSaved: () => void;
 defaultBankingAccountId?: string | null;
 // Confirming an imported roll draft: `position` is the live leg being rolled,
 // `draft` the imported new leg. The form opens in roll mode, pre-filled with
 // Robinhood's fill, and submitting promotes the draft into the new leg.
 stagedRoll?: {
 draft: OptionsPosition;
 candidates: OptionsPosition[];
 // Contracts to roll from each position; together they make up the draft.
 allocations: RollAllocation[];
 onChangeAllocations: (next: RollAllocation[]) => void;
 };
}

const positionLabel = (p: OptionsPosition) =>
`$${fmtUSD(p.strikePrice)} ${p.optionType ==="CALL" ?"C" :"P"} ${fmtDate(p.expirationDate)} · ${p.contracts} ct · opened ${fmtDateTimeShort(p.openedAt)}`;

function addOneWeek(dateIso: string): string {
 return nextWeekExpiration(dateIso.split("T")[0]);
}

function ClosePositionModal({ position, onClose, onSaved, defaultBankingAccountId, stagedRoll }: CloseModalProps) {
 const expirationDateStr = position.expirationDate.split("T")[0]; // YYYY-MM-DD
 const defaultAssignedClosedAt = expirationDateStr +"T16:00"; // 4pm ET market close
 const draft = stagedRoll?.draft ?? null;

 const [outcome, setOutcome] = useState<OptionOutcome>(draft ?"ROLLED" :"EXPIRED_WORTHLESS");
 // An imported roll closes at its fill time; both legs filled together.
 const [closedAt, setClosedAt] = useState(() => draft ? utcToEtInput(draft.openedAt) : getDefaultOpenedAt());
 const initialClosedAt = useRef(closedAt);
 const [closePremiumPerShare, setClosePremiumPerShare] = useState(draft?.stagedBuybackPerShare?.toString() ??"");
 const [feesClose, setFeesClose] = useState(draft?.stagedFeesClose?.toString() ??"");
 const [contractsAssigned, setContractsAssigned] = useState("");
 const [stockPriceAtClose, setStockPriceAtClose] = useState("");
 const [investmentAccountId, setInvestmentAccountId] = useState(position.investmentAccountId ??"");
 const [bankingAccountId, setBankingAccountId] = useState(defaultBankingAccountId ??"");
 // Blank → the server defaults the premium's transfer to the next business day.
 const [transferDate, setTransferDate] = useState("");

 // Partial close (splitting) is allowed whenever a position has more than one
 // contract, including legs mid roll-chain — the split-off leg is reported as
 // its own standalone trade rather than folded into the chain's rollup stats.
 // Partial *rolling* an already-chained leg is still unsupported (see the roll
 // route), so that combination stays gated below once isRolled is known.
 const isChained = position.groupId != null;
 const [contractsToClose, setContractsToClose] = useState((draft ? Math.min(draft.contracts, position.contracts) : position.contracts).toString());

 const { data: investmentAccounts } = useApi(() => getInvestmentAccounts(), []);
 const { data: allAccounts } = useApi(() => getAccounts(), []);
 const bankingAccounts = (allAccounts ?? []).filter((a) => a.type ==="CHECKING" || a.type ==="SAVINGS");

 // Roll-specific: new position fields
 const [newPremiumPerShare, setNewPremiumPerShare] = useState(draft ? draft.premiumPerShare.toString() :"");
 const [newStrikePrice, setNewStrikePrice] = useState((draft ?? position).strikePrice.toFixed(2));
 const [newExpirationDate, setNewExpirationDate] = useState(() => draft ? draft.expirationDate.split("T")[0] : addOneWeek(position.expirationDate));
 const [newStockPriceAtOpen, setNewStockPriceAtOpen] = useState(draft?.stockPriceAtOpen?.toString() ??"");
 const [newFeesOpen, setNewFeesOpen] = useState(draft?.feesOpen?.toString() ??"");
 const [priceAtOpenStatus, setPriceAtOpenStatus] = useState<"idle" |"fetching" |"success" |"error">("idle");
 const [priceAtOpenLabel, setPriceAtOpenLabel] = useState("");
 // The new leg opens at the roll's close instant.
 const newDeltaAtOpen = useImpliedDeltaAtOpen({
 optionType: position.optionType,
 strike: newStrikePrice,
 expirationDate: newExpirationDate,
 openedAtEt: closedAt,
 premium: newPremiumPerShare,
 stockPrice: newStockPriceAtOpen,
 }, draft ? { delta: draft.deltaAtOpen, capturedAt: draft.deltaAtOpenCapturedAt } : undefined);
 const [assignedPriceFetching, setAssignedPriceFetching] = useState(false);

 const [saving, setSaving] = useState(false);
 const [error, setError] = useState("");

 const isExpired = outcome ==="EXPIRED_WORTHLESS";
 // Day the premium is earned: expiration for an expired leg, else the close (ET) date.
 const closeDay = isExpired || !closedAt ? expirationDateStr : closedAt.split("T")[0];
 const isAssigned = outcome ==="ASSIGNED";
 const isRolled = outcome ==="ROLLED";
 // Rolling a chained leg only supports a full roll (backend still rejects a
 // partial roll once groupId is set); every other outcome can split freely.
 // An imported roll sets its contracts per position in the picker instead.
 const showSplit = position.contracts > 1 && !(isRolled && isChained) && !draft;

 // Upcoming earnings for the rolled-to expiration — the new leg carries the
 // same gap risk as a freshly opened position. Only fetched once ROLLED is
 // picked, since the other outcomes have no forward expiration.
 const { data: rollEarningsMap } = useApi(
 () =>
 isRolled
 ? getOptionsEarnings([position.ticker.symbol], localToday())
 : Promise.resolve({} as Record<string, EarningsInfo | null>),
 [isRolled, position.ticker.symbol]
 );
 const rollEarnings = rollEarningsMap?.[position.ticker.symbol.toUpperCase()] ?? null;
 const showRollEarningsWarning = earningsBeforeExpiry(rollEarnings, newExpirationDate);

 // On mount: if the option has already expired, resolve the assignment stock
 // price and default to ASSIGNED when the contract finished in-the-money.
 // For a CALL: ITM when price > strike. For a PUT: ITM when price < strike.
 // The existing isAssigned effects cascade from this and fill in the other fields.
 useEffect(() => {
 if (draft) return; // an imported roll is always a roll
 // Option expiry is treated as 4 pm ET = 20:00 UTC on the expiration date.
 const expiryUtc = new Date(expirationDateStr +"T20:00:00.000Z");
 if (Date.now() <= expiryUtc.getTime()) return; // not yet expired

 let cancelled = false;
 getAssignmentStockPrice(position.ticker.symbol, expirationDateStr)
 .then((price) => {
 if (cancelled) return;
 const strike = position.strikePrice;
 const itm = position.optionType ==="CALL" ? price > strike : price < strike;
 if (itm) setOutcome("ASSIGNED");
 })
 .catch(() => {}); // fall back silently to EXPIRED_WORTHLESS
 return () => { cancelled = true; };
 }, []); // eslint-disable-line react-hooks/exhaustive-deps

 // When switching to ASSIGNED, default closedAt to expiration date at 4pm ET
 // and pre-fill contracts assigned to the full position size
 useEffect(() => {
 if (isAssigned) {
 setClosedAt(defaultAssignedClosedAt);
 setContractsAssigned(position.contracts.toString());
 }
 }, [isAssigned]); // eslint-disable-line react-hooks/exhaustive-deps

 // Auto-fetch stock price when outcome is ASSIGNED (using expiration date)
 useEffect(() => {
 if (!isAssigned) return;
 let cancelled = false;
 setAssignedPriceFetching(true);
 getAssignmentStockPrice(position.ticker.symbol, expirationDateStr)
 .then((price) => { if (!cancelled) setStockPriceAtClose(price.toFixed(2)); })
 .catch(() => {})
 .finally(() => { if (!cancelled) setAssignedPriceFetching(false); });
 return () => { cancelled = true; };
 }, [isAssigned, expirationDateStr, position.ticker.symbol]);

 // Auto-fetch stock price when closedAt changes and outcome is ROLLED
 useEffect(() => {
 if (!isRolled || !closedAt) return;
 // Keep the export's stock price until the roll time is edited.
 if (draft && draft.stockPriceAtOpen != null && closedAt === initialClosedAt.current) return;
 let cancelled = false;
 setPriceAtOpenStatus("fetching");
 getStockPriceAtOpen(position.ticker.symbol, closedAt)
 .then((r) => {
 if (cancelled) return;
 setNewStockPriceAtOpen(r.price.toFixed(2));
 setPriceAtOpenLabel(r.timeLabel);
 setPriceAtOpenStatus("success");
 })
 .catch(() => { if (!cancelled) setPriceAtOpenStatus("error"); });
 return () => { cancelled = true; };
 }, [isRolled, closedAt, position.ticker.symbol]);

 const handleSubmit = async (e: React.FormEvent) => {
 e.preventDefault();

 // Resolve how many contracts this action applies to. Splitting only happens
 // when the user picks fewer than the full size on a splittable position.
 const n = showSplit ? parseInt(contractsToClose, 10) : position.contracts;
 if (showSplit && (!Number.isInteger(n) || n < 1 || n > position.contracts)) {
 setError(`Enter between 1 and ${position.contracts} contracts.`);
 return;
 }
 const isPartial = showSplit && n < position.contracts;
 if (!isRolled && bankingAccountId && transferDate && transferDate < closeDay) {
 setError("Transfer date can't be before the close date.");
 return;
 }

 setSaving(true);
 setError("");
 try {
 if (isRolled) {
 const rollPayload = {
 // Unedited imported time keeps Robinhood's seconds.
 closedAt: draft && closedAt === initialClosedAt.current ? draft.openedAt : closedAt ? etToUtc(closedAt) : null,
 closePremiumPerShare: closePremiumPerShare ? parseAmount(closePremiumPerShare) : null,
 feesClose: feesClose ? parseAmount(feesClose) : null,
 newPremiumPerShare: parseAmount(newPremiumPerShare),
 newStrikePrice: parseAmount(newStrikePrice),
 newExpirationDate,
 newStockPriceAtOpen: newStockPriceAtOpen ? parseAmount(newStockPriceAtOpen) : null,
 newDeltaAtOpen: newDeltaAtOpen.value ? parseFloat(newDeltaAtOpen.value) : null,
 newDeltaAtOpenCapturedAt: newDeltaAtOpen.value ? newDeltaAtOpen.capturedAt : null,
 newFeesOpen: newFeesOpen ? parseAmount(newFeesOpen) : null,
 ...(isPartial ? { contracts: n } : {}),
 };
 if (draft) {
 const allocations = stagedRoll!.allocations;
 const picked = allocations.reduce((a, x) => a + x.contracts, 0);
 if (allocations.length === 0 || picked !== draft.contracts) {
 setError(`Pick positions that add up to ${draft.contracts} contract${draft.contracts === 1 ?"" :"s"} (${picked} picked).`);
 setSaving(false);
 return;
 }
 await confirmImportedRoll(draft.id, { ...rollPayload, allocations });
 }
 else await rollOptionsPosition(position.id, rollPayload);
 } else if (isPartial) {
 // Partial close → split N contracts off into a new closed leg.
 await partialCloseOptionsPosition(position.id, {
 contracts: n,
 outcome: outcome as Exclude<OptionOutcome,"ROLLED">,
 closedAt: isExpired ? null : closedAt ? etToUtc(closedAt) : null,
 closePremiumPerShare: isExpired || isAssigned ? null : closePremiumPerShare ? parseAmount(closePremiumPerShare) : null,
 feesClose: feesClose ? parseAmount(feesClose) : null,
 stockPriceAtClose: isAssigned && stockPriceAtClose ? parseAmount(stockPriceAtClose) : null,
 investmentAccountId: isAssigned ? (investmentAccountId || null) : undefined,
 bankingAccountId: bankingAccountId || null,
 transferDate: transferDate || null,
 });
 } else {
 const statusMap: Record<OptionOutcome, Exclude<import("@/api").OptionStatus,"OPEN">> = {
 EXPIRED_WORTHLESS:"EXPIRED",
 CLOSED_EARLY:"CLOSED",
 ROLLED:"CLOSED",
 ASSIGNED:"ASSIGNED",
 };
 // Full close. When splitting is available the"contracts to close" field
 // doubles as the assigned count; otherwise (single contract, or rolling a
 // chained leg) the legacy contractsAssigned field is used.
 const assignedCount = isAssigned
 ? (showSplit ? n : (contractsAssigned ? parseInt(contractsAssigned, 10) : null))
 : null;
 const data: OptionsCloseInput = {
 status: statusMap[outcome],
 outcome,
 closedAt: isExpired ? null : closedAt ? etToUtc(closedAt) : null,
 closePremiumPerShare: isExpired || isAssigned ? null : closePremiumPerShare ? parseAmount(closePremiumPerShare) : null,
 feesClose: feesClose ? parseAmount(feesClose) : null,
 contractsAssigned: assignedCount,
 stockPriceAtClose: isAssigned && stockPriceAtClose ? parseAmount(stockPriceAtClose) : null,
 investmentAccountId: isAssigned ? (investmentAccountId || null) : undefined,
 bankingAccountId: bankingAccountId || null,
 transferDate: transferDate || null,
 };
 await closeOptionsPosition(position.id, data);
 }
 onSaved();
 } catch (err) {
 setError(draft && err instanceof Error ? err.message :"Failed to close position.");
 } finally {
 setSaving(false);
 }
 };

 const outcomeOptions: { value: OptionOutcome; label: string }[] = [
 { value:"EXPIRED_WORTHLESS", label:"Expired Worthless" },
 { value:"CLOSED_EARLY", label:"Closed Early" },
 { value:"ROLLED", label:"Rolled to New Position" },
 { value:"ASSIGNED", label:"Assigned" },
];

 const inputClass ="w-full rounded-md border border-border px-3 py-2 focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary";
 const dollarInputClass ="w-full rounded-md border border-border pl-7 pr-3 py-2 focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary";

 return (
 <Modal open onClose={onClose} title={draft ?`Confirm roll: ${position.ticker.symbol} $${position.strikePrice} ${position.optionType}` :`Close: ${position.ticker.symbol} $${position.strikePrice} ${position.optionType}`}>
 <form onSubmit={handleSubmit} noValidate className="space-y-4">
 {stagedRoll && draft && (() => {
 const net = newPremiumPerShare && closePremiumPerShare ? parseAmount(newPremiumPerShare) - parseAmount(closePremiumPerShare) : null;
 return (
 <>
 <div className="flex items-start gap-2 rounded-md bg-blue-soft px-3 py-2.5 text-xs text-blue-deep">
 <Info className="h-3.5 w-3.5 shrink-0 mt-px" />
 <span>
 Imported from Robinhood. Confirming closes the {stagedRoll.allocations.length > 1 ?"positions" :"position"} below as rolled and opens the new {stagedRoll.allocations.length > 1 ?"legs" :"leg"}
 {net != null && <> for a net {net >= 0 ?"credit" :"debit"} of <span className="font-medium">${fmtUSD(Math.abs(net))}</span>/share</>}.
 </span>
 </div>
 <RollAllocationPicker
 total={draft.contracts}
 candidates={stagedRoll.candidates}
 allocations={stagedRoll.allocations}
 onChange={stagedRoll.onChangeAllocations}
 fees={{
 close: feesClose ? parseAmount(feesClose) : null,
 open: newFeesOpen ? parseAmount(newFeesOpen) : null,
 }}
 />
 </>
 );
 })()}

 {/* Outcome selector */}
 {!draft && <div>
 <label className="block text-xs font-medium mb-1">Outcome</label>
 <div className="grid grid-cols-2 rounded-md border border-border overflow-hidden text-13 font-medium">
 {outcomeOptions.map((o, i) => (
 <button
 key={o.value}
 type="button"
 onClick={() => setOutcome(o.value)}
 className={cn(
"py-2 px-3 text-left transition-colors",
 i % 2 !== 0 &&"border-l border-border",
 i >= 2 &&"border-t border-border",
 outcome === o.value
 ?"bg-primary text-primary-foreground"
 :"bg-background text-foreground hover:bg-muted"
 )}
 >
 {o.label}
 </button>
 ))}
 </div>
 </div>}

 {/* Contracts to close — splitting. Hidden for single-contract positions,
 and for rolling a chained leg (partial rolls of an already-rolled
 position aren't supported), which always act on the full size. */}
 {showSplit && (() => {
 const n = parseInt(contractsToClose, 10);
 const remaining = Number.isInteger(n) ? position.contracts - n : null;
 const label = isRolled ?"Contracts to Roll" : isAssigned ?"Contracts Assigned" :"Contracts to Close";
 return (
 <div>
 <label className="block text-xs font-medium mb-1">
 {label}{" "}
 <span className="text-muted-foreground font-normal">of {position.contracts}</span>
 </label>
 <input
 type="number" min={1} max={position.contracts} inputMode="numeric"
 value={contractsToClose} onChange={(e) => setContractsToClose(e.target.value)}
 className={cn(inputClass,"[&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none")}
 />
 {remaining != null && remaining > 0 && (
 <p className="mt-1.5 text-xs text-muted-foreground">
 {remaining} contract{remaining !== 1 ?"s" :""} will stay open on this position.
 </p>
 )}
 </div>
 );
 })()}

 {/* ── Close fields ── */}
 {!isExpired && (
 <div>
 <label className="block text-xs font-medium mb-1">
 {isRolled ?"Date / Time Rolled" :"Date Closed"}{" "}
 <span className="text-muted-foreground font-normal">(ET)</span>
 </label>
 <input
 type="datetime-local" required
 value={closedAt} onChange={(e) => setClosedAt(e.target.value)}
 className={inputClass}
 />
 </div>
 )}

 {!isExpired && !isAssigned && (
 <div>
 <label className="block text-xs font-medium mb-1">
 {isRolled ?"Buy-back Premium / Share" :"Close Premium / Share"}
 </label>
 <div className="relative">
 <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground">$</span>
 <input
 type="text" inputMode="decimal"
 value={closePremiumPerShare} onChange={(e) => setClosePremiumPerShare(e.target.value)}
 className={dollarInputClass}
 />
 </div>
 </div>
 )}

 {isAssigned && (
 <>
 {/* Legacy assigned-count field — only when the unified"Contracts
 Assigned" split input above isn't shown (chained or single-contract). */}
 {!showSplit && (
 <div>
 <label className="block text-xs font-medium mb-1">Contracts Assigned</label>
 <input
 type="text" inputMode="numeric"
 value={contractsAssigned} onChange={(e) => setContractsAssigned(e.target.value)}
 className={inputClass}
 />
 </div>
 )}
 <div>
 <label className="block text-xs font-medium mb-1">
 Stock Price at Assignment{" "}
 <span className="text-muted-foreground font-normal">
 {assignedPriceFetching ?"(fetching…)" :"(from Tradier)"}
 </span>
 </label>
 <div className="relative">
 <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground">$</span>
 <input
 type="text" inputMode="decimal"
 value={stockPriceAtClose} onChange={(e) => setStockPriceAtClose(e.target.value)}
 placeholder={assignedPriceFetching ?"Fetching…" :""}
 className={dollarInputClass}
 />
 </div>
 </div>
 {(() => {
 const eligible = (investmentAccounts ?? []).filter((a) => a.type ==="INVESTMENT" && !a.isManaged);
 const isCall = position.optionType ==="CALL";
 const lotLocked = isCall && position.assignedFromStrikePrice != null;
 const accountLabel = isCall ?"(where shares will be sold)" :"(where shares will be purchased)";
 return eligible.length > 0 ? (
 <div>
 <label className="block text-xs font-medium mb-1">
 Investment Account <span className="text-muted-foreground font-normal">{accountLabel}</span>
 </label>
 {lotLocked ? (
 <div className="rounded-md border border-border bg-muted px-3 py-2 text-13 text-foreground">
 {eligible.find((a) => a.id === investmentAccountId)?.name ??"—"}
 <span className="ml-2 text-xs text-muted-foreground">(linked via assigned lot)</span>
 </div>
 ) : (
 <div className="relative">
 <select
 value={investmentAccountId}
 onChange={(e) => setInvestmentAccountId(e.target.value)}
 className="appearance-none w-full rounded-md border border-border pl-2 pr-6 py-2 text-foreground"
 >
 <option value="">None</option>
 {eligible.map((a) => (
 <option key={a.id} value={a.id}>{a.name}</option>
 ))}
 </select>
 <ChevronDown className="pointer-events-none absolute right-1.5 top-1/2 h-3 w-3 -translate-y-1/2 opacity-50" />
 </div>
 )}
 </div>
 ) : null;
 })()}
 </>
 )}

 {!isRolled && bankingAccounts.length > 0 && (
 <div>
 <label className="block text-xs font-medium mb-1">
 Destination Account <span className="text-muted-foreground font-normal">(for income record)</span>
 </label>
 <div className="relative">
 <select
 value={bankingAccountId}
 onChange={(e) => setBankingAccountId(e.target.value)}
 className="appearance-none w-full rounded-md border border-border pl-2 pr-6 py-2 text-foreground"
 >
 <option value="">None</option>
 {bankingAccounts.map((a) => (
 <option key={a.id} value={a.id}>{a.name}</option>
 ))}
 </select>
 <ChevronDown className="pointer-events-none absolute right-1.5 top-1/2 h-3 w-3 -translate-y-1/2 opacity-50" />
 </div>
 </div>
 )}

 {!isRolled && bankingAccountId && (
 <div>
 <label className="block text-xs font-medium mb-1">
 Transfer Date <span className="text-muted-foreground font-normal">(when the premium reached that account)</span>
 </label>
 <DatePicker value={transferDate} min={closeDay} onChange={setTransferDate} placeholder="Next business day" className="w-full" />
 </div>
 )}

 <div>
 <label className="block text-xs font-medium mb-1">
 {isRolled ?"Fees at Close (buy-back)" :"Fees at Close"}{" "}
 <span className="text-muted-foreground font-normal">(optional)</span>
 </label>
 <div className="relative">
 <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground">$</span>
 <input
 type="text" inputMode="decimal"
 value={feesClose} onChange={(e) => setFeesClose(e.target.value)}
 className={dollarInputClass}
 />
 </div>
 {isAssigned && position.optionType ==="CALL" && (
 <p className="mt-1.5 text-xs text-muted-foreground">
 For option contract fees only. Any brokerage or SEC fees on the share sale can be entered when reviewing the pending sale.
 </p>
 )}
 </div>

 {/* ── New position fields (roll only) ── */}
 {isRolled && (
 <>
 <div className="border-t border-border pt-4">
 <p className="font-semibold mb-3">New Position</p>
 <div className="rounded-md bg-muted px-3 py-2 text-muted-foreground mb-3 space-y-0.5">
 {(() => {
 // An imported roll opens the draft's contracts, one new leg per position picked.
 const n = draft ? draft.contracts : position.contracts;
 const legs = stagedRoll && stagedRoll.allocations.length > 1 ? stagedRoll.allocations.length : null;
 return (
 <div><span className="font-medium text-foreground">{position.ticker.symbol}</span> · {n} contract{n !== 1 ?"s" :""}{legs && <> across {legs} legs</>} · {position.optionType ==="CALL" ?"Covered Call" :"Cash-Secured Put"}</div>
 );
 })()}
 </div>

 <div className="space-y-4">
 {/* Premium / share */}
 <div>
 <label className="block text-xs font-medium mb-1">Premium / Share</label>
 <div className="relative">
 <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground">$</span>
 <input
 type="text" inputMode="decimal" required
 value={newPremiumPerShare} onChange={(e) => setNewPremiumPerShare(e.target.value)}
 className={dollarInputClass}
 />
 </div>
 </div>

 {/* Strike / Expiration */}
 <div className="grid grid-cols-2 gap-4">
 <div>
 <label className="block text-xs font-medium mb-1">Strike Price</label>
 <div className="relative">
 <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground">$</span>
 <input
 type="text" inputMode="decimal" required
 value={newStrikePrice} onChange={(e) => setNewStrikePrice(e.target.value)}
 className={dollarInputClass}
 />
 </div>
 </div>
 <div>
 <label className="flex items-center gap-1 text-xs font-medium mb-1">
 Expiration Date
 {showRollEarningsWarning && (
 <InfoTooltip content={earningsWarningText(rollEarnings!)}>
 <span className="inline-flex items-center text-warn">
 <AlertTriangle className="h-3 w-3" />
 </span>
 </InfoTooltip>
 )}
 </label>
 <div className="flex items-center w-full">
 <DatePicker
 required
 value={newExpirationDate} onChange={setNewExpirationDate}
 className="w-[120px] shrink-0"
 />
 <div className="ml-auto flex items-center gap-0.5">
 {newExpirationDate && (
 <span className="mr-1 text-xs text-muted-foreground whitespace-nowrap tabular-nums">
 {calcDTE(newExpirationDate)} DTE
 </span>
 )}
 <button
 type="button"
 aria-label="Previous week"
 onClick={() => setNewExpirationDate(prevWeekExpiration(newExpirationDate))}
 className="rounded p-1 text-ink-3 hover:bg-muted-hover hover:text-ink transition-colors"
 >
 <ChevronLeft className="h-3.5 w-3.5" />
 </button>
 <button
 type="button"
 aria-label="Next week"
 onClick={() => setNewExpirationDate(nextWeekExpiration(newExpirationDate))}
 className="rounded p-1 text-ink-3 hover:bg-muted-hover hover:text-ink transition-colors"
 >
 <ChevronRight className="h-3.5 w-3.5" />
 </button>
 </div>
 </div>
 </div>
 </div>

 {/* Stock Price at Open + Delta at Open (50/50, auto-fetched, editable) */}
 <div className="grid grid-cols-2 gap-4">
 <div>
 <label className="block text-xs font-medium mb-1">Stock Price at Open <span className="text-muted-foreground font-normal">(optional)</span></label>
 <div className="relative">
 <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground">$</span>
 <input
 type="text" inputMode="decimal"
 value={newStockPriceAtOpen} onChange={(e) => setNewStockPriceAtOpen(e.target.value)}
 placeholder={priceAtOpenStatus ==="fetching" ?"Fetching…" :""}
 className={dollarInputClass}
 />
 </div>
 {priceAtOpenStatus ==="fetching" && <p className="mt-1 tp-caption">Getting open price…</p>}
 {priceAtOpenStatus ==="success" && <p className="mt-1 tp-caption">Price as of {priceAtOpenLabel}</p>}
 {priceAtOpenStatus ==="error" && <p className="mt-1 text-xs text-down">Price fetch failed</p>}
 </div>

 <div>
 <label className="block text-xs font-medium mb-1">Delta at Open <span className="text-muted-foreground font-normal">(optional)</span></label>
 <input
 type="text" inputMode="decimal"
 value={newDeltaAtOpen.value}
 onChange={(e) => newDeltaAtOpen.onChange(e.target.value)}
 className={inputClass}
 />
 <DeltaAtOpenCaption source={newDeltaAtOpen.source} iv={newDeltaAtOpen.iv} />
 </div>
 </div>

 {/* Fees at open for the new position */}
 <div>
 <label className="block text-xs font-medium mb-1">Fees at Open <span className="text-muted-foreground font-normal">(optional)</span></label>
 <div className="relative">
 <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground">$</span>
 <input
 type="text" inputMode="decimal"
 value={newFeesOpen} onChange={(e) => setNewFeesOpen(e.target.value)}
 className={dollarInputClass}
 />
 </div>
 </div>
 </div>
 </div>
 </>
 )}

 {error && <p className="text-down">{error}</p>}

 <div className="flex justify-end gap-2 pt-2">
 <Button variant="secondary" onClick={onClose}>Cancel</Button>
 <Button type="submit" disabled={saving}>
 {saving ?"Saving…" : draft ?"Confirm Roll" : isRolled ?"Roll Position" :"Close Position"}
 </Button>
 </div>
 </form>
 </Modal>
 );
}

// ── Edit Close Details Modal ───────────────────────────────────────────────────

interface EditCloseModalProps {
 position: OptionsPosition;
 onClose: () => void;
 onSaved: () => void;
 onEditPositionDetails: () => void;
}

function EditCloseModal({ position, onClose, onSaved, onEditPositionDetails }: EditCloseModalProps) {
 const isRolled = position.outcome ==="ROLLED";
 const isPartOfChain = !!position.groupId;
 const lockTimestamp = isRolled && isPartOfChain;

 const expirationDateStr = position.expirationDate.split("T")[0]; // YYYY-MM-DD
 const defaultAssignedClosedAt = expirationDateStr +"T16:00"; // 4pm ET market close

 const [outcome, setOutcome] = useState<OptionOutcome>(position.outcome ??"EXPIRED_WORTHLESS");
 const [closedAt, setClosedAt] = useState(() => {
 if (!position.closedAt) return"";
 return utcToEtInput(position.closedAt);
 });
 const [closePremiumPerShare, setClosePremiumPerShare] = useState(
 position.closePremiumPerShare?.toString() ??""
 );
 const [feesClose, setFeesClose] = useState(position.feesClose?.toString() ??"");
 const [contractsAssigned, setContractsAssigned] = useState(
 position.contractsAssigned?.toString() ??""
 );
 const [stockPriceAtClose, setStockPriceAtClose] = useState(
 position.stockPriceAtClose?.toString() ??""
 );
 const [investmentAccountId, setInvestmentAccountId] = useState(position.investmentAccountId ??"");
 const [bankingAccountId, setBankingAccountId] = useState(position.bankingAccountId ??"");
 // The premium income row's transfer date (legacy rows kept it in `date`).
 const [transferDate, setTransferDate] = useState(() => {
 const inc = position.incomeRecords?.[0];
 return inc ? (inc.depositDate ?? inc.date).split("T")[0] :"";
 });
 const [assignedPriceFetching, setAssignedPriceFetching] = useState(false);
 const [saving, setSaving] = useState(false);
 const [error, setError] = useState("");

 const { data: investmentAccounts } = useApi(() => getInvestmentAccounts(), []);
 const { data: allAccounts } = useApi(() => getAccounts(), []);
 const bankingAccounts = (allAccounts ?? []).filter((a) => a.type ==="CHECKING" || a.type ==="SAVINGS");

 const isExpired = outcome ==="EXPIRED_WORTHLESS";
 // Day the premium is earned: expiration for an expired leg, else the close (ET) date.
 const closeDay = isExpired || !closedAt ? expirationDateStr : closedAt.split("T")[0];
 const isAssigned = outcome ==="ASSIGNED";

 // When switching to ASSIGNED, default closedAt to expiration date at 4pm ET
 useEffect(() => {
 if (isAssigned && !closedAt) setClosedAt(defaultAssignedClosedAt);
 }, [isAssigned]); // eslint-disable-line react-hooks/exhaustive-deps

 // Auto-fetch stock price when newly switching to ASSIGNED and no price recorded yet
 useEffect(() => {
 if (!isAssigned || stockPriceAtClose) return;
 let cancelled = false;
 setAssignedPriceFetching(true);
 getAssignmentStockPrice(position.ticker.symbol, expirationDateStr)
 .then((price) => { if (!cancelled) setStockPriceAtClose(price.toFixed(2)); })
 .catch(() => {})
 .finally(() => { if (!cancelled) setAssignedPriceFetching(false); });
 return () => { cancelled = true; };
 }, [isAssigned, expirationDateStr, position.ticker.symbol]); // eslint-disable-line react-hooks/exhaustive-deps

 const statusMap: Record<OptionOutcome, Exclude<import("@/api").OptionStatus,"OPEN">> = {
 EXPIRED_WORTHLESS:"EXPIRED",
 CLOSED_EARLY:"CLOSED",
 ROLLED:"CLOSED",
 ASSIGNED:"ASSIGNED",
 };

 const handleSubmit = async (e: React.FormEvent) => {
 e.preventDefault();
 if (!isRolled && bankingAccountId && transferDate && transferDate < closeDay) {
 setError("Transfer date can't be before the close date.");
 return;
 }
 setSaving(true);
 setError("");
 try {
 await editClosedPosition(position.id, {
 outcome,
 status: statusMap[outcome],
 closedAt: isExpired ? null : lockTimestamp ? undefined : closedAt ? etToUtc(closedAt) : null,
 closePremiumPerShare: isExpired || isAssigned ? null : closePremiumPerShare ? parseAmount(closePremiumPerShare) : null,
 feesClose: feesClose ? parseAmount(feesClose) : null,
 contractsAssigned: isAssigned && contractsAssigned ? parseInt(contractsAssigned, 10) : null,
 stockPriceAtClose: isAssigned && stockPriceAtClose ? parseAmount(stockPriceAtClose) : null,
 investmentAccountId: isAssigned ? (investmentAccountId || null) : undefined,
 bankingAccountId: isRolled ? undefined : (bankingAccountId || null),
 transferDate: isRolled ? undefined : (transferDate || null),
 });
 onSaved();
 } catch {
 setError("Failed to save changes.");
 } finally {
 setSaving(false);
 }
 };

 const outcomeOptions: { value: OptionOutcome; label: string }[] = [
 { value:"EXPIRED_WORTHLESS", label:"Expired Worthless" },
 { value:"CLOSED_EARLY", label:"Closed Early" },
 { value:"ROLLED", label:"Rolled to New Position" },
 { value:"ASSIGNED", label:"Assigned" },
];

 const inputClass ="w-full rounded-md border border-border px-3 py-2 focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary";
 const dollarInputClass ="w-full rounded-md border border-border pl-7 pr-3 py-2 focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary";

 return (
 <Modal open onClose={onClose} title={`Edit Close: ${position.ticker.symbol} $${position.strikePrice} ${position.optionType}`}>
 <form onSubmit={handleSubmit} noValidate className="space-y-4">
 <div>
 <label className="block text-xs font-medium mb-1">Outcome</label>
 <div className="grid grid-cols-2 rounded-md border border-border overflow-hidden text-13 font-medium">
 {outcomeOptions.map((o, i) => (
 <button
 key={o.value}
 type="button"
 onClick={() => setOutcome(o.value)}
 className={cn(
"py-2 px-3 text-left transition-colors",
 i % 2 !== 0 &&"border-l border-border",
 i >= 2 &&"border-t border-border",
 outcome === o.value
 ?"bg-primary text-primary-foreground"
 :"bg-background text-foreground hover:bg-muted"
 )}
 >
 {o.label}
 </button>
 ))}
 </div>
 </div>

 {!isExpired && (
 <div>
 <label className="block text-xs font-medium mb-1">
 Date Closed <span className="text-muted-foreground font-normal">(ET)</span>
 </label>
 {lockTimestamp ? (
 <div className="rounded-md border border-border bg-muted px-3 py-2 text-muted-foreground">
 {closedAt ||"—"}
 <span className="ml-2 text-xs">(locked — part of a roll)</span>
 </div>
 ) : (
 <input
 type="datetime-local"
 value={closedAt} onChange={(e) => setClosedAt(e.target.value)}
 className={inputClass}
 />
 )}
 </div>
 )}

 {!isExpired && !isAssigned && (
 <div>
 <label className="block text-xs font-medium mb-1">Close Premium / Share</label>
 <div className="relative">
 <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground">$</span>
 <input
 type="text" inputMode="decimal"
 value={closePremiumPerShare} onChange={(e) => setClosePremiumPerShare(e.target.value)}
 className={dollarInputClass}
 />
 </div>
 </div>
 )}

 {isAssigned && (
 <>
 <div>
 <label className="block text-xs font-medium mb-1">Contracts Assigned</label>
 <input
 type="text" inputMode="numeric"
 value={contractsAssigned} onChange={(e) => setContractsAssigned(e.target.value)}
 className={inputClass}
 />
 </div>
 <div>
 <label className="block text-xs font-medium mb-1">
 Stock Price at Assignment{" "}
 <span className="text-muted-foreground font-normal">
 {assignedPriceFetching ?"(fetching…)" :"(from Tradier)"}
 </span>
 </label>
 <div className="relative">
 <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground">$</span>
 <input
 type="text" inputMode="decimal"
 value={stockPriceAtClose} onChange={(e) => setStockPriceAtClose(e.target.value)}
 placeholder={assignedPriceFetching ?"Fetching…" :""}
 className={dollarInputClass}
 />
 </div>
 </div>
 {(() => {
 const eligible = (investmentAccounts ?? []).filter((a) => a.type ==="INVESTMENT" && !a.isManaged);
 const isCall = position.optionType ==="CALL";
 const lotLocked = isCall && position.assignedFromStrikePrice != null;
 const accountLabel = isCall ?"(where shares will be sold)" :"(where shares will be purchased)";
 return eligible.length > 0 ? (
 <div>
 <label className="block text-xs font-medium mb-1">
 Investment Account <span className="text-muted-foreground font-normal">{accountLabel}</span>
 </label>
 {lotLocked ? (
 <div className="rounded-md border border-border bg-muted px-3 py-2 text-13 text-foreground">
 {eligible.find((a) => a.id === investmentAccountId)?.name ??"—"}
 <span className="ml-2 text-xs text-muted-foreground">(linked via assigned lot)</span>
 </div>
 ) : (
 <div className="relative">
 <select
 value={investmentAccountId}
 onChange={(e) => setInvestmentAccountId(e.target.value)}
 className="appearance-none w-full rounded-md border border-border pl-2 pr-6 py-2 text-foreground"
 >
 <option value="">None</option>
 {eligible.map((a) => (
 <option key={a.id} value={a.id}>{a.name}</option>
 ))}
 </select>
 <ChevronDown className="pointer-events-none absolute right-1.5 top-1/2 h-3 w-3 -translate-y-1/2 opacity-50" />
 </div>
 )}
 </div>
 ) : null;
 })()}
 </>
 )}

 {!isRolled && bankingAccounts.length > 0 && (
 <div>
 <label className="block text-xs font-medium mb-1">
 Destination Account <span className="text-muted-foreground font-normal">(for income record)</span>
 </label>
 <div className="relative">
 <select
 value={bankingAccountId}
 onChange={(e) => setBankingAccountId(e.target.value)}
 className="appearance-none w-full rounded-md border border-border pl-2 pr-6 py-2 text-foreground"
 >
 <option value="">None</option>
 {bankingAccounts.map((a) => (
 <option key={a.id} value={a.id}>{a.name}</option>
 ))}
 </select>
 <ChevronDown className="pointer-events-none absolute right-1.5 top-1/2 h-3 w-3 -translate-y-1/2 opacity-50" />
 </div>
 </div>
 )}

 {!isRolled && bankingAccountId && (
 <div>
 <label className="block text-xs font-medium mb-1">
 Transfer Date <span className="text-muted-foreground font-normal">(when the premium reached that account)</span>
 </label>
 <DatePicker value={transferDate} min={closeDay} onChange={setTransferDate} placeholder="Next business day" className="w-full" />
 </div>
 )}

 <div>
 <label className="block text-xs font-medium mb-1">Fees at Close <span className="text-muted-foreground font-normal">(optional)</span></label>
 <div className="relative">
 <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground">$</span>
 <input
 type="text" inputMode="decimal"
 value={feesClose} onChange={(e) => setFeesClose(e.target.value)}
 className={dollarInputClass}
 />
 </div>
 </div>

 {error && <p className="text-down">{error}</p>}

 <div className="flex items-center justify-between pt-2">
 <button
 type="button"
 onClick={onEditPositionDetails}
 className="text-primary hover:underline underline-offset-2 transition-colors"
 >
 Edit Position Details
 </button>
 <div className="flex gap-2">
 <Button variant="secondary" onClick={onClose}>Cancel</Button>
 <Button type="submit" disabled={saving}>{saving ?"Saving…" :"Save Changes"}</Button>
 </div>
 </div>
 </form>
 </Modal>
 );
}

// ── Settings Modal ─────────────────────────────────────────────────────────────

interface SettingsModalProps {
 current: OptionsSettings | null;
 capitalChanges: OptionsCapitalChange[];
 onClose: () => void;
 onSaved: () => void;
 onCapitalChangeMutated: () => void;
}

/** Returns Monday ISO strings for every week of the current year through today. */
function getYearWeeks(): { monIso: string; label: string }[] {
 const now = new Date();
 const year = now.getFullYear();
 // Start from the Monday of the week containing Jan 1
 const jan1 = new Date(year, 0, 1);
 const jan1Day = jan1.getDay(); // 0=Sun
 const firstMonday = new Date(jan1);
 firstMonday.setDate(jan1.getDate() - (jan1Day === 0 ? 6 : jan1Day - 1));

 const currentMonday = new Date(now);
 currentMonday.setHours(0, 0, 0, 0);
 const nowDay = now.getDay();
 currentMonday.setDate(now.getDate() - (nowDay === 0 ? 6 : nowDay - 1));

 const weeks: { monIso: string; label: string }[] = [];
 const cursor = new Date(firstMonday);
 while (cursor <= currentMonday) {
 const fri = new Date(cursor);
 fri.setDate(cursor.getDate() + 4);
 const monLabel =`${cursor.getMonth() + 1}/${cursor.getDate()}`;
 const friLabel =`${fri.getMonth() + 1}/${fri.getDate()}`;
 const monIso = cursor.toISOString().split("T")[0];
 weeks.push({ monIso, label:`${monLabel}-${friLabel}` });
 cursor.setDate(cursor.getDate() + 7);
 }
 return weeks;
}

function SettingsModal({ current, capitalChanges, onClose, onSaved, onCapitalChangeMutated }: SettingsModalProps) {
 const [startingBasis, setStartingBasis] = useState(current?.startingBasis?.toString() ??"");
 const [targetReturn, setTargetReturn] = useState(
 current ? (current.targetReturn * 100).toFixed(1) :""
 );
 const [startingWeek, setStartingWeek] = useState(current?.startingWeek ??"");
 const [defaultCashAccountId, setDefaultCashAccountId] = useState(current?.defaultCashAccountId ??"");
 const [saving, setSaving] = useState(false);
 const [error, setError] = useState("");

 const { data: allAccounts } = useApi(() => getAccounts(), []);
 const bankingAccounts = (allAccounts ?? []).filter((a) => a.type ==="CHECKING" || a.type ==="SAVINGS");

 // Client LOCAL date (en-CA → YYYY-MM-DD), not UTC — so the live-vs-back-dated
 // snapshot decision doesn't shift a day near midnight ET. See [[feedback_local_date_utc]].
 const todayStr = useMemo(() => new Date().toLocaleDateString("en-CA"), []);
 const [showAdjustForm, setShowAdjustForm] = useState(false);
 const [adjustDate, setAdjustDate] = useState(todayStr);
 const [adjustDelta, setAdjustDelta] = useState("");
 const [adjustNote, setAdjustNote] = useState("");
 const [adjustSaving, setAdjustSaving] = useState(false);
 const [adjustError, setAdjustError] = useState("");

 const handleAddAdjustment = async () => {
 const delta = parseAmount(adjustDelta);
 if (isNaN(delta) || delta === 0) { setAdjustError("Enter a non-zero amount."); return; }
 setAdjustSaving(true);
 setAdjustError("");
 try {
 await createOptionsCapitalChange({ effectiveDate: adjustDate, delta, note: adjustNote || null, today: todayStr });
 onCapitalChangeMutated();
 setAdjustDelta("");
 setAdjustNote("");
 setAdjustDate(todayStr);
 setShowAdjustForm(false);
 } catch {
 setAdjustError("Failed to save adjustment.");
 } finally {
 setAdjustSaving(false);
 }
 };

 const handleDeleteAdjustment = async (id: string) => {
 await deleteOptionsCapitalChange(id);
 onCapitalChangeMutated();
 };

 const sortedChanges = useMemo(
 () => [...capitalChanges].sort((a, b) => a.effectiveDate.localeCompare(b.effectiveDate)),
 [capitalChanges]
 );

 const runningBasisRows = useMemo(() => {
 const basis = parseAmount(startingBasis) || 0;
 let running = basis;
 return sortedChanges.map((c) => {
 running += Number(c.delta);
 return { ...c, runningBasis: running };
 });
 }, [sortedChanges, startingBasis]);

 const yearWeeks = useMemo(() => getYearWeeks(), []);

 const handleSubmit = async (e: React.FormEvent) => {
 e.preventDefault();
 setSaving(true);
 setError("");
 try {
 await updateOptionsSettings({
 startingBasis: parseAmount(startingBasis),
 targetReturn: parseFloat(targetReturn) / 100,
 startingWeek: startingWeek || null,
 defaultCashAccountId: defaultCashAccountId || null,
 });
 onSaved();
 } catch {
 setError("Failed to save settings.");
 } finally {
 setSaving(false);
 }
 };

 return (
 <Modal open onClose={onClose} title="Options Trading Settings">
 <form onSubmit={handleSubmit} noValidate className="space-y-4">
 <div>
 <label className="block text-xs font-medium mb-1">Starting Basis</label>
 <div className="relative">
 <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground">$</span>
 <input
 type="text" inputMode="decimal" required
 value={startingBasis} onChange={(e) => setStartingBasis(e.target.value)}
 className="w-full rounded-md border border-border pl-7 pr-3 py-2 focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary"
 />
 </div>
 <p className="tp-caption mt-1.5">Total capital allocated to options trading — used as the denominator for annualized return calculations.</p>
 </div>

 <div>
 <label className="block text-xs font-medium mb-1">Basis Adjustments</label>

 {/* Capital change history */}
 {runningBasisRows.length > 0 && (
 <div className="mb-2 border border-border rounded-md overflow-hidden">
 <table className="w-full text-xs">
 <thead>
 <tr className="bg-muted text-muted-foreground">
 <th className="px-3 py-1.5 text-left font-medium">Date</th>
 <th className="px-3 py-1.5 text-right font-medium">Change</th>
 <th className="px-3 py-1.5 text-right font-medium">New Basis</th>
 <th className="px-3 py-1.5 text-left font-medium">Note</th>
 <th className="px-2 py-1.5" />
 </tr>
 </thead>
 <tbody>
 {runningBasisRows.map((row) => (
 <tr key={row.id} className="border-t border-border">
 <td className="px-3 py-1.5 tabular-nums font-mono">{row.effectiveDate}</td>
 <td className={cn("px-3 py-1.5 text-right tabular-nums font-mono", Number(row.delta) >= 0 ?"text-up" :"text-down")}>
 {Number(row.delta) >= 0 ?"+" :""}${Math.abs(Number(row.delta)).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
 </td>
 <td className="px-3 py-1.5 text-right tabular-nums font-mono">
 ${row.runningBasis.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
 </td>
 <td className="px-3 py-1.5 text-muted-foreground">{row.note ??""}</td>
 <td className="px-2 py-1.5 text-right">
 <button
 type="button"
 onClick={() => handleDeleteAdjustment(row.id)}
 className="text-muted-foreground hover:text-down transition-colors"
 aria-label="Remove"
 >×</button>
 </td>
 </tr>
 ))}
 </tbody>
 </table>
 </div>
 )}

 {/* Adjust form or trigger link */}
 {showAdjustForm ? (
 <div className="space-y-2">
 <div className="flex gap-2">
 <div className="flex-1">
 <label className="block tp-caption mb-1">Date</label>
 <DatePicker
 value={adjustDate} onChange={setAdjustDate}
 max={todayStr}
 className="w-full"
 />
 </div>
 <div className="flex-1">
 <label className="block tp-caption mb-1">Amount (+ deposit / − withdrawal)</label>
 <input
 type="text" inputMode="decimal" placeholder="e.g. 5000 or -2000"
 value={adjustDelta} onChange={(e) => setAdjustDelta(e.target.value)}
 onKeyDown={(e) => { if (e.key ==="Enter") handleAddAdjustment(); }}
 className="w-full rounded-md border border-border px-2 py-1.5 focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary"
 />
 </div>
 </div>
 <div>
 <label className="block tp-caption mb-1">Note (optional)</label>
 <input
 type="text" placeholder="e.g. Additional funding"
 value={adjustNote} onChange={(e) => setAdjustNote(e.target.value)}
 onKeyDown={(e) => { if (e.key ==="Enter") handleAddAdjustment(); }}
 className="w-full rounded-md border border-border px-2 py-1.5 focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary"
 />
 </div>
 {adjustError && <p className="text-xs text-down">{adjustError}</p>}
 <div className="flex gap-2">
 <Button type="button" size="sm" disabled={adjustSaving} onClick={handleAddAdjustment}>{adjustSaving ?"Saving…" :"Add"}</Button>
 <Button type="button" variant="secondary" size="sm" onClick={() => { setShowAdjustForm(false); setAdjustError(""); }}>Cancel</Button>
 </div>
 </div>
 ) : (
 <button
 type="button"
 onClick={() => setShowAdjustForm(true)}
 className="text-xs text-primary hover:underline"
 >
 ± Adjust basis
 </button>
 )}
 <p className="tp-caption mt-1.5">Record cash added to or removed from the trading account so the annualized return is calculated correctly going forward.</p>
 </div>
 <div>
 <label className="block text-xs font-medium mb-1">Starting Week</label>
 <div className="relative">
 <select
 value={startingWeek}
 onChange={(e) => setStartingWeek(e.target.value)}
 className="w-full appearance-none rounded-md border border-border pl-2 pr-6 py-2 text-foreground focus:border-primary focus:outline-none"
 >
 <option value="">— Use first week with closed positions —</option>
 {yearWeeks.map((w) => (
 <option key={w.monIso} value={w.monIso}>{w.label}</option>
 ))}
 </select>
 <ChevronDown className="pointer-events-none absolute right-1.5 top-1/2 h-3 w-3 -translate-y-1/2 opacity-50" />
 </div>
 <p className="tp-caption mt-1.5">First week counted toward performance. Sets the origin for charts and annualized return.</p>
 </div>
 <div>
 <label className="block text-xs font-medium mb-1">Target Annual Return</label>
 <div className="relative">
 <input
 type="text" inputMode="decimal" required
 value={targetReturn} onChange={(e) => setTargetReturn(e.target.value)}
 className="w-full rounded-md border border-border px-3 pr-8 py-2 focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary"
 />
 <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground">%</span>
 </div>
 <p className="tp-caption mt-1.5">Used for premium target charts and performance benchmarking.</p>
 </div>
 {bankingAccounts.length > 0 && (
 <div>
 <label className="block text-xs font-medium mb-1">Default Cash Account <span className="text-muted-foreground font-normal">(optional)</span></label>
 <div className="relative">
 <select
 value={defaultCashAccountId}
 onChange={(e) => setDefaultCashAccountId(e.target.value)}
 className="appearance-none w-full rounded-md border border-border pl-2 pr-6 py-2 text-foreground"
 >
 <option value="">None</option>
 {bankingAccounts.map((a) => (
 <option key={a.id} value={a.id}>{a.name}</option>
 ))}
 </select>
 <ChevronDown className="pointer-events-none absolute right-1.5 top-1/2 h-3 w-3 -translate-y-1/2 opacity-50" />
 </div>
 <p className="tp-caption mt-1.5">Pre-selected as the destination account for premium income when closing a position.</p>
 </div>
 )}
 {error && <p className="text-down">{error}</p>}
 <div className="flex justify-end gap-2 pt-2">
 <Button variant="secondary" onClick={onClose}>Cancel</Button>
 <Button type="submit" disabled={saving}>{saving ?"Saving…" :"Save Settings"}</Button>
 </div>
 </form>
 </Modal>
 );
}

const byOpenedAt = (a: OptionsPosition, b: OptionsPosition) =>
 new Date(a.openedAt).getTime() - new Date(b.openedAt).getTime() || a.id.localeCompare(b.id);

// Starting allocation: what the import staged, when it still adds up. Otherwise
// (an older import that matched a single too-small position, or no match) every
// open position with the closing leg's terms, when they add up exactly.
function initialRollAllocations(draft: OptionsPosition, candidates: OptionsPosition[]): RollAllocation[] {
 const live = new Map(candidates.map((c) => [c.id, c]));
 const staged = (stagedRollSources(draft) ?? [])
 .filter((a) => live.has(a.positionId))
 .map((a) => ({ positionId: a.positionId, contracts: Math.min(a.contracts, live.get(a.positionId)!.contracts) }));
 const sum = (xs: RollAllocation[]) => xs.reduce((a, x) => a + x.contracts, 0);
 if (staged.length > 0 && sum(staged) === draft.contracts) return staged;
 const leg = draft.importFlags?.closeLeg;
 if (leg) {
 const same = candidates.filter(
 (c) => Math.abs(Number(c.strikePrice) - leg.strike) < 0.005 && c.expirationDate.slice(0, 10) === leg.expiration,
 );
 const all = same.map((c) => ({ positionId: c.id, contracts: c.contracts }));
 if (all.length > 0 && sum(all) === draft.contracts) return all;
 }
 return staged;
}

// Pick the open positions a roll closes and how many contracts from each.
// Fees are split across them by contracts, the same way the server splits them.
function RollAllocationPicker({ total, candidates, allocations, onChange, fees }: {
 total: number;
 candidates: OptionsPosition[];
 allocations: RollAllocation[];
 onChange: (next: RollAllocation[]) => void;
 fees?: { close: number | null; open: number | null };
}) {
 const counts = new Map(allocations.map((a) => [a.positionId, a.contracts]));
 const picked = allocations.reduce((a, x) => a + x.contracts, 0);
 const ordered = [...candidates].sort(byOpenedAt);
 // Keep the list in the same oldest-first order the server rolls them in.
 const emit = (m: Map<string, number>) =>
 onChange(ordered.filter((c) => m.has(c.id)).map((c) => ({ positionId: c.id, contracts: m.get(c.id)! })));
 const toggle = (c: OptionsPosition) => {
 const m = new Map(counts);
 if (m.has(c.id)) m.delete(c.id);
 else m.set(c.id, Math.max(1, Math.min(c.contracts, total - picked)));
 emit(m);
 };
 const setCount = (c: OptionsPosition, raw: string) => {
 const n = parseInt(raw, 10);
 if (!Number.isInteger(n)) return;
 emit(new Map(counts).set(c.id, Math.max(1, Math.min(c.contracts, n))));
 };
 const weights = allocations.map((a) => a.contracts);
 const fmtSplit = (t: number | null) =>
 splitCents(t, weights).map((x) => `$${fmtUSD(x ?? 0)}`).join(" · ");
 const showFees = allocations.length > 1 && fees && (fees.close != null || fees.open != null);

 return (
 <div>
 <div className="flex items-baseline justify-between mb-1">
 <label className="block text-xs font-medium">Positions Being Rolled</label>
 <span className={cn("text-xs", picked === total ?"text-muted-foreground" :"text-warn")}>
 {picked} of {total} contract{total === 1 ?"" :"s"}
 </span>
 </div>
 <div className="rounded-md border border-border divide-y divide-border max-h-56 overflow-y-auto">
 {ordered.map((c) => {
 const n = counts.get(c.id);
 return (
 <div key={c.id} className="flex items-center gap-2 px-3 py-2 text-13">
 <input
 type="checkbox"
 checked={n != null}
 onChange={() => toggle(c)}
 className="h-3.5 w-3.5 shrink-0 accent-primary"
 aria-label={positionLabel(c)}
 />
 <button type="button" onClick={() => toggle(c)} className="flex-1 min-w-0 truncate text-left">
 {positionLabel(c)}
 </button>
 {n != null && c.contracts > 1 && (
 <span className="flex items-center gap-1 shrink-0 text-xs text-muted-foreground">
 <input
 type="number"
 min={1}
 max={c.contracts}
 value={n}
 onChange={(e) => setCount(c, e.target.value)}
 className="w-12 rounded-md border border-border px-1.5 py-0.5 text-right text-13 text-foreground [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
 />
 of {c.contracts}
 </span>
 )}
 </div>
 );
 })}
 </div>
 {showFees && (
 <p className="mt-1 text-xs text-muted-foreground">
 Fees split by contracts
 {fees!.close != null && <> · close {fmtSplit(fees!.close)}</>}
 {fees!.open != null && <> · open {fmtSplit(fees!.open)}</>}
 </p>
 )}
 </div>
 );
}

// ── Confirm Imported Roll ───────────────────────────────────────────────────────
// Opens the Roll form for an imported roll draft, with the positions it closes
// picked (one, or several when its contracts are spread over separate positions).

function RollDraftConfirmModal({ draft, openPositions, draftPositions, onClose, onSaved }: {
 draft: OptionsPosition;
 openPositions: OptionsPosition[];
 draftPositions: OptionsPosition[];
 onClose: () => void;
 onSaved: () => void;
}) {
 const candidates = useMemo(
 () => openPositions.filter((p) => p.ticker.symbol === draft.ticker.symbol && p.optionType === draft.optionType).sort(byOpenedAt),
 [openPositions, draft],
 );
 const [allocations, setAllocations] = useState<RollAllocation[]>(() => initialRollAllocations(draft, candidates));
 // A staged source that is itself an imported draft awaiting confirmation.
 const fromDraft = (stagedRollSources(draft) ?? [])
 .map((a) => (candidates.some((c) => c.id === a.positionId) ? null : draftPositions.find((d) => d.id === a.positionId) ?? null))
 .find((d) => d != null) ?? null;
 // The form is anchored on the oldest picked position; it stays open if every
 // box is unticked (submit then asks for a pick) rather than jumping back.
 const primary = candidates.find((c) => allocations.some((a) => a.positionId === c.id)) ?? null;
 const anchor = useRef<OptionsPosition | null>(null);
 if (primary) anchor.current = primary;

 if (anchor.current && !fromDraft) {
 return (
 <ClosePositionModal
 position={anchor.current}
 stagedRoll={{ draft, candidates, allocations, onChangeAllocations: setAllocations }}
 onClose={onClose}
 onSaved={onSaved}
 />
 );
 }

 const type = draft.optionType ==="CALL" ?"CALL" :"PUT";
 return (
 <Modal open onClose={onClose} title={`Confirm roll: ${draft.ticker.symbol} $${draft.strikePrice} ${type}`}>
 <div className="space-y-4">
 <div className="flex items-start gap-2 rounded-md bg-blue-soft px-3 py-2.5 text-xs text-blue-deep">
 <Info className="h-3.5 w-3.5 shrink-0 mt-px" />
 <span>
 {fromDraft
 ?`The position this roll closes (${positionLabel(fromDraft)}) is still an imported draft. Confirm it first.`
 : draft.importFlags?.needsMatch ??"Pick the positions this roll closes."}
 </span>
 </div>
 {!fromDraft && (
 candidates.length > 0 ? (
 <RollAllocationPicker total={draft.contracts} candidates={candidates} allocations={allocations} onChange={setAllocations} />
 ) : (
 <p className="text-muted-foreground">No open {draft.ticker.symbol} {type === "CALL" ?"calls" :"puts"} to roll. Delete this draft if the roll was already recorded.</p>
 )
 )}
 <div className="flex justify-end pt-2">
 <Button variant="secondary" onClick={onClose}>Cancel</Button>
 </div>
 </div>
 </Modal>
 );
}

// ── Confirm Draft Modal ────────────────────────────────────────────────────────

interface ConfirmDraftModalProps {
 position: OptionsPosition;
 onClose: () => void;
 onSaved: () => void;
}

function ConfirmDraftModal({ position, onClose, onSaved }: ConfirmDraftModalProps) {
 // An imported draft confirms with Robinhood's fill, not "now" and live quotes.
 const imported = isImportedDraft(position);
 const flags = position.importFlags ?? null;
 const isCall = position.optionType ==="CALL";
 const fillAtEt = utcToEtInput(position.openedAt);
 const [confirmedAt, setConfirmedAt] = useState(() => imported ? fillAtEt : getDefaultOpenedAt());
 const lotChoices = imported && position.assignedFromStrikePrice == null ? flags?.lotChoices ?? [] : [];
 const lotKey = (l: { strikePrice: number; expirationDate: string }) =>`${l.strikePrice}|${l.expirationDate}`;
 const [selectedLot, setSelectedLot] = useState("");
 const chosenLot = lotChoices.find((l) => lotKey(l) === selectedLot) ?? null;
 const [shareCostBasis, setShareCostBasis] = useState(position.shareCostBasis?.toString() ??"");
 const [contracts, setContracts] = useState(position.contracts.toString());
 const [premiumPerShare, setPremiumPerShare] = useState(position.premiumPerShare.toString());
 const [stockPriceAtOpen, setStockPriceAtOpen] = useState(position.stockPriceAtOpen?.toString() ??"");
 const [feesOpen, setFeesOpen] = useState(position.feesOpen?.toString() ??"");
 const [priceFetching, setPriceFetching] = useState(false);
 const [saving, setSaving] = useState(false);
 const [error, setError] = useState("");

 useEffect(() => {
 if (imported || position.stockPriceAtOpen != null) return;
 let cancelled = false;
 setPriceFetching(true);
 getUnderlyingQuote(position.ticker.symbol)
 .then((r) => { if (!cancelled) setStockPriceAtOpen(r.price.toFixed(2)); })
 .catch(() => {})
 .finally(() => { if (!cancelled) setPriceFetching(false); });
 return () => { cancelled = true; };
 }, [position.ticker.symbol, position.stockPriceAtOpen]);

 const handleSubmit = async (e: React.FormEvent) => {
 e.preventDefault();
 setSaving(true);
 setError("");
 try {
 // Re-derive delta from the confirmed fill; the draft's delta is the
 // screener's chain greek from whenever the draft was created.
 // An unedited imported time keeps Robinhood's seconds.
 const openedAtUtc = imported && confirmedAt === fillAtEt ? position.openedAt : etToUtc(confirmedAt);
 const implied = stockPriceAtOpen
 ? impliedDelta({
 optionType: position.optionType,
 strike: position.strikePrice,
 expirationDate: position.expirationDate.split("T")[0],
 openedAtUtc,
 premium: parseAmount(premiumPerShare),
 stockPrice: parseAmount(stockPriceAtOpen),
 })
 : null;
 if (imported) {
 // Keep the export's delta unless the inputs it was derived from changed.
 const unchanged =
 openedAtUtc === position.openedAt &&
 parseAmount(premiumPerShare) === position.premiumPerShare &&
 (stockPriceAtOpen ? parseAmount(stockPriceAtOpen) : null) === position.stockPriceAtOpen;
 const deltaPart = unchanged || !implied
 ? {}
 : { deltaAtOpen: Number(implied.delta.toFixed(4)), deltaAtOpenCapturedAt: openedAtUtc };
 await confirmImportedOpen(position.id, {
 openedAt: openedAtUtc,
 ...deltaPart,
 contracts: parseInt(contracts, 10),
 premiumPerShare: parseAmount(premiumPerShare),
 feesOpen: feesOpen ? parseAmount(feesOpen) : null,
 stockPriceAtOpen: stockPriceAtOpen ? parseAmount(stockPriceAtOpen) : null,
 ...(isCall && position.assignedFromStrikePrice == null
 ? { shareCostBasis: chosenLot ? chosenLot.weightedCostPerShare : shareCostBasis ? parseAmount(shareCostBasis) : null }
 : {}),
 ...(chosenLot ? { assignedFromStrikePrice: chosenLot.strikePrice, assignedFromExpirationDate: chosenLot.expirationDate } : {}),
 });
 onSaved();
 return;
 }
 await updateOptionsPosition(position.id, {
 isDraft: false,
 openedAt: openedAtUtc,
 ...(implied ? { deltaAtOpen: Number(implied.delta.toFixed(4)), deltaAtOpenCapturedAt: openedAtUtc } : {}),
 contracts: parseInt(contracts, 10),
 premiumPerShare: parseAmount(premiumPerShare),
 feesOpen: feesOpen ? parseAmount(feesOpen) : null,
 stockPriceAtOpen: stockPriceAtOpen ? parseAmount(stockPriceAtOpen) : null,
 });
 onSaved();
 } catch (err) {
 setError(imported && err instanceof Error ? err.message :"Failed to confirm position.");
 } finally {
 setSaving(false);
 }
 };

 const inputClass ="w-full rounded-md border border-border px-3 py-2 focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary";
 const dollarInputClass ="w-full rounded-md border border-border pl-7 pr-3 py-2 focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary";

 return (
 <Modal open onClose={onClose} title={`Confirm: ${position.ticker.symbol} $${position.strikePrice} ${position.optionType}`}>
 <form onSubmit={handleSubmit} noValidate className="space-y-4">
 {imported ? (
 <div className="space-y-2">
 <div className="flex items-start gap-2 rounded-md bg-blue-soft px-3 py-2.5 text-xs text-blue-deep">
 <Info className="h-3.5 w-3.5 shrink-0 mt-px" />
 <span>Imported from Robinhood. Fields hold the fill as exported — edit anything that's off.</span>
 </div>
 {flags?.possibleDuplicateOfId && (
 <div className="flex items-start gap-2 rounded-md bg-warn-soft px-3 py-2.5 text-xs text-warn-deep">
 <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-px" />
 <span>A position you entered by hand has the same terms and was opened the same day. If it's this trade, delete this draft instead.</span>
 </div>
 )}
 {flags?.uncovered && (
 <div className="flex items-start gap-2 rounded-md bg-warn-soft px-3 py-2.5 text-xs text-warn-deep">
 <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-px" />
 <span>The account doesn't appear to hold enough {position.ticker.symbol} shares to cover this call.</span>
 </div>
 )}
 </div>
 ) : (
 <p className="text-muted-foreground">Confirm the details for this position. All fields are pre-filled with defaults — edit as needed.</p>
 )}

 <div>
 <label className="block text-xs font-medium mb-1">Date & Time Opened <span className="text-muted-foreground font-normal">(ET)</span></label>
 <input
 type="datetime-local" required
 value={confirmedAt} onChange={(e) => setConfirmedAt(e.target.value)}
 className={inputClass}
 />
 </div>

 <div className="grid grid-cols-2 gap-4">
 <div>
 <label className="block text-xs font-medium mb-1"># Contracts</label>
 <input
 type="text" inputMode="numeric" required
 value={contracts} onChange={(e) => setContracts(e.target.value)}
 className={inputClass}
 />
 </div>
 <div>
 <label className="block text-xs font-medium mb-1">Premium / Share</label>
 <div className="relative">
 <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground">$</span>
 <input
 type="text" inputMode="decimal" required
 value={premiumPerShare} onChange={(e) => setPremiumPerShare(e.target.value)}
 className={dollarInputClass}
 />
 </div>
 </div>
 </div>

 <div>
 <label className="block text-xs font-medium mb-1">
 Stock Price at Open{" "}
 <span className="text-muted-foreground font-normal">
 {imported ?"(from export)" : priceFetching ?"(fetching…)" :"(from Tradier)"}
 </span>
 </label>
 <div className="relative">
 <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground">$</span>
 <input
 type="text" inputMode="decimal"
 value={stockPriceAtOpen} onChange={(e) => setStockPriceAtOpen(e.target.value)}
 placeholder={priceFetching ?"Fetching…" :""}
 className={dollarInputClass}
 />
 </div>
 </div>

 <div>
 <label className="block text-xs font-medium mb-1">Fees at Open <span className="text-muted-foreground font-normal">(optional)</span></label>
 <div className="relative">
 <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground">$</span>
 <input
 type="text" inputMode="decimal"
 value={feesOpen} onChange={(e) => setFeesOpen(e.target.value)}
 className={dollarInputClass}
 />
 </div>
 </div>

 {imported && isCall && position.assignedFromStrikePrice != null && (
 <p className="tp-caption">Linked to the ${fmtUSD(position.assignedFromStrikePrice)} assignment lot{position.shareCostBasis != null ?` · cost basis $${fmtUSD(position.shareCostBasis)}/share` :""}.</p>
 )}
 {imported && isCall && position.assignedFromStrikePrice == null && (
 <>
 {lotChoices.length > 0 && (
 <div>
 <label className="block text-xs font-medium mb-1">Assigned Lot</label>
 <div className="relative">
 <select
 value={selectedLot}
 onChange={(e) => setSelectedLot(e.target.value)}
 className="appearance-none w-full rounded-md border border-border pl-2 pr-6 py-2 text-foreground"
 >
 <option value="">None — shares bought outright</option>
 {lotChoices.map((l) => (
 <option key={lotKey(l)} value={lotKey(l)}>
 ${fmtUSD(l.strikePrice)} put assigned {fmtDate(l.expirationDate)} · {l.contractsRemaining} ct free{l.weightedCostPerShare != null ?` · $${fmtUSD(l.weightedCostPerShare)}/sh` :""}
 </option>
 ))}
 </select>
 <ChevronDown className="pointer-events-none absolute right-1.5 top-1/2 h-3 w-3 -translate-y-1/2 opacity-50" />
 </div>
 </div>
 )}
 {!chosenLot && (
 <div>
 <label className="block text-xs font-medium mb-1">Cost Basis / Share <span className="text-muted-foreground font-normal">(optional)</span></label>
 <div className="relative">
 <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground">$</span>
 <input
 type="text" inputMode="decimal"
 value={shareCostBasis} onChange={(e) => setShareCostBasis(e.target.value)}
 className={dollarInputClass}
 />
 </div>
 {flags?.robinhoodAvgCost != null && (
 <p className="mt-1 tp-caption">Robinhood's average cost: ${fmtUSD(flags.robinhoodAvgCost)}</p>
 )}
 </div>
 )}
 </>
 )}

 {error && <p className="text-down">{error}</p>}

 <div className="flex justify-end gap-2 pt-2">
 <Button variant="secondary" onClick={onClose}>Cancel</Button>
 <Button type="submit" disabled={saving}>{saving ?"Saving…" :"Confirm & Open"}</Button>
 </div>
 </form>
 </Modal>
 );
}

// ── Open Positions Table ───────────────────────────────────────────────────────

interface OpenPositionsTableProps {
 positions: OptionsPosition[];
 draftPositions: OptionsPosition[];
 chainPnlMap: Map<string, number>;
 chainFirstOpenedMap: Map<string, number>;
 chainMaxCapitalAtRiskMap: Map<string, number>;
 onEdit: (p: OptionsPosition) => void;
 onClose: (p: OptionsPosition) => void;
 onConfirm: (p: OptionsPosition) => void;
 onPositionUpdated: () => void;
 // Bulk-confirm imported drafts; resolves to a one-line summary.
 onBulkConfirm?: (ids: string[]) => Promise<string>;
 extraTickers?: string[];
 onPricesUpdated?: (prices: Map<string, number>) => void;
 seedLivePrices?: Map<string, number>;
 /** Tab-bar node the table portals its toolbar into; null until it mounts. */
 tabBarEl?: HTMLDivElement | null;
}

const COL_GROUPS = [
 { key:"details", label:"Details", count: 5 },
 { key:"return", label:"Return", count: 3 },
 { key:"risk", label:"Risk", count: 4 },
 { key:"live", label:"Live", count: 6 },
] as const;
type ColGroupKey = (typeof COL_GROUPS)[number]["key"];

// Which row family a selection holds. Drafts total what a position would earn
// if opened; open positions total what one is actually carrying.
type SelectionKind = "open" | "draft";

function OpenPositionsTable({ positions, draftPositions, chainPnlMap, chainFirstOpenedMap, chainMaxCapitalAtRiskMap, onEdit, onClose, onConfirm, onPositionUpdated, onBulkConfirm, extraTickers, onPricesUpdated, seedLivePrices, tabBarEl }: OpenPositionsTableProps) {
 // Set only on the public share page: prices come from the owner's last
 // refresh (never localStorage or a live quote) and nothing here can write.
 const shared = useSharedOptions();
 const readOnly = shared != null;
 const [expandedGroups, setExpandedGroups] = useState<Set<string>>(new Set());
 const [openColGroups, setOpenColGroups] = useState<Set<ColGroupKey>>(new Set(["live"]));
 const [draftsOpen, setDraftsOpen] = useState(true);
 const [bulkConfirming, setBulkConfirming] = useState(false);
 const [bulkMessage, setBulkMessage] = useState<string | null>(null);
 // Live positions an imported roll draft will close when confirmed.
 const pendingRollByFromId = useMemo(() => {
 const m = new Map<string, OptionsPosition>();
 for (const d of draftPositions) for (const a of stagedRollSources(d) ?? []) m.set(a.positionId, d);
 return m;
 }, [draftPositions]);
 // Click-to-select rows, summed in the floating totals bar. Cleared whenever the
 // visible row set changes so the totals always describe what's on screen.
 // Drafts and open positions total different columns, so a selection holds one
 // kind or the other — clicking across the divide starts a fresh selection.
 const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
 const [selectedKind, setSelectedKind] = useState<SelectionKind>("open");
 // Anchor for shift-click ranges: the last row clicked, and which kind it was.
 // Stored by id rather than index so a re-sort can't point it at another row.
 const anchorRef = useRef<{ kind: SelectionKind; id: string } | null>(null);
 const clearSelection = () => {
 // Drop the anchor too, so the next shift-click can't extend from a row the
 // user has already cleared.
 anchorRef.current = null;
 setSelectedIds((prev) => (prev.size === 0 ? prev : new Set()));
 };
 const onRowClick = (e: React.MouseEvent, id: string, kind: SelectionKind, order: string[]) => {
 const anchor = anchorRef.current;
 anchorRef.current = { kind, id };
 // Crossing the draft/open divide always starts over — the two total
 // different columns, so they can't share a selection.
 if (kind !== selectedKind) {
 setSelectedKind(kind);
 setSelectedIds(new Set([id]));
 return;
 }
 if (e.shiftKey && anchor?.kind === kind) {
 const from = order.indexOf(anchor.id);
 const to = order.indexOf(id);
 if (from !== -1 && to !== -1) {
 // Apply the clicked row's toggled state across the whole range, as the
 // Expenses/Income checkboxes do.
 const selecting = !selectedIds.has(id);
 setSelectedIds((prev) => {
 const next = new Set(prev);
 for (const rid of order.slice(Math.min(from, to), Math.max(from, to) + 1)) {
 if (selecting) next.add(rid); else next.delete(rid);
 }
 return next;
 });
 return;
 }
 }
 setSelectedIds((prev) => {
 const next = new Set(prev);
 if (next.has(id)) next.delete(id); else next.add(id);
 return next;
 });
 };
 // Any change to the underlying rows (a position closed, edited, added) drops
 // the selection rather than leaving stale ids summed into the totals. Adjusted
 // during render (React's documented derived-state pattern) rather than in an
 // effect, so no frame ever paints stale totals.
 const rowSig = [...positions, ...draftPositions].map((p) => p.id).join(",");
 const [lastRowSig, setLastRowSig] = useState(rowSig);
 if (lastRowSig !== rowSig) {
 setLastRowSig(rowSig);
 setSelectedIds(new Set());
 // The anchor isn't cleared here — writing a ref during render isn't allowed.
 // onRowClick validates it against the current order list instead, so a row
 // that has since vanished just falls back to a plain toggle.
 }
 useEffect(() => {
 const onKey = (e: KeyboardEvent) => {
 // Let a focused field (inline premium edit, ticker search) handle its own Escape.
 const t = e.target as HTMLElement | null;
 if (t && (t.tagName ==="INPUT" || t.tagName ==="TEXTAREA" || t.isContentEditable)) return;
 if (e.key ==="Escape") clearSelection();
 };
 document.addEventListener("keydown", onKey);
 return () => document.removeEventListener("keydown", onKey);
 }, []);
 const tableContainerRef = useRef<HTMLDivElement>(null);
 const theadRef = useRef<HTMLTableSectionElement>(null);
 const portalScrollRef = useRef<HTMLDivElement>(null);
 const [stickyRect, setStickyRect] = useState<{ left: number; width: number; colWidths: number[] } | null>(null);
 // Live data: auto-fetched stock prices; editing buffer for the inline prem field
 const [livePrices, setLivePrices] = useState<Map<string, number>>(() => {
 const cache = shared ? (shared.data.prices?.quotes ?? {}) : readLivePriceCache();
 return new Map(Object.entries(cache).map(([t, e]) => [t, e.price]));
 });
 const [livePriceTs, setLivePriceTs] = useState<Map<string, number>>(() => {
 const cache = shared ? (shared.data.prices?.quotes ?? {}) : readLivePriceCache();
 return new Map(Object.entries(cache).map(([t, e]) => [t, e.ts]));
 });
 // Tickers whose most recent fetch attempt failed to return a fresh quote —
 // the displayed price (if any) is a stale cache leftover. Surfaced in the
 // UI rather than silently trusted; see readLivePriceCache above.
 const [stalePriceTickers, setStalePriceTickers] = useState<Set<string>>(new Set());
 const [editingPremId, setEditingPremId] = useState<string | null>(null);
 const [editingPremValue, setEditingPremValue] = useState("");
 // Per-row fetch tracking is retained for the (currently hidden) line-level
 // refresh control; the setter still runs so re-enabling it needs no rewiring.
 const [, setFetchingQuotes] = useState<Set<string>>(new Set());
 const [quoteErrors, setQuoteErrors] = useState<Map<string, string>>(new Map());

 const updateLivePrice = (ticker: string, price: number, ts: number = Date.now()) => {
 setLivePrices((prev) => new Map(prev).set(ticker, price));
 setLivePriceTs((prev) => new Map(prev).set(ticker, ts));
 if (readOnly) return; // never touch the visitor's (possibly the owner's) price cache
 try {
 const cache = readLivePriceCache();
 cache[ticker] = { price, ts };
 localStorage.setItem(LS_LIVE_PRICES_KEY, JSON.stringify(cache));
 } catch { /* ignore unavailable localStorage */ }
 };

 // A ticker's cached price is trustworthy only if it was captured after the
 // most recent market close relevant to it — mirrors optionsPricesAreFresh's
 // logic but per-ticker, so one silently-failed symbol in a batch fetch
 // doesn't hide behind a globally-fresh lastFetchedAt.
 const isTickerPriceFresh = (ticker: string) => {
 const ts = livePriceTs.get(ticker);
 return ts != null && optionsPricesAreFresh(new Date(ts));
 };

 useEffect(() => {
 if (!seedLivePrices?.size) return;
 for (const [ticker, price] of seedLivePrices) updateLivePrice(ticker, price);
 }, [seedLivePrices]);

 // Resolves to the prices just fetched (empty when the batch failed).
 const fetchAllStockPrices = async (): Promise<Map<string, number>> => {
 const uniqueTickers = [...new Set([
 ...[...positions, ...draftPositions].map((p) => p.ticker.symbol),
 ...(extraTickers ?? []),
])];
 if (uniqueTickers.length === 0) return new Map();
 try {
 const results = await getUnderlyingQuotes(uniqueTickers);
 const priceMap = new Map<string, number>();
 const now = Date.now();
 for (const [ticker, data] of Object.entries(results)) {
 updateLivePrice(ticker, data.price, now);
 priceMap.set(ticker, data.price);
 }
 // Anything requested but missing from the response failed to refresh
 // (Tradier dropped/omitted it) — flag it instead of quietly keeping
 // whatever stale value happens to be cached for it.
 const missing = uniqueTickers.filter((t) => !results[t]);
 setStalePriceTickers(new Set(missing));
 onPricesUpdated?.(priceMap);
 return priceMap;
 } catch {
 // Whole batch failed — every requested ticker's cached price (if any) is
 // now of unknown age; flag them all rather than trusting stale values.
 setStalePriceTickers(new Set(uniqueTickers));
 return new Map();
 }
 };

 // Sorted + deduped so the key tracks the set of tickers, not the order the
 // server happened to return the rows in.
 const tickerKey = [...new Set([...positions, ...draftPositions].map((p) => p.ticker.symbol))].sort().join(",");
 useEffect(() => {
 if (readOnly) return;
 const tickers = tickerKey ? tickerKey.split(",") : [];
 if (lastFetchedAt != null && optionsPricesAreFresh(lastFetchedAt) && livePrices.size > 0 && tickers.every(isTickerPriceFresh)) return;
 fetchAllStockPrices();
 // eslint-disable-next-line react-hooks/exhaustive-deps
 }, [tickerKey]);

 // Upcoming earnings per ticker, used to flag expirations that straddle a call.
 const [earningsMap, setEarningsMap] = useState<Record<string, EarningsInfo | null>>({});
 useEffect(() => {
 const symbols = [...new Set([...positions, ...draftPositions].map((p) => p.ticker.symbol))];
 if (symbols.length === 0) return;
 (shared ? getSharedOptionsEarnings(shared.token, localToday()) : getOptionsEarnings(symbols, localToday()))
 .then(setEarningsMap)
 .catch(() => {});
 // eslint-disable-next-line react-hooks/exhaustive-deps
 }, [tickerKey]);

 const isColOpen = (g: ColGroupKey) => openColGroups.has(g);
 const toggleColGroup = (g: ColGroupKey) =>
 setOpenColGroups((prev) => {
 const next = new Set(prev);
 if (next.has(g)) next.delete(g); else next.add(g);
 return next;
 });

 useEffect(() => {
 const NAV_BOTTOM = 72;
 const handleScroll = () => {
 const el = tableContainerRef.current;
 if (!el) return;
 const rect = el.getBoundingClientRect();
 if (rect.top < NAV_BOTTOM && rect.bottom > NAV_BOTTOM) {
 const cells = theadRef.current?.rows[1]?.cells;
 const colWidths = cells ? Array.from(cells).map(c => c.getBoundingClientRect().width) : [];
 setStickyRect({ left: rect.left, width: rect.width, colWidths });
 } else {
 setStickyRect(null);
 }
 };
 window.addEventListener("scroll", handleScroll, { passive: true });
 return () => window.removeEventListener("scroll", handleScroll);
 }, []);

 // Re-measure column widths after the DOM updates when a column group is toggled
 useLayoutEffect(() => {
 setStickyRect(prev => {
 if (!prev) return null;
 const cells = theadRef.current?.rows[1]?.cells;
 const colWidths = cells ? Array.from(cells).map(c => c.getBoundingClientRect().width) : prev.colWidths;
 return { ...prev, colWidths };
 });
 }, [openColGroups]);

 // Resolves true when the position's premium was written. `refetch: false`
 // lets a batch caller reload the list once at the end instead of per row.
 const fetchQuoteForPosition = async (p: OptionsPosition, { refetch = true }: { refetch?: boolean } = {}): Promise<boolean> => {
 if (calcPosition(p).daysLeft < 0) return false; // no chain data for expired options
 const expDate = new Date(p.expirationDate).toISOString().slice(0, 10);
 setFetchingQuotes((prev) => new Set(prev).add(p.id));
 setQuoteErrors((prev) => { const m = new Map(prev); m.delete(p.id); return m; });
 try {
 const quote = await getOptionQuote({
 symbol: p.ticker.symbol,
 type: p.optionType,
 strike: Number(p.strikePrice),
 expiration: expDate,
 });
 const lastPrice = quote.lastPrice;
 if (lastPrice != null) {
 await updateOptionsPosition(p.id, { currentPremiumPerShare: lastPrice, currentDelta: quote.delta ?? null, currentDeltaAsOf: quote.deltaUpdatedAt ?? null });
 if (refetch) onPositionUpdated();
 return true;
 }
 setQuoteErrors((prev) => new Map(prev).set(p.id,"No price available"));
 return false;
 } catch (e) {
 const msg = e instanceof Error ? e.message :"Failed to fetch";
 setQuoteErrors((prev) => new Map(prev).set(p.id, msg));
 return false;
 } finally {
 setFetchingQuotes((prev) => { const s = new Set(prev); s.delete(p.id); return s; });
 }
 };

 const [refreshingAll, setRefreshingAll] = useState(false);
 const [lastFetchedAt, setLastFetchedAt] = useState<Date | null>(() => {
 if (shared) return shared.data.prices ? new Date(shared.data.prices.refreshedAt) : null;
 try {
 const stored = localStorage.getItem(LS_LAST_FETCHED_KEY);
 return stored ? new Date(stored) : null;
 } catch {
 return null;
 }
 });
 const recordFetch = (date: Date) => {
 setLastFetchedAt(date);
 try { localStorage.setItem(LS_LAST_FETCHED_KEY, date.toISOString()); } catch { /* ignore unavailable localStorage */ }
 };
 // One refresh at a time: the auto-fetch effect and the button share this
 // loop, and overlapping runs just multiply the quote calls and writes.
 const refreshInFlight = useRef(false);
 const fetchAllQuotes = async () => {
 if (refreshInFlight.current) return;
 refreshInFlight.current = true;
 setRefreshingAll(true);
 let stockPrices = new Map<string, number>();
 try {
 stockPrices = await fetchAllStockPrices();
 const open = [...positions, ...draftPositions].filter((p) => p.status ==="OPEN" && calcPosition(p).daysLeft >= 0);
 let anyUpdated = false;
 for (let i = 0; i < open.length; i++) {
 if (await fetchQuoteForPosition(open[i], { refetch: false })) anyUpdated = true;
 if (i < open.length - 1) await new Promise((r) => setTimeout(r, 150));
 }
 if (anyUpdated) onPositionUpdated();
 recordFetch(new Date());
 } finally {
 refreshInFlight.current = false;
 setRefreshingAll(false);
 }
 // Publish this refresh for the read-only share page, which shows these
 // prices instead of fetching its own. Best-effort — the owner's page doesn't
 // depend on it.
 saveOptionsPriceSnapshot(Object.fromEntries(stockPrices)).catch(() => {});
 };

 // Auto-fetch on load unless we already captured post-close prices today.
 // If lastFetchedAt is null (no prior fetch) or was before today's 5 PM ET,
 // always fetch — regardless of the current time — so the page always shows prices.
 // Also refetches if any individual ticker's cached price isn't itself fresh,
 // even when the global lastFetchedAt flag looks fine (see isTickerPriceFresh).
 // Manual refreshes bypass this guard entirely.
 const positionIdsKey = [...positions, ...draftPositions].filter((p) => p.status ==="OPEN").map((p) => p.id).sort().join(",");
 useEffect(() => {
 if (readOnly || !positionIdsKey) return;
 const tickers = [...new Set([...positions, ...draftPositions].map((p) => p.ticker.symbol))];
 if (lastFetchedAt != null && optionsPricesAreFresh(lastFetchedAt) && livePrices.size > 0 && tickers.every(isTickerPriceFresh)) {
 // Prices are already current, but a position added since that refresh
 // (an after-hours entry or import) has no quote yet. Fetch just those.
 fetchMissingQuotes();
 return;
 }
 fetchAllQuotes();
 // eslint-disable-next-line react-hooks/exhaustive-deps
 }, [positionIdsKey]);

 // Quotes only for open positions that have never been priced, plus any
 // ticker with no stock price. Skips the full refresh's per-position loop.
 const fetchMissingQuotes = async () => {
 if (refreshInFlight.current) return;
 const unpriced = [...positions, ...draftPositions].filter(
 (p) => p.status ==="OPEN" && p.currentPremiumPerShare == null && calcPosition(p).daysLeft >= 0,
 );
 const unpricedTickers = [...new Set([...positions, ...draftPositions].map((p) => p.ticker.symbol))].filter((t) => !livePrices.has(t));
 if (unpriced.length === 0 && unpricedTickers.length === 0) return;
 refreshInFlight.current = true;
 try {
 if (unpricedTickers.length > 0) {
 try {
 const results = await getUnderlyingQuotes(unpricedTickers);
 const now = Date.now();
 for (const [ticker, data] of Object.entries(results)) updateLivePrice(ticker, data.price, now);
 const missing = unpricedTickers.filter((t) => !results[t]);
 if (missing.length > 0) setStalePriceTickers((prev) => new Set([...prev, ...missing]));
 } catch {
 setStalePriceTickers((prev) => new Set([...prev, ...unpricedTickers]));
 }
 }
 let anyUpdated = false;
 for (let i = 0; i < unpriced.length; i++) {
 if (await fetchQuoteForPosition(unpriced[i], { refetch: false })) anyUpdated = true;
 if (i < unpriced.length - 1) await new Promise((r) => setTimeout(r, 150));
 }
 if (anyUpdated) onPositionUpdated();
 } finally {
 refreshInFlight.current = false;
 }
 };

 if (positions.length === 0 && draftPositions.length === 0) {
 return (
 <div className="text-center py-12 tp-caption">
 {readOnly ?"No open positions." :'No open positions. Click "Open Position" to add one.'}
 </div>
 );
 }

 const toggleGroup = (id: string) => {
 clearSelection(); // expanding/collapsing changes which rows are on screen
 setExpandedGroups((prev) => {
 const next = new Set(prev);
 if (next.has(id)) next.delete(id); else next.add(id);
 return next;
 });
 };

 // Sort drafts: expired first, then expiration asc, ticker asc, strike asc, premium asc
 const sortedDrafts = [...draftPositions].sort((a, b) => {
 const ca = calcPosition({ ...a, openedAt: PAGE_LOAD_TIME });
 const cb = calcPosition({ ...b, openedAt: PAGE_LOAD_TIME });
 const aExpired = ca.daysLeft < 0, bExpired = cb.daysLeft < 0;
 if (aExpired !== bExpired) return aExpired ? -1 : 1;
 const expDiff = a.expirationDate.localeCompare(b.expirationDate);
 if (expDiff !== 0) return expDiff;
 const tickerDiff = a.ticker.symbol.localeCompare(b.ticker.symbol);
 if (tickerDiff !== 0) return tickerDiff;
 const strikeDiff = Number(a.strikePrice) - Number(b.strikePrice);
 if (strikeDiff !== 0) return strikeDiff;
 return Number(a.premiumPerShare) - Number(b.premiumPerShare);
 });

 // Sort: expired first, then expiration asc, ticker asc, strike asc, premium asc
 const sorted = [...positions].sort((a, b) => {
 const ca = calcPosition(a), cb = calcPosition(b);
 const aExpired = ca.daysLeft < 0, bExpired = cb.daysLeft < 0;
 if (aExpired !== bExpired) return aExpired ? -1 : 1;
 const expDiff = a.expirationDate.localeCompare(b.expirationDate);
 if (expDiff !== 0) return expDiff;
 const tickerDiff = a.ticker.symbol.localeCompare(b.ticker.symbol);
 if (tickerDiff !== 0) return tickerDiff;
 const strikeDiff = Number(a.strikePrice) - Number(b.strikePrice);
 if (strikeDiff !== 0) return strikeDiff;
 return Number(a.premiumPerShare) - Number(b.premiumPerShare);
 });

 // Group positions by their groupId (order preserved from sort above).
 // Standalone positions use their own id as key so they stay interleaved with
 // grouped positions rather than all collapsing into a single null bucket that
 // would render before any named-group entries regardless of sort order.
 const grouped = new Map<string, OptionsPosition[]>();
 for (const p of sorted) {
 const key = p.groupId ?? p.id;
 if (!grouped.has(key)) grouped.set(key, []);
 grouped.get(key)!.push(p);
 }

 // Row ids in visual order, per selection kind — the range space for a
 // shift-click. Rows hidden inside a collapsed group aren't listed, so a range
 // spanning one leaves it untouched.
 const visibleOpenIds: string[] = [];
 for (const [gid, grp] of grouped) {
 if (grp.length === 1) visibleOpenIds.push(grp[0].id);
 else if (expandedGroups.has(gid)) for (const p of grp) visibleOpenIds.push(p.id);
 }
 const visibleDraftIds = draftsOpen ? sortedDrafts.map((p) => p.id) : [];

 // Total columns = 4 (position) + each group (expanded=full, collapsed=1) + 1 (actions)
 const totalCols =
 4 +
 COL_GROUPS.reduce((sum, g) => sum + (isColOpen(g.key) ? g.count : 1), 0) +
 1;

 const thClass ="px-2 py-2 text-left font-mono text-10 font-medium tracking-[0.11em] uppercase text-[var(--color-ink-3)] whitespace-nowrap";
 const renderRow = (p: OptionsPosition, isGrouped = false, isDraftRow = false) => {
 const rowKind: SelectionKind = isDraftRow ?"draft" :"open";
 const isSelected = selectedKind === rowKind && selectedIds.has(p.id);
 // For draft rows, substitute page-load time so duration/ann-return calculations
 // are meaningful. An imported draft already carries its broker fill time.
 const isImported = isDraftRow && !!p.externalId;
 const calcP = isDraftRow && !isImported ? { ...p, openedAt: PAGE_LOAD_TIME } : p;
 const c = calcPosition(calcP);
 const isExpired = c.daysLeft < 0;
 const priorPnl = p.groupId ? (chainPnlMap.get(p.groupId) ?? 0) : 0;
 const hasChain = p.groupId != null && priorPnl !== 0;
 const importNotes = isImported ? importNotesFor(p) : [];
 const pendingRollDraft = !isDraftRow ? pendingRollByFromId.get(p.id) ?? null : null;
 // A second line under the row: the roll chain's net, or an imported draft's notes.
 const hasSub = hasChain || importNotes.length > 0;
 const tdClass = hasSub ?"px-2 pt-2 pb-1 text-13 font-mono tabular-nums whitespace-nowrap" :"px-2 py-2 text-13 font-mono tabular-nums whitespace-nowrap";
 const tdNum = hasSub ?"px-2 pt-2 pb-1 tp-numeric whitespace-nowrap" :"px-2 py-2 tp-numeric whitespace-nowrap";
 const tdTextClass = hasSub ?"px-2 pt-2 pb-1 text-13 whitespace-nowrap" :"px-2 py-2 text-13 whitespace-nowrap";
 const chainNet = hasChain ? priorPnl + c.totalPremiumNet : null;

 // Live section
 const isEditingThisPrem = editingPremId === p.id;
 const curPrem = isEditingThisPrem
 ? (editingPremValue !=="" ? parseAmount(editingPremValue) : null)
 : p.currentPremiumPerShare ?? null;
 const stockNow = livePrices.get(p.ticker.symbol) ?? null;
 const livePnl = curPrem != null
 ? (p.premiumPerShare - curPrem) * 100 * p.contracts - (p.feesOpen ?? 0)
 : null;
 const chainLivePnl = hasChain && livePnl != null ? priorPnl + livePnl : null;
 // Shared Live P&L cell body — excluded positions hide the number behind an
 // eye-off icon (its value would otherwise distort the Total Live P&L rollup);
 // the actual amount — plus the roll-chain net, when applicable — lives in the tooltip.
 const livePnlCell = livePnl == null
 ? <span className="text-muted-foreground">—</span>
 : p.excludeFromLivePnl
 ? <InfoTooltip content={
 <div className="leading-relaxed">
 <div>Excludes <span className="font-medium text-foreground">{livePnl >= 0 ?"+" :"−"}${fmtUSD(Math.abs(livePnl))}</span> from Total Live P&L</div>
 {chainLivePnl != null && (
 <div>Net Live P&L: <span className="font-medium text-foreground">{chainLivePnl >= 0 ?"+" :"−"}${fmtUSD(Math.abs(chainLivePnl))}</span></div>
 )}
 </div>
 }>
 <span className="inline-flex items-center text-muted-foreground/50 hover:text-muted-foreground/70 transition-colors">
 <EyeOff className="h-3.5 w-3.5 shrink-0" />
 </span>
 </InfoTooltip>
 : <span className={cn(livePnl >= 0 ?"text-up" :"text-down")}>
 {livePnl >= 0 ?"+" :"−"}${fmtUSD(Math.abs(livePnl))}
 </span>;
 const pctOtmNow = stockNow != null
 ? (p.strikePrice - stockNow) / stockNow * 100
 : null;
 // In-the-money: %OTM > 0 for CSPs (PUT), < 0 for CCs (CALL).
 const isItm = !isExpired && pctOtmNow != null && (p.optionType ==="PUT" ? pctOtmNow > 0 : pctOtmNow < 0);
 const daysInTrade = (Date.now() - new Date(p.openedAt).getTime()) / 86_400_000;
 const curAnnRet = livePnl != null && c.capitalAtRisk > 0 && daysInTrade > 0
 ? (livePnl / c.capitalAtRisk) * (365 / daysInTrade) * 100
 : null;

 // Roll-candidacy metrics for ITM positions. Intrinsic value is the amount by
 // which the option is in the money (CALL: stock − strike; PUT: strike − stock);
 // extrinsic is whatever premium remains above it — the portion that decays and
 // is worth buying back / rolling. A thin extrinsic ratio (or a high delta)
 // signals the option is deep enough that assignment is likely.
 const intrinsicNow = stockNow != null
 ? Math.max(0, p.optionType ==="CALL" ? stockNow - p.strikePrice : p.strikePrice - stockNow)
 : null;
 const extrinsicNow = curPrem != null && intrinsicNow != null ? curPrem - intrinsicNow : null;
 const extrinsicRatio = extrinsicNow != null && curPrem != null && curPrem > 0
 ? (extrinsicNow / curPrem) * 100
 : null;
 const showRollInfo = isItm && extrinsicNow != null;

 // Earnings landing inside the holding period — gap risk the expiry date alone
 // doesn't convey.
 const earnings = earningsMap[p.ticker.symbol.toUpperCase()] ?? null;
 const hasEarningsRisk = earningsBeforeExpiry(earnings, p.expirationDate);

 // Chain-level metrics
 const realBreakeven = hasChain ? c.breakeven - priorPnl / (p.contracts * 100) : null;
 const chainFirstMs = hasChain ? chainFirstOpenedMap.get(p.groupId!) ?? null : null;
 // Max capital at risk across all legs — matches the closed-tab denominator
 // so live ARR doesn't jump when the final leg closes.
 const chainCapitalAtRisk = hasChain
 ? Math.max(chainMaxCapitalAtRiskMap.get(p.groupId!) ?? 0, c.capitalAtRisk)
 : c.capitalAtRisk;
 // Days from original open to now (for live ann. return)
 const chainDaysFromOpenToNow = chainFirstMs != null ? (Date.now() - chainFirstMs) / 86_400_000 : null;
 const chainCurAnnRet =
 chainLivePnl != null && chainCapitalAtRisk > 0 && chainDaysFromOpenToNow != null && chainDaysFromOpenToNow > 0
 ? (chainLivePnl / chainCapitalAtRisk) * (365 / chainDaysFromOpenToNow) * 100
 : null;
 // Days from original open to current leg's expiry (for duration display + ann. return at expiry)
 const chainExpiryMs = new Date(p.openedAt).getTime() + c.durationDays * 86_400_000;
 const chainTotalDaysToExpiry = chainFirstMs != null ? (chainExpiryMs - chainFirstMs) / 86_400_000 : null;
 const chainDaysInTrade = chainTotalDaysToExpiry;
 const chainAnnRetAtExpiry =
 chainNet != null && chainCapitalAtRisk > 0 && chainTotalDaysToExpiry != null && chainTotalDaysToExpiry > 0
 ? (chainNet / chainCapitalAtRisk) * (365 / chainTotalDaysToExpiry) * 100
 : null;

 const ctd ="px-2 pb-2 text-xs font-mono tabular-nums whitespace-nowrap text-muted-foreground";

 // Frozen columns need an opaque fill so scrolling cells don't bleed through.
 // Hover mirrors the row: bg-muted for plain rows, bg-muted-hover for grouped
 // rows (which rest on bg-muted). Tinted rows use the *-solid tokens — opaque
 // composites of the translucent tints over the page base (see index.css),
 // token-derived so they're display-independent.
 // Plain rows are the exception: the resting page surface is gradient-lightened
 // above --color-background (which ≈ --color-muted), so a token fill would erase
 // the hover step. #fbfcfd matches the lightened surface and stays lighter than
 // the bg-muted hover. Near-white, so cross-monitor drift is negligible.
 // Selection outranks the status tints: a selected row reads as selected first,
 // whatever its expiry/ITM state.
 const stickyBg = isSelected ?"bg-row-accent-solid" : isExpired ?"bg-row-warn-solid" : isItm ?"bg-row-down-solid" :"bg-[#fbfcfd]";
 const stickyHover = isSelected ?"group-hover:bg-row-accent-solid-hover" : isExpired ?"group-hover:bg-row-warn-solid-hover" : isItm ?"group-hover:bg-row-down-solid-hover" : isGrouped ?"group-hover:bg-muted-hover" :"group-hover:bg-muted";
 // Frozen cells are z-raised + opaque, so the row's collapsed bottom border
 // gets painted over. Re-draw it on the cell itself (matches the tr's
 // border-b condition: omitted when a roll sub-row follows). Tinted rows use
 // an opaque edge so it can't compound the translucent tint like the
 // scrolling side's collapsed border does — see --color-row-down-edge.
 const bEdge = isItm ?"border-b border-b-row-down-edge" :"border-b border-b-border";
 const stickyTd = (_leftPx: number, extra?: string, textOnly = false) =>
 cn(textOnly ? tdTextClass : tdClass,"sticky z-[2]", !hasSub && bEdge, stickyHover, stickyBg, extra);

 // Row tint classes shared by the primary row and its roll sub-row, so a
 // rolled position highlights as a single unit.
 const rowTint = cn(
 isSelected ?"hover:bg-row-accent-hover" : isExpired ?"hover:bg-row-warn-hover" : isItm ?"hover:bg-row-down-hover" : isGrouped ?"hover:bg-muted-hover" :"hover:bg-muted",
 isGrouped &&"bg-muted",
 isSelected ?"bg-row-accent" : isExpired ?"bg-row-warn" : isItm ?"bg-row-down" :"",
"cursor-pointer"
 );

 const primaryRow = (
 // A draft stays italic when selected but drops the dimming — at 60% opacity
 // the accent tint is too faint to read as selected.
 <tr
 key={p.id}
 onClick={(e) => onRowClick(e, p.id, rowKind, isDraftRow ? visibleDraftIds : visibleOpenIds)}
 // Shift-click would otherwise drag a text selection across the range.
 onMouseDown={(e) => { if (e.shiftKey) e.preventDefault(); }}
 className={cn("group", hasSub ?"" :"border-b border-border", rowTint, isDraftRow &&"italic", isDraftRow && !isSelected &&"opacity-60")}
 >
 {/* ── Group 1: Position (always visible, frozen) ── */}
 <td style={{ left: 0 }} className={stickyTd(0, isGrouped ?"pl-8 pr-2" :"pl-4 pr-2", true)}>
 <div className="flex items-center gap-1.5">
 <span className="font-bold font-mono">{p.ticker.symbol}</span>
 {p.group && <Link className="h-3 w-3 text-muted-foreground shrink-0" />}
 {pendingRollDraft && (
 <Tooltip content={`Roll pending: an imported roll to the $${fmtUSD(pendingRollDraft.strikePrice)} ${fmtDate(pendingRollDraft.expirationDate)} is waiting in Draft Positions`}>
 <Repeat className="h-3 w-3 text-warn shrink-0" />
 </Tooltip>
 )}
 </div>
 </td>
 <td style={{ left: 80 }} className={stickyTd(80, undefined, true)}>
 <span className={cn(
"inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium",
 p.optionType ==="CALL" ?"bg-blue-soft text-blue-deep" :"bg-violet-soft text-violet-deep"
 )}>
 {p.optionType ==="CALL" ?"CC" :"CSP"}
 </span>
 </td>
 <td style={{ left: 140 }} className={stickyTd(140)}>${fmtUSD(p.strikePrice)}</td>
 <td style={{ left: 220 }} className={stickyTd(220,"border-r border-r-border/40", true)}>
 <div className="flex items-center gap-1">
 <span className={cn(hasEarningsRisk &&"text-warn")}>{fmtDate(p.expirationDate)}</span>
 {hasEarningsRisk && (
 <InfoTooltip content={earningsWarningText(earnings!)}>
 <span className="inline-flex items-center p-0.5 text-warn">
 <AlertTriangle className="h-3 w-3" />
 </span>
 </InfoTooltip>
 )}
 </div>
 </td>

 {/* ── Group 2: Trade Details ── */}
 {isColOpen("details") ? (
 <>
 <td className={cn(tdClass,"border-l border-border/50")}>{p.contracts}</td>
 <td className={tdClass}>${fmtUSD(p.premiumPerShare)}</td>
 <td className={tdClass} title={isDraftRow && !isImported ? undefined : fmtDateTimeFull(p.openedAt)}>
 {isDraftRow && !isImported ? (
 <span className="text-muted-foreground italic text-xs">Draft</span>
 ) : isImported ? (
 <span className="inline-flex items-center gap-1.5">
 {fmtDateTimeShort(p.openedAt)}
 <span className="not-italic rounded-full bg-blue-soft px-1.5 py-px font-sans text-10 font-medium text-blue-deep">Imported</span>
 </span>
 ) : fmtDateTimeShort(p.openedAt)}
 </td>
 <td className={tdClass}>{fmt(p.stockPriceAtOpen, 2,"$")}</td>
 <td className={tdClass} title={p.deltaAtOpenCapturedAt != null ?`Captured ${new Date(p.deltaAtOpenCapturedAt).toLocaleString("en-US", { timeZone:"America/New_York", month:"numeric", day:"numeric", year:"2-digit", hour:"numeric", minute:"2-digit" })} ET` : undefined}>
 {p.deltaAtOpen != null ? Number(p.deltaAtOpen).toFixed(3) : <span className="text-muted-foreground">—</span>}
 </td>
 </>
 ) : (
 <td className={cn(tdClass,"border-l border-border/50 text-muted-foreground text-xs")}>
 {p.contracts} @ ${fmtUSD(p.premiumPerShare)}
 </td>
 )}

 {/* ── Group 3: Return ── */}
 {isColOpen("return") ? (
 <>
 <td className={cn(tdClass,"border-l border-border/50")}>${fmtUSD(c.totalPremiumNet)}</td>
 <td className={tdClass}>
 {c.daysLeft < 0 ?"Expired" : c.calDaysLeft === 0 ?"Today" :`${c.calDaysLeft}d`}
 </td>
 <td className={tdClass}>
 {c.annReturnAtExpiry != null
 ? <span className={cn(c.annReturnAtExpiry >= 0 ?"text-up" :"text-down")}>{fmtPct(c.annReturnAtExpiry)}</span>
 :"—"}
 </td>
 </>
 ) : (
 <td className={cn(tdClass,"border-l border-border/50 text-muted-foreground text-xs")}>
 ${fmtUSD(c.totalPremiumNet)}
 <span className="mx-1">·</span>
 {c.daysLeft < 0 ?"Exp" : c.calDaysLeft === 0 ?"Today" :`${c.calDaysLeft}d`}
 </td>
 )}

 {/* ── Group 4: Risk & Structure ── */}
 {isColOpen("risk") ? (
 <>
 <td className={cn(tdClass,"border-l border-border/50")}>{Math.round(c.durationDays)}d</td>
 <td className={tdClass}>{c.capitalAtRisk > 0 ?`$${c.capitalAtRisk.toLocaleString("en-US", { maximumFractionDigits: 0 })}` :"—"}</td>
 <td className={tdClass}>${fmtUSD(c.breakeven)}</td>
 <td className={tdClass}>
 {c.pctOtmAtOpen != null
 ? <span className={cn((p.optionType ==="CALL" ? c.pctOtmAtOpen >= 0 : c.pctOtmAtOpen <= 0) ?"text-up" :"text-down")}>{fmtPct(c.pctOtmAtOpen)}</span>
 :"—"}
 </td>
 </>
 ) : (
 <td className={cn(tdClass,"border-l border-border/50")}>
 {c.pctOtmAtOpen != null
 ? <span className={cn((p.optionType ==="CALL" ? c.pctOtmAtOpen >= 0 : c.pctOtmAtOpen <= 0) ?"text-up" :"text-down")}>{fmtPct(c.pctOtmAtOpen)}</span>
 :"—"}
 </td>
 )}

 {/* ── Group 5: Live ── */}
 {isColOpen("live") ? (
 <>
 <td className={cn(tdClass,"border-l border-border/50")}>
 <div className="flex items-center gap-1">
 {stockNow != null
 ?`$${fmtUSD(stockNow)}`
 : <span className="text-muted-foreground">—</span>}
 {stalePriceTickers.has(p.ticker.symbol) && (
 <InfoTooltip content={stockNow != null
 ?"Latest price fetch failed — showing a stale cached value"
 :"Latest price fetch failed"}>
 <AlertTriangle className="h-3 w-3 text-warn shrink-0" />
 </InfoTooltip>
 )}
 </div>
 </td>
 <td className={tdClass}>
 <div className="flex items-center gap-1">
 {readOnly ? (
 p.currentPremiumPerShare != null
 ? <span>${fmtUSD(p.currentPremiumPerShare)}</span>
 : <span className="text-muted-foreground">—</span>
 ) : isEditingThisPrem ? (
 <input
 type="text"
 inputMode="decimal"
 autoFocus
 value={editingPremValue}
 onClick={(e) => e.stopPropagation()}
 onChange={(e) => setEditingPremValue(e.target.value)}
 onBlur={async () => {
 const val = editingPremValue !=="" ? parseAmount(editingPremValue) : null;
 await updateOptionsPosition(p.id, { currentPremiumPerShare: val });
 setEditingPremId(null);
 onPositionUpdated();
 }}
 onKeyDown={(e) => {
 if (e.key ==="Enter") (e.target as HTMLInputElement).blur();
 if (e.key ==="Escape") { setEditingPremId(null); }
 }}
 className="w-20 rounded border border-primary px-1 py-0.5 focus:outline-none"
 />
 ) : (
 <span
 onClick={(e) => { e.stopPropagation(); setEditingPremId(p.id); setEditingPremValue(p.currentPremiumPerShare?.toString() ??""); }}
 className="cursor-pointer border-b border-dotted border-transparent hover:border-muted-foreground/50"
 title={quoteErrors.get(p.id) ?`Error: ${quoteErrors.get(p.id)}` : undefined}
 >
 {p.currentPremiumPerShare != null
 ? <span className={quoteErrors.get(p.id) ?"text-down" :""}>${fmtUSD(p.currentPremiumPerShare)}</span>
 : <span className="text-muted-foreground">{quoteErrors.get(p.id) ?"err" :"—"}</span>}
 </span>
 )}
 {showRollInfo && (() => {
 const absDelta = p.currentDelta != null ? Math.abs(p.currentDelta) : null;
 const deltaColor = absDelta == null ?"" : absDelta < 0.65 ?"text-up" : absDelta <= 0.8 ?"text-warn" :"text-down";
 let deltaAsOf: string | null = null;
 if (p.currentDeltaAsOf != null) {
 const asOf = new Date(p.currentDeltaAsOf);
 const etDay = (d: Date) => d.toLocaleDateString("en-US", { timeZone:"America/New_York" });
 const sameDay = etDay(asOf) === etDay(new Date());
 const time = asOf.toLocaleString("en-US", { timeZone:"America/New_York", hour:"numeric", minute:"2-digit" });
 const stamp = sameDay ? time :`${asOf.toLocaleString("en-US", { timeZone:"America/New_York", month:"numeric", day:"numeric" })}, ${time}`;
 deltaAsOf =`${stamp} ET (${fmtAgo(asOf.getTime())})`;
 }
 return (
 <InfoTooltip content={
 <div className="leading-relaxed">
 <div>Extrinsic Value: <span className="font-medium text-foreground">${fmtUSD(extrinsicNow!)}</span></div>
 <div>Extrinsic Ratio: <span className={cn("font-medium", extrinsicRatio != null && extrinsicRatio < 20 ?"text-warn" :"text-foreground")}>{extrinsicRatio != null ?`${extrinsicRatio.toFixed(1)}%` :"—"}</span></div>
 <div>Current Delta: {p.currentDelta != null ? <span className={cn("font-medium", deltaColor)}>{Number(p.currentDelta).toFixed(3)}</span> : <span className="text-muted-foreground">—</span>}</div>
 {deltaAsOf != null && (
 <div className="flex items-center gap-1 text-muted-foreground">
 <CornerDownRight className="h-3 w-3 shrink-0" />
 <span>As of {deltaAsOf}</span>
 </div>
 )}
 </div>
 }>
 <span className="inline-flex items-center p-0.5 text-muted-foreground/40 hover:text-warn transition-colors">
 <Info className="h-3 w-3" />
 </span>
 </InfoTooltip>
 );
 })()}
 </div>
 </td>
 <td className={tdClass}>
 {pctOtmNow != null ? (() => {
 const isOtm = p.optionType ==="CALL" ? pctOtmNow >= 0 : pctOtmNow <= 0;
 const deteriorated = isOtm && c.pctOtmAtOpen != null && (
 p.optionType ==="CALL" ? pctOtmNow < c.pctOtmAtOpen : pctOtmNow > c.pctOtmAtOpen
 );
 return <span className={cn(deteriorated ?"text-warn" : isOtm ?"text-up" :"text-down")}>{fmtPct(pctOtmNow)}</span>;
 })() : <span className="text-muted-foreground">—</span>}
 </td>
 <td className={tdClass}>
 {curAnnRet != null
 ? <span className={cn(curAnnRet < 0 ?"text-down" : c.annReturnAtExpiry != null ? (curAnnRet > c.annReturnAtExpiry ?"text-up" :"text-warn") :"text-up")}>{fmtPctLive(curAnnRet)}</span>
 : <span className="text-muted-foreground">—</span>}
 </td>
 <td className={tdNum}>
 {livePnlCell}
 </td>
 <td className={tdNum}>
 {livePnl != null && c.totalPremiumNet !== 0
 ? <span className={cn(livePnl >= 0 ?"text-up" :"text-down")}>
 {fmtPct(livePnl / c.totalPremiumNet * 100)}
 </span>
 : <span className="text-muted-foreground">—</span>}
 </td>
 </>
 ) : (
 <td className={cn(tdNum,"border-l border-border/50")}>
 {livePnlCell}
 </td>
 )}

 {/* ── Actions ── */}
 <td className={tdClass}>
 {!readOnly && (
 <div className="flex items-center gap-1">
 {isDraftRow ? (
 <Tooltip content="Confirm & open position">
 <button onClick={(e) => { e.stopPropagation(); onConfirm(p); }} className="p-1.5 rounded text-muted-foreground/40 hover:text-muted-foreground hover:bg-muted-hover transition-colors">
 <PlayCircle className="h-3.5 w-3.5" />
 </button>
 </Tooltip>
 ) : (
 <Tooltip content="Close position">
 <button onClick={(e) => { e.stopPropagation(); onClose(p); }} className={cn("p-1.5 rounded transition-colors", isExpired ?"text-warn hover:text-warn hover:bg-warn-soft/60" :"text-muted-foreground/40 hover:text-primary hover:bg-primary/10")}>
 <CircleCheck className="h-3.5 w-3.5" />
 </button>
 </Tooltip>
 )}
 <Tooltip content="Edit">
 <button onClick={(e) => { e.stopPropagation(); onEdit(p); }} className="p-1.5 rounded text-muted-foreground/40 hover:text-muted-foreground hover:bg-muted-hover transition-colors">
 <Pencil className="h-3.5 w-3.5" />
 </button>
 </Tooltip>
 </div>
 )}
 </td>
 </tr>
 );

 // Not a click target itself — only primary rows select — but it carries the
 // selection tint so a rolled position highlights as one visual row.
 const chainRow = hasChain ? (
 <tr key={`${p.id}-chain`} className={cn("group","border-b border-border", rowTint,"cursor-default")}>
 {/* Label — frozen */}
 <td style={{ left: 0 }} className={cn(ctd,"sticky z-[2]", bEdge, stickyHover, stickyBg, isGrouped ?"pl-8 pr-2" :"pl-4 pr-2","font-medium text-muted-foreground/60 uppercase tracking-[1px] font-mono text-10")}>roll</td>
 <td style={{ left: 80 }} className={cn(ctd,"sticky z-[2]", bEdge, stickyHover, stickyBg)} />
 <td style={{ left: 140 }} className={cn(ctd,"sticky z-[2]", bEdge, stickyHover, stickyBg)} />
 <td style={{ left: 220 }} className={cn(ctd,"sticky z-[2]", bEdge,"border-r border-r-border/40", stickyHover, stickyBg)} />

 {/* Details group — chain net per-share in Premium column */}
 {isColOpen("details") ? (
 <>
 <td className={cn(ctd,"border-l border-border/50")} />
 <td className={ctd}>
 {chainNet != null &&`$${fmtUSD(chainNet / (p.contracts * 100))} net`}
 </td>
 <td className={ctd} />
 <td className={ctd} />
 <td className={ctd} />
 </>
 ) : (
 <td className={cn(ctd,"border-l border-border/50")}>
 {chainNet != null &&`${p.contracts} @ $${fmtUSD(chainNet / (p.contracts * 100))} net`}
 </td>
 )}

 {/* Return group — chain net total prem + ann. return at expiry */}
 {isColOpen("return") ? (
 <>
 <td className={cn(ctd,"border-l border-border/50")}>
 {chainNet != null && (
 <span className="text-muted-foreground">${fmtUSD(Math.abs(chainNet))}</span>
 )}
 </td>
 <td className={ctd} />
 <td className={ctd}>
 {chainAnnRetAtExpiry != null && (
 <span className={cn(chainAnnRetAtExpiry >= 0 ?"text-up" :"text-down")}>
 {fmtPct(chainAnnRetAtExpiry)}
 </span>
 )}
 </td>
 </>
 ) : (
 <td className={cn(ctd,"border-l border-border/50")}>
 {chainNet != null && (
 <span className="text-muted-foreground">${fmtUSD(Math.abs(chainNet))}</span>
 )}
 </td>
 )}

 {/* Risk group — total duration + real breakeven */}
 {isColOpen("risk") ? (
 <>
 <td className={cn(ctd,"border-l border-border/50")}>
 {chainDaysInTrade != null &&`${Math.round(chainDaysInTrade)}d`}
 </td>
 <td className={ctd} />
 <td className={ctd}>
 {realBreakeven != null && (
 <span>${fmtUSD(realBreakeven)}</span>
 )}
 </td>
 <td className={ctd} />
 </>
 ) : (
 <td className={cn(ctd,"border-l border-border/50")} />
 )}

 {/* Live group — chain ann. ret + chain live P&L */}
 {isColOpen("live") ? (
 <>
 <td className={cn(ctd,"border-l border-border/50")} />
 <td className={ctd} />
 <td className={ctd} />
 <td className={ctd}>
 {chainCurAnnRet != null && (
 <span className={cn(chainCurAnnRet < 0 ?"text-down" : chainAnnRetAtExpiry != null ? (chainCurAnnRet > chainAnnRetAtExpiry ?"text-up" :"text-warn") :"text-up")}>
 {fmtPctLive(chainCurAnnRet)}
 </span>
 )}
 </td>
 <td className={ctd}>
 {chainLivePnl != null && !p.excludeFromLivePnl && (
 <span className={cn("font-medium", chainLivePnl >= 0 ?"text-up" :"text-down")}>
 {chainLivePnl >= 0 ?"+" :"−"}${fmtUSD(Math.abs(chainLivePnl))}
 </span>
 )}
 </td>
 <td className={ctd}>
 {chainLivePnl != null && !p.excludeFromLivePnl && chainNet != null && chainNet !== 0 && (
 <span className={cn("font-medium", chainLivePnl >= 0 ?"text-up" :"text-down")}>
 {fmtPct(chainLivePnl / chainNet * 100)}
 </span>
 )}
 </td>
 </>
 ) : (
 <td className={cn(ctd,"border-l border-border/50")}>
 {chainLivePnl != null && !p.excludeFromLivePnl && (
 <span className={cn("font-medium", chainLivePnl >= 0 ?"text-up" :"text-down")}>
 {chainLivePnl >= 0 ?"+" :"−"}${fmtUSD(Math.abs(chainLivePnl))}
 </span>
 )}
 </td>
 )}

 {/* Actions — empty */}
 <td className={ctd} />
 </tr>
 ) : null;

 // Imported draft notes: the roll's closing leg and any review flags.
 const importRow = !hasChain && importNotes.length > 0 ? (
 <tr key={`${p.id}-import`} className={cn("group border-b border-border", rowTint,"cursor-default italic", !isSelected &&"opacity-60")}>
 <td style={{ left: 0 }} className={cn(ctd,"sticky z-[2] not-italic", bEdge, stickyHover, stickyBg, isGrouped ?"pl-8 pr-2" :"pl-4 pr-2","font-medium text-muted-foreground/60 uppercase tracking-[1px] font-mono text-10")}>
 {isImportedRollDraft(p) ?"roll" :"import"}
 </td>
 <td colSpan={totalCols - 1} className={cn(ctd,"font-sans")}>
 {importNotes.map((n, i) => (
 <span key={i} className={cn(n.tone ==="warn" &&"text-warn")}>
 {i > 0 && <span className="mx-1.5 text-muted-foreground">·</span>}
 {n.text}
 </span>
 ))}
 </td>
 </tr>
 ) : null;

 return <React.Fragment key={p.id}>{primaryRow}{chainRow}{importRow}</React.Fragment>;
 };

 // Summary stats for the footer modules
 let totalLivePnl: number | null = null;
 let totalCurrentPremium: number | null = null;
 let totalPremiumPendingClose = 0; // net premium collected on still-open positions
 let cspITMCapital = 0;
 let ccITMCapital = 0;
 for (const p of positions) {
 totalPremiumPendingClose += calcPosition(p).totalPremiumNet;
 const curPrem = p.currentPremiumPerShare ?? null;
 if (curPrem != null) {
 // Excluded positions still count toward Cost to Close (the factual cost to
 // buy back everything now) but are kept out of the Total Live P&L rollup.
 if (!p.excludeFromLivePnl) {
 const pnl = (p.premiumPerShare - curPrem) * 100 * p.contracts - (p.feesOpen ?? 0);
 totalLivePnl = (totalLivePnl ?? 0) + pnl;
 }
 totalCurrentPremium = (totalCurrentPremium ?? 0) + curPrem * 100 * p.contracts;
 }
 const stockNow = livePrices.get(p.ticker.symbol) ?? null;
 if (stockNow != null) {
 const isItm = p.optionType === "PUT" ? stockNow < p.strikePrice : stockNow > p.strikePrice;
 if (isItm) {
 const car = calcPosition(p).capitalAtRisk;
 if (p.optionType === "PUT") cspITMCapital += car;
 else ccITMCapital += car;
 }
 }
 }
 const hasCARData = positions.some((p) => livePrices.has(p.ticker.symbol));

 // Totals for the floating selection bar. Rolled legs contribute their own
 // values only — the chain rollups live on the roll sub-row, not here.
 // Excluded-from-rollup positions DO count: selecting one is an explicit ask.
 // A draft selection answers a different question — what opening these would
 // tie up and collect — so it totals only capital and the live premium.
 const selection = (() => {
 const pool = selectedKind ==="draft" ? draftPositions : positions;
 const rows = pool.filter((p) => selectedIds.has(p.id));
 if (rows.length === 0) return null;
 let capitalAtRisk = 0;
 // Net cash if every selected leg is assigned at its strike: called-away
 // shares bring the strike in, assigned puts pay it out.
 let assignCash = 0;
 let totalPremium = 0;
 let curPremTotal: number | null = null;
 let livePnl: number | null = null;
 let unpriced = 0;
 for (const p of rows) {
 const c = calcPosition(p);
 capitalAtRisk += c.capitalAtRisk;
 const strikeCash = p.strikePrice * 100 * p.contracts;
 assignCash += p.optionType ==="CALL" ? strikeCash : -strikeCash;
 totalPremium += c.totalPremiumNet;
 const curPrem = p.currentPremiumPerShare ?? null;
 if (curPrem == null) { unpriced++; continue; }
 curPremTotal = (curPremTotal ?? 0) + curPrem * 100 * p.contracts;
 livePnl = (livePnl ?? 0) + ((p.premiumPerShare - curPrem) * 100 * p.contracts - (p.feesOpen ?? 0));
 }
 const totals: SelectionTotal[] = selectedKind ==="draft"
 ? [
 { label:"Capital @ Risk", value: capitalAtRisk },
 { label:"If Assigned", value: assignCash, tone:"signed" },
 { label:"Total Cur Prem", value: curPremTotal },
 ]
 : [
 { label:"Capital @ Risk", value: capitalAtRisk },
 { label:"If Assigned", value: assignCash, tone:"signed" },
 { label:"Total Prem", value: totalPremium },
 { label:"Cost to Close", value: curPremTotal },
 { label:"Live P&L", value: livePnl, tone:"signed" },
 ];
 return { count: rows.length, totals, unpriced };
 })();

 return (
 <>
 {selection && (
 <SelectionTotalsBar
 count={selection.count}
 topClassName="top-[140px]"
 totals={selection.totals}
 note={selection.unpriced > 0 ?`${selection.unpriced} unpriced` : undefined}
 onClear={clearSelection}
 />
 )}
 {tabBarEl && createPortal(
 <div className="ml-auto flex items-center gap-2 py-1.5">
 <span className="tp-caption">
 {lastFetchedAt != null ? (
 <>
 {"Prices as of "}
 {lastFetchedAt.toLocaleDateString("en-US", { month: "numeric", day: "numeric", year: "2-digit", timeZone: "America/New_York" })}
 {" "}
 {lastFetchedAt.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: "America/New_York" })}
 {" ET via Tradier"}
 </>
 ) : (
 "Prices via Tradier"
 )}
 </span>
 {!readOnly && (
 <button
 onClick={fetchAllQuotes}
 disabled={refreshingAll}
 className="flex items-center gap-1.5 text-xs text-primary hover:text-primary/80 disabled:opacity-50 transition-colors"
 >
 <RefreshCw className={cn("h-3 w-3", refreshingAll && "animate-spin")} />
 Refresh all premiums
 </button>
 )}
 </div>,
 tabBarEl
 )}
 <div ref={tableContainerRef} className="overflow-x-auto" onScroll={(e) => { if (portalScrollRef.current) portalScrollRef.current.scrollLeft = e.currentTarget.scrollLeft; }}>
 <table className="w-full text-left border-collapse min-w-[700px]">
 <colgroup>
 <col style={{ width:'80px', minWidth:'80px' }} />{/* Ticker — sticky */}
 <col style={{ width:'60px', minWidth:'60px' }} />{/* Type — sticky */}
 <col style={{ width:'80px', minWidth:'80px' }} />{/* Strike — sticky */}
 <col style={{ width:'80px', minWidth:'80px' }} />{/* Expiration — sticky */}
 </colgroup>
 <thead ref={theadRef}>
 {/* ── Row 1: group headers ── */}
 <tr>
 {/* Position — always visible, no toggle */}
 <th colSpan={4} style={{ left: 0 }} className="sticky z-[3] bg-[#fbfcfd] px-3 pt-2 pb-1" />
 {/* Collapsible groups */}
 {COL_GROUPS.map(({ key, label, count }) => (
 <th
 key={key}
 colSpan={isColOpen(key) ? count : 1}
 onClick={() => toggleColGroup(key)}
 className={cn(
"px-3 pt-2 pb-1 text-left font-mono text-10 font-medium tracking-[0.11em] uppercase cursor-pointer select-none transition-colors",
"border-l border-border/50",
 isColOpen(key)
 ?"text-muted-foreground/70 hover:text-muted-foreground"
 :"text-muted-foreground/50 hover:text-muted-foreground/80"
 )}
 >
 <div className="flex items-center gap-1">
 {label}
 {isColOpen(key)
 ? <ChevronUp className="h-3 w-3 shrink-0" />
 : <ChevronDown className="h-3 w-3 shrink-0" />}
 </div>
 </th>
 ))}
 <th className="pt-2 pb-1" />
 </tr>
 {/* ── Row 2: column headers ── */}
 <tr className="border-b border-border">
 <th style={{ left: 0 }} className={cn(thClass,"sticky z-[3] bg-[#fbfcfd] pl-4 pr-2")}>Ticker</th>
 <th style={{ left: 80 }} className={cn(thClass,"sticky z-[3] bg-[#fbfcfd]")}>Type</th>
 <th style={{ left: 140 }} className={cn(thClass,"sticky z-[3] bg-[#fbfcfd]")}>Strike</th>
 <th style={{ left: 220 }} className={cn(thClass,"sticky z-[3] bg-[#fbfcfd] border-r border-border/50")}>Exp</th>
 {isColOpen("details") ? (
 <>
 <th className={cn(thClass,"border-l border-border/50")}>Contracts</th>
 <th className={thClass}>Premium</th>
 <th className={thClass}>Opened</th>
 <th className={thClass}>Stock @ Open</th>
 <th className={thClass}>Delta @ Open</th>
 </>
 ) : (
 <th className={cn(thClass,"border-l border-border/50 text-muted-foreground/40")}>Contracts</th>
 )}
 {isColOpen("return") ? (
 <>
 <th className={cn(thClass,"border-l border-border/50")}>Total Prem</th>
 <th className={thClass}>Days Left</th>
 <th className={thClass}>Ann. Return</th>
 </>
 ) : (
 <th className={cn(thClass,"border-l border-border/50 text-muted-foreground/40")}>Total Prem</th>
 )}
 {isColOpen("risk") ? (
 <>
 <th className={cn(thClass,"border-l border-border/50")}>Duration</th>
 <th className={thClass}>Capital @ Risk</th>
 <th className={thClass}>Breakeven</th>
 <th className={thClass}>% to Strike</th>
 </>
 ) : (
 <th className={cn(thClass,"border-l border-border/50 text-muted-foreground/40")}>% to Strike</th>
 )}
 {isColOpen("live") ? (
 <>
 <th className={cn(thClass,"border-l border-border/50")}>Stock Now</th>
 <th className={thClass}>Cur. Prem</th>
 <th className={thClass}>% OTM</th>
 <th className={thClass}>Ann. Return</th>
 <th className={thClass}>Live P&L</th>
 <th className={thClass}>% Gain</th>
 </>
 ) : (
 <th className={cn(thClass,"border-l border-border/50 text-muted-foreground/40")}>Live P&L</th>
 )}
 <th className={thClass} />
 </tr>
 </thead>
 <tbody>
 {/* ── Draft section ── */}
 {sortedDrafts.length > 0 && (
 <tr className="group bg-muted border-y border-border cursor-pointer hover:bg-muted select-none" onClick={() => { clearSelection(); setDraftsOpen((v) => !v); }}>
 <td colSpan={4} className="py-1.5 pl-4 sticky left-0 z-[2] bg-muted group-hover:bg-muted">
 <div className="flex items-center gap-1.5">
 <SectionLabel as="span" className="text-foreground">Draft Positions</SectionLabel>
 {draftsOpen ? <ChevronUp className="h-3 w-3 text-muted-foreground shrink-0" /> : <ChevronDown className="h-3 w-3 text-muted-foreground shrink-0" />}
 </div>
 </td>
 <td colSpan={totalCols - 4} className="py-1.5 pr-4 text-right">
 {(() => {
 // Bulk confirm: the selected imported drafts, else every clean one.
 const selectedImported = selectedKind ==="draft" ? sortedDrafts.filter((p) => selectedIds.has(p.id) && isImportedDraft(p)) : [];
 const clean = sortedDrafts.filter(isCleanImportedDraft);
 const target = selectedImported.length > 0 ? selectedImported : clean;
 const label = selectedImported.length > 0 ?`Confirm ${target.length} selected` :`Confirm ${target.length} imported`;
 return (
 <span className="inline-flex items-center gap-3">
 {bulkMessage && <span className="tp-caption font-normal">{bulkMessage}</span>}
 {!readOnly && onBulkConfirm && target.length > 0 && (
 <button
 type="button"
 disabled={bulkConfirming}
 onClick={async (e) => {
 e.stopPropagation();
 setBulkConfirming(true);
 try { setBulkMessage(await onBulkConfirm(target.map((p) => p.id))); clearSelection(); }
 catch (err) { setBulkMessage(err instanceof Error ? err.message :"Confirm failed"); }
 finally { setBulkConfirming(false); }
 }}
 className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:text-primary/80 disabled:opacity-50 transition-colors"
 >
 <PlayCircle className="h-3 w-3" />
 {bulkConfirming ?"Confirming…" : label}
 </button>
 )}
 <span className="tp-caption font-normal">Not included in totals · click <PlayCircle className="inline h-3 w-3 mb-0.5" /> to confirm &amp; open</span>
 </span>
 );
 })()}
 </td>
 </tr>
 )}
 {draftsOpen && sortedDrafts.map((p) => renderRow(p, false, true))}

 {/* ── Open section header (only when both sections are non-empty) ── */}
 {sortedDrafts.length > 0 && sorted.length > 0 && (
 <tr className="bg-muted border-y border-border">
 <td colSpan={4} className="py-1.5 pl-4 sticky left-0 z-[2] bg-muted">
 <SectionLabel as="span" className="text-foreground">Open Positions</SectionLabel>
 </td>
 <td colSpan={totalCols - 4} />
 </tr>
 )}

 {/* ── Open positions ── */}
 {Array.from(grouped.entries()).map(([gid, grpPositions]) => {
 // Single position (standalone or sole open leg of a chain): render inline
 if (grpPositions.length === 1) {
 return renderRow(grpPositions[0]);
 }
 // Multiple open positions in the same group: collapsible group header
 const group = grpPositions[0].group;
 const groupLabel = group?.label ?? null;
 const isExpanded = expandedGroups.has(gid);
 return [
 <tr
 key={`group-${gid}`}
 className="border-b border-border bg-muted cursor-pointer hover:bg-muted-hover"
 onClick={() => toggleGroup(gid)}
 >
 <td colSpan={totalCols} className="px-3 py-1.5">
 <div className="flex items-center gap-2 font-medium">
 {isExpanded ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
 <Link className="h-3.5 w-3.5 text-muted-foreground" />
 {groupLabel ?? grpPositions[0].ticker.symbol}
 <span className="text-muted-foreground font-normal">· {grpPositions.length} positions</span>
 </div>
 </td>
 </tr>,
 ...(isExpanded ? grpPositions.map((p) => renderRow(p, true)) : []),
];
 })}
 </tbody>
 </table>
 </div>
 <div className="grid grid-cols-4 gap-3 mt-4">
 {/* Capital at Risk of Assignment */}
 <div className="flex flex-col gap-0.5 rounded-lg border border-border px-4 py-4">
 <span className="tp-eyebrow">Capital at Risk of Assignment</span>
 {hasCARData ? (
 cspITMCapital === 0 && ccITMCapital === 0 ? (
 <span className="tp-numeric font-medium text-up">$0.00</span>
 ) : (
 <div className="flex items-center gap-3">
 {cspITMCapital > 0 && (
 <span className="tp-numeric">
 <span className="tp-caption mr-1">CSP</span>
 <span className="font-medium text-down">−${fmtUSD(cspITMCapital)}</span>
 </span>
 )}
 {ccITMCapital > 0 && (
 <span className="tp-numeric">
 <span className="tp-caption mr-1">CC</span>
 <span className="font-medium text-up">+${fmtUSD(ccITMCapital)}</span>
 </span>
 )}
 </div>
 )
 ) : (
 <span className="tp-numeric text-muted-foreground">—</span>
 )}
 </div>
 {/* Premium Collected (Pending Close) — net credit on still-open positions */}
 <div className="flex flex-col gap-0.5 rounded-lg border border-border px-4 py-4">
 <span className="tp-eyebrow">Premium Collected (Pending Close)</span>
 <span className={cn("tp-numeric font-medium", totalPremiumPendingClose >= 0 ? "text-up" : "text-down")}>
 {totalPremiumPendingClose >= 0 ? "+" : "−"}${fmtUSD(Math.abs(totalPremiumPendingClose))}
 </span>
 </div>
 {/* Cost to Close — current cost to buy-to-close all open positions (a debit) */}
 <div className="flex flex-col gap-0.5 rounded-lg border border-border px-4 py-4">
 <span className="tp-eyebrow">Cost to Close</span>
 {totalCurrentPremium != null ? (
 <span className="tp-numeric font-medium text-down">−${fmtUSD(totalCurrentPremium)}</span>
 ) : (
 <span className="tp-numeric text-muted-foreground">—</span>
 )}
 </div>
 {/* Total Live P&L */}
 <div className="flex flex-col gap-0.5 rounded-lg border border-border px-4 py-4">
 <span className="tp-eyebrow">Total Live P&L</span>
 {totalLivePnl != null ? (
 <span className={cn("tp-numeric font-medium", totalLivePnl >= 0 ? "text-up" : "text-down")}>
 {totalLivePnl >= 0 ? "+" : "−"}${fmtUSD(Math.abs(totalLivePnl))}
 </span>
 ) : (
 <span className="tp-numeric text-muted-foreground">—</span>
 )}
 </div>
 </div>

 {/* Sticky column-header portal — shown when the thead has scrolled above the nav */}
 {stickyRect && createPortal(
 <div style={{ position:"fixed", top: 72, left: stickyRect.left, width: stickyRect.width, zIndex: 45 }}>
 <div ref={portalScrollRef} className="bg-background overflow-x-auto" style={{ scrollbarWidth:"none" }}>
 <table className="w-full text-left border-collapse" style={{ tableLayout:"fixed" }}>
 <colgroup>
 {stickyRect.colWidths.map((w, i) => <col key={i} style={{ width:`${w}px` }} />)}
 </colgroup>
 <thead>
 <tr>
 <th colSpan={4} style={{ left: 0 }} className="sticky z-[3] bg-[#fbfcfd] px-3 pt-2 pb-1" />
 {COL_GROUPS.map(({ key, label, count }) => (
 <th
 key={key}
 colSpan={isColOpen(key) ? count : 1}
 onClick={() => toggleColGroup(key)}
 className={cn(
"px-3 pt-2 pb-1 text-left font-mono text-10 font-medium tracking-[0.11em] uppercase cursor-pointer select-none transition-colors",
"border-l border-border/50",
 isColOpen(key)
 ?"text-muted-foreground/70 hover:text-muted-foreground"
 :"text-muted-foreground/50 hover:text-muted-foreground/80"
 )}
 >
 <div className="flex items-center gap-1">
 {label}
 {isColOpen(key)
 ? <ChevronUp className="h-3 w-3 shrink-0" />
 : <ChevronDown className="h-3 w-3 shrink-0" />}
 </div>
 </th>
 ))}
 <th className="pt-2 pb-1" />
 </tr>
 <tr className="border-b border-border">
 <th style={{ left: 0 }} className={cn(thClass,"sticky z-[3] bg-[#fbfcfd] pl-4 pr-2")}>Ticker</th>
 <th style={{ left: 80 }} className={cn(thClass,"sticky z-[3] bg-[#fbfcfd]")}>Type</th>
 <th style={{ left: 140 }} className={cn(thClass,"sticky z-[3] bg-[#fbfcfd]")}>Strike</th>
 <th style={{ left: 220 }} className={cn(thClass,"sticky z-[3] bg-[#fbfcfd] border-r border-border/50")}>Exp</th>
 {isColOpen("details") ? (
 <>
 <th className={cn(thClass,"border-l border-border/50")}>Contracts</th>
 <th className={thClass}>Premium</th>
 <th className={thClass}>Opened</th>
 <th className={thClass}>Stock @ Open</th>
 <th className={thClass}>Delta @ Open</th>
 </>
 ) : (
 <th className={cn(thClass,"border-l border-border/50 text-muted-foreground/40")}>Contracts</th>
 )}
 {isColOpen("return") ? (
 <>
 <th className={cn(thClass,"border-l border-border/50")}>Total Prem</th>
 <th className={thClass}>Days Left</th>
 <th className={thClass}>Ann. Return</th>
 </>
 ) : (
 <th className={cn(thClass,"border-l border-border/50 text-muted-foreground/40")}>Total Prem</th>
 )}
 {isColOpen("risk") ? (
 <>
 <th className={cn(thClass,"border-l border-border/50")}>Duration</th>
 <th className={thClass}>Capital @ Risk</th>
 <th className={thClass}>Breakeven</th>
 <th className={thClass}>% to Strike</th>
 </>
 ) : (
 <th className={cn(thClass,"border-l border-border/50 text-muted-foreground/40")}>% to Strike</th>
 )}
 {isColOpen("live") ? (
 <>
 <th className={cn(thClass,"border-l border-border/50")}>Stock Now</th>
 <th className={thClass}>Cur. Prem</th>
 <th className={thClass}>% OTM</th>
 <th className={thClass}>Ann. Return</th>
 <th className={thClass}>Live P&L</th>
 <th className={thClass}>% Gain</th>
 </>
 ) : (
 <th className={cn(thClass,"border-l border-border/50 text-muted-foreground/40")}>Live P&L</th>
 )}
 <th className={thClass} />
 </tr>
 </thead>
 </table>
 </div>
 </div>,
 document.body
 )}
 </>
 );
}

// ── Closed Positions Table ─────────────────────────────────────────────────────

interface ClosedPositionsTableProps {
 positions: OptionsPosition[];
 openChainGroupIds: Set<string>;
 // splitGroupIds that still have an open remainder — deleting a leg in one of
 // these returns its contracts to that open position (undo-the-split).
 openSplitGroupIds: Set<string>;
 onEdit: (p: OptionsPosition) => void;
 onDelete: (p: OptionsPosition) => void;
 /** Tab-bar node the table portals its toolbar into; null until it mounts. */
 tabBarEl?: HTMLDivElement | null;
}

const CLOSED_COL_GROUPS = [
 { key:"dates", label:"Dates", count: 3 },
 { key:"pnl", label:"P&L", count: 4 },
] as const;
type ClosedColGroupKey = (typeof CLOSED_COL_GROUPS)[number]["key"];

function ClosedPositionsTable({ positions, openChainGroupIds, openSplitGroupIds, onEdit, onDelete, tabBarEl }: ClosedPositionsTableProps) {
 const readOnly = useSharedOptions() != null;
 const [confirmDelete, setConfirmDelete] = useState<OptionsPosition | null>(null);
 const [openColGroups, setOpenColGroups] = useState<Set<ClosedColGroupKey>>(new Set(["pnl"]));
 const [tickerSearchQuery, setTickerSearchQuery] = useState(""); // raw input value
 const [appliedTickerSearch, setAppliedTickerSearch] = useState(""); // committed on Enter
 // Click-to-select rows, summed in the floating totals bar. Cleared whenever the
 // visible row set changes so the total always describes what's on screen.
 const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
 // Anchor for shift-click ranges. Ranges stay inside one week: each week has its
 // own header and subtotal, so spanning them is rarely the intent — and the
 // week's own row list is the range space.
 const anchorRef = useRef<{ week: string; id: string } | null>(null);
 const clearSelection = () => {
 // Drop the anchor too, so the next shift-click can't extend from a row the
 // user has already cleared.
 anchorRef.current = null;
 setSelectedIds((prev) => (prev.size === 0 ? prev : new Set()));
 };
 const onRowClick = (e: React.MouseEvent, id: string, week: string, order: string[]) => {
 const anchor = anchorRef.current;
 anchorRef.current = { week, id };
 if (e.shiftKey && anchor?.week === week) {
 const from = order.indexOf(anchor.id);
 const to = order.indexOf(id);
 if (from !== -1 && to !== -1) {
 // Apply the clicked row's toggled state across the whole range, as the
 // Expenses/Income checkboxes do.
 const selecting = !selectedIds.has(id);
 setSelectedIds((prev) => {
 const next = new Set(prev);
 for (const rid of order.slice(Math.min(from, to), Math.max(from, to) + 1)) {
 if (selecting) next.add(rid); else next.delete(rid);
 }
 return next;
 });
 return;
 }
 }
 setSelectedIds((prev) => {
 const next = new Set(prev);
 if (next.has(id)) next.delete(id); else next.add(id);
 return next;
 });
 };
 const tableContainerRef = useRef<HTMLDivElement>(null);
 const theadRef = useRef<HTMLTableSectionElement>(null);
 const portalScrollRef = useRef<HTMLDivElement>(null);
 const [stickyRect, setStickyRect] = useState<{ left: number; width: number; colWidths: number[] } | null>(null);

 // Collapse every week except the most recent one (by close/expiration date) by default.
 const [collapsedWeeks, setCollapsedWeeks] = useState<Set<string>>(() => {
 const weekKeys = new Set<string>();
 for (const p of positions) {
 const closeDateStr = p.closedAt ? p.closedAt.split("T")[0] : p.expirationDate.split("T")[0];
 const d = new Date(closeDateStr +"T00:00:00Z");
 const dow = d.getUTCDay();
 const monday = new Date(d);
 monday.setUTCDate(d.getUTCDate() - (dow === 0 ? 6 : dow - 1));
 weekKeys.add(monday.toISOString().slice(0, 10));
 }
 const mostRecentWeek = [...weekKeys].sort().at(-1);
 const collapsed = new Set<string>();
 for (const key of weekKeys) {
 if (key !== mostRecentWeek) collapsed.add(key);
 }
 return collapsed;
 });
 const toggleWeek = (key: string) => {
 clearSelection(); // collapsing/expanding changes which rows are on screen
 setCollapsedWeeks((prev) => {
 const next = new Set(prev);
 if (next.has(key)) next.delete(key); else next.add(key);
 return next;
 });
 };

 // Applying/clearing the ticker filter, or any change to the underlying rows
 // (a close edited, a leg deleted), drops the selection. Adjusted during render
 // (React's documented derived-state pattern) rather than in an effect, so no
 // frame ever paints stale totals.
 const rowSig =`${appliedTickerSearch}|${positions.map((p) => p.id).join(",")}`;
 const [lastRowSig, setLastRowSig] = useState(rowSig);
 if (lastRowSig !== rowSig) {
 setLastRowSig(rowSig);
 setSelectedIds(new Set());
 // The anchor isn't cleared here — writing a ref during render isn't allowed.
 // onRowClick validates it against the current order list instead, so a row
 // that has since vanished just falls back to a plain toggle.
 }
 useEffect(() => {
 const onKey = (e: KeyboardEvent) => {
 // Let a focused field (inline premium edit, ticker search) handle its own Escape.
 const t = e.target as HTMLElement | null;
 if (t && (t.tagName ==="INPUT" || t.tagName ==="TEXTAREA" || t.isContentEditable)) return;
 if (e.key ==="Escape") clearSelection();
 };
 document.addEventListener("keydown", onKey);
 return () => document.removeEventListener("keydown", onKey);
 }, []);

 const isColOpen = (g: ClosedColGroupKey) => openColGroups.has(g);
 const toggleColGroup = (g: ClosedColGroupKey) =>
 setOpenColGroups((prev) => {
 const next = new Set(prev);
 if (next.has(g)) next.delete(g); else next.add(g);
 return next;
 });

 useEffect(() => {
 const NAV_BOTTOM = 72;
 const handleScroll = () => {
 const el = tableContainerRef.current;
 if (!el) return;
 const rect = el.getBoundingClientRect();
 if (rect.top < NAV_BOTTOM && rect.bottom > NAV_BOTTOM) {
 const cells = theadRef.current?.rows[1]?.cells;
 const colWidths = cells ? Array.from(cells).map(c => c.getBoundingClientRect().width) : [];
 setStickyRect({ left: rect.left, width: rect.width, colWidths });
 } else {
 setStickyRect(null);
 }
 };
 window.addEventListener("scroll", handleScroll, { passive: true });
 return () => window.removeEventListener("scroll", handleScroll);
 }, []);

 // Re-measure column widths after the DOM updates when a column group is toggled
 useLayoutEffect(() => {
 setStickyRect(prev => {
 if (!prev) return null;
 const cells = theadRef.current?.rows[1]?.cells;
 const colWidths = cells ? Array.from(cells).map(c => c.getBoundingClientRect().width) : prev.colWidths;
 return { ...prev, colWidths };
 });
 }, [openColGroups]);

 if (positions.length === 0) {
 return (
 <div className="text-center py-12 tp-caption">
 No closed positions yet.
 </div>
 );
 }

 // Effective close timestamp: real closedAt, else expiration at 4 pm ET (market close).
 const getCloseMs = (p: OptionsPosition): number => {
 if (p.closedAt) return new Date(p.closedAt).getTime();
 const [ey, em, ed] = p.expirationDate.split("T")[0].split("-").map(Number);
 return _etToUTC(ey, em, ed, 16);
 };

 const sorted = [...positions].sort((a, b) => {
 const closeDiff = getCloseMs(a) - getCloseMs(b);
 if (closeDiff !== 0) return closeDiff;
 const tickerDiff = a.ticker.symbol.localeCompare(b.ticker.symbol);
 if (tickerDiff !== 0) return tickerDiff;
 const expDiff = a.expirationDate.localeCompare(b.expirationDate);
 if (expDiff !== 0) return expDiff;
 const strikeDiff = Number(a.strikePrice) - Number(b.strikePrice);
 if (strikeDiff !== 0) return strikeDiff;
 return Number(a.premiumPerShare) - Number(b.premiumPerShare);
 });

 // Ticker search: when active, every week group renders fully expanded
 // (ignoring collapsedWeeks) showing only the rows matching the ticker.
 const tickerQuery = appliedTickerSearch.trim().toLowerCase();
 const searchActive = tickerQuery.length > 0;
 const filteredSorted = searchActive
 ? sorted.filter((p) => p.ticker.symbol.toLowerCase().includes(tickerQuery))
 : sorted;

 const outcomeLabel: Record<string, string> = {
 EXPIRED_WORTHLESS:"Expired Worthless",
 CLOSED_EARLY:"Closed Early",
 ROLLED:"Rolled",
 ASSIGNED:"Assigned",
 };

 // ── Pre-compute fully-closed chain summaries ─────────────────────────────────
 // Each groupId whose every leg is closed becomes one summary row, rendered at
 // the bottom of the week in which the final leg closed.
 // Build chain summaries for fully-closed chains only (all legs closed).
 // Keyed by the ID of the final leg so we know where to render the row inline.
 interface ChainSummary {
 legs: OptionsPosition[];
 chainPnl: number;
 chainCapitalAtRisk: number;
 totalFees: number;
 firstOpenMs: number;
 lastCloseMs: number;
 chainDaysInTrade: number;
 chainAnnReturn: number | null;
 }

 const chainLegsMap = new Map<string, OptionsPosition[]>();
 for (const p of sorted) {
 if (!p.groupId) continue;
 const arr = chainLegsMap.get(p.groupId) ?? [];
 arr.push(p);
 chainLegsMap.set(p.groupId, arr);
 }

 // Map from final-leg position ID → chain summary
 const chainSummaryByFinalLegId = new Map<string, ChainSummary>();
 for (const [groupId, legs] of chainLegsMap) {
 if (openChainGroupIds.has(groupId)) continue; // skip chains that still have open legs
 const sortedLegs = [...legs].sort((a, b) =>
 a.sequenceInGroup != null && b.sequenceInGroup != null
 ? a.sequenceInGroup - b.sequenceInGroup
 : new Date(a.openedAt).getTime() - new Date(b.openedAt).getTime()
 );
 const firstLeg = sortedLegs[0];
 const finalLeg = sortedLegs[sortedLegs.length - 1];
 const chainPnl = sortedLegs.reduce((s, p) => s + (calcPosition(p).pnl ?? 0), 0);
 const chainCapitalAtRisk = Math.max(...sortedLegs.map((p) => calcPosition(p).capitalAtRisk));
 const totalFees = sortedLegs.reduce((s, p) => s + calcPosition(p).totalFees, 0);
 const firstOpenMs = new Date(firstLeg.openedAt).getTime();
 const lastCloseMs = Math.max(...sortedLegs.map(getCloseMs));
 const chainDaysInTrade = (lastCloseMs - firstOpenMs) / 86_400_000;
 const chainAnnReturn =
 chainCapitalAtRisk > 0 && chainDaysInTrade > 0
 ? (chainPnl / chainCapitalAtRisk) * (365 / chainDaysInTrade) * 100
 : null;
 chainSummaryByFinalLegId.set(finalLeg.id, {
 legs: sortedLegs,
 chainPnl,
 chainCapitalAtRisk,
 totalFees,
 firstOpenMs,
 lastCloseMs,
 chainDaysInTrade,
 chainAnnReturn,
 });
 }

 const thClass ="px-2 py-2 text-left font-mono text-10 font-medium tracking-[0.11em] uppercase text-[var(--color-ink-3)] whitespace-nowrap";
 const tdClass ="px-2 py-2 text-13 font-mono tabular-nums whitespace-nowrap";
 const tdClassChained ="px-2 pt-2 pb-1 text-13 font-mono tabular-nums whitespace-nowrap";
 const tdNumClass ="px-2 py-2 tp-numeric whitespace-nowrap";
 const tdNumChained ="px-2 pt-2 pb-1 tp-numeric whitespace-nowrap";

 // Selection total for the floating bar. A rolled chain's final leg contributes
 // its own P&L only — the chain rollup belongs to the roll sub-row.
 const selection = (() => {
 const rows = positions.filter((p) => selectedIds.has(p.id));
 if (rows.length === 0) return null;
 let pnl: number | null = null;
 let unpriced = 0;
 for (const p of rows) {
 const rowPnl = calcPosition(p).pnl;
 if (rowPnl == null) { unpriced++; continue; }
 pnl = (pnl ?? 0) + rowPnl;
 }
 return { count: rows.length, pnl, unpriced };
 })();

 return (
 <>
 {selection && (
 <SelectionTotalsBar
 count={selection.count}
 topClassName="top-[140px]"
 totals={[{ label:"P/L", value: selection.pnl, tone:"signed" }]}
 note={selection.unpriced > 0 ?`${selection.unpriced} without a P/L` : undefined}
 onClear={clearSelection}
 />
 )}
 {tabBarEl && createPortal(
 <div className="ml-auto flex items-center gap-2 py-1.5">
 <div className="relative">
 <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
 <input
 type="text"
 value={tickerSearchQuery}
 onChange={(e) => { setTickerSearchQuery(e.target.value); if (!e.target.value.trim()) setAppliedTickerSearch(""); }}
 onKeyDown={(e) => {
 if (e.key ==="Enter") setAppliedTickerSearch(tickerSearchQuery);
 if (e.key ==="Escape") { setTickerSearchQuery(""); setAppliedTickerSearch(""); }
 }}
 placeholder="Search ticker..."
 className="h-9 w-44 rounded-md border border-border bg-background pl-8 pr-3 focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary"
 />
 </div>
 </div>,
 tabBarEl
 )}
 <div ref={tableContainerRef} className="overflow-x-auto" onScroll={(e) => { if (portalScrollRef.current) portalScrollRef.current.scrollLeft = e.currentTarget.scrollLeft; }}>
 <table className="w-full text-left border-collapse min-w-[700px]">
 <colgroup>
 <col style={{ width:'80px', minWidth:'80px' }} />{/* Ticker — sticky */}
 <col style={{ width:'72px', minWidth:'72px' }} />{/* Type — sticky */}
 <col style={{ width:'80px', minWidth:'80px' }} />{/* Strike — sticky */}
 <col style={{ width:'80px', minWidth:'80px' }} />{/* Expiration — sticky */}
 <col style={{ width:'72px', minWidth:'72px' }} />{/* Contracts — sticky */}
 </colgroup>
 <thead ref={theadRef}>
 {/* ── Row 1: group headers ── */}
 <tr>
 {/* Position + Contracts — always, no toggle */}
 <th colSpan={5} style={{ left: 0 }} className="sticky z-[3] bg-[#fbfcfd] px-3 pt-2 pb-1" />
 {/* Collapsible groups */}
 {CLOSED_COL_GROUPS.map(({ key, label, count }) => (
 <th
 key={key}
 colSpan={isColOpen(key) ? count : 1}
 onClick={() => toggleColGroup(key)}
 className={cn(
"px-3 pt-2 pb-1 text-left font-mono text-10 font-medium tracking-[0.11em] uppercase cursor-pointer select-none transition-colors",
"border-l border-border/50",
 isColOpen(key)
 ?"text-muted-foreground/70 hover:text-muted-foreground"
 :"text-muted-foreground/50 hover:text-muted-foreground/80"
 )}
 >
 <div className="flex items-center gap-1">
 {label}
 {isColOpen(key) ? <ChevronUp className="h-3 w-3 shrink-0" /> : <ChevronDown className="h-3 w-3 shrink-0" />}
 </div>
 </th>
 ))}
 {/* Ann. Return, Outcome, Actions — always */}
 <th colSpan={3} className="pt-2 pb-1" />
 </tr>
 {/* ── Row 2: column headers ── */}
 <tr className="border-b border-border">
 <th style={{ left: 0 }} className={cn(thClass,"sticky z-[3] bg-[#fbfcfd] pl-4 pr-2")}>Ticker</th>
 <th style={{ left: 80 }} className={cn(thClass,"sticky z-[3] bg-[#fbfcfd]")}>Type</th>
 <th style={{ left: 152 }} className={cn(thClass,"sticky z-[3] bg-[#fbfcfd]")}>Strike</th>
 <th style={{ left: 232 }} className={cn(thClass,"sticky z-[3] bg-[#fbfcfd]")}>Exp</th>
 <th style={{ left: 312 }} className={cn(thClass,"sticky z-[3] bg-[#fbfcfd] border-r border-border/50")}>Contracts</th>
 {/* Dates group */}
 {isColOpen("dates") ? (
 <>
 <th className={cn(thClass,"border-l border-border/50")}>Opened</th>
 <th className={thClass}>Closed</th>
 <th className={thClass}>Days in Trade</th>
 </>
 ) : (
 <th className={cn(thClass,"border-l border-border/50 text-muted-foreground/40")}>Days in Trade</th>
 )}
 {/* P&L group */}
 {isColOpen("pnl") ? (
 <>
 <th className={cn(thClass,"border-l border-border/50")}>Open Prem</th>
 <th className={thClass}>Close Prem</th>
 <th className={thClass}>Total Fees</th>
 <th className={thClass}>P/L</th>
 </>
 ) : (
 <th className={cn(thClass,"border-l border-border/50 text-muted-foreground/40")}>P/L</th>
 )}
 <th className={thClass}>Ann. Return</th>
 <th className={thClass}>Outcome</th>
 <th className={thClass} />
 </tr>
 </thead>
 <tbody>
 {(() => {
 // Group sorted rows by close week (keyed by Monday of that week).
 // Use closedAt when present; fall back to expirationDate for expired-worthless positions.
 const weekGroups: Array<{ monday: string; label: string; positions: typeof sorted }> = [];
 for (const p of filteredSorted) {
 const closeDateStr = p.closedAt ? p.closedAt.split("T")[0] : p.expirationDate.split("T")[0];
 const expDay = new Date(closeDateStr +"T00:00:00Z");
 const dow = expDay.getUTCDay(); // 0=Sun … 6=Sat
 const monday = new Date(expDay);
 monday.setUTCDate(expDay.getUTCDate() - (dow === 0 ? 6 : dow - 1));
 const friday = new Date(monday);
 friday.setUTCDate(monday.getUTCDate() + 4);
 const key = monday.toISOString().slice(0, 10);
 const monLabel = monday.toLocaleDateString("en-US", { month:"short", day:"numeric", timeZone:"UTC" });
 const crossesMonth = friday.getUTCMonth() !== monday.getUTCMonth();
 const friLabel = friday.toLocaleDateString("en-US", crossesMonth ? { month:"short", day:"numeric", timeZone:"UTC" } : { day:"numeric", timeZone:"UTC" });
 const year = friday.getUTCFullYear();
 const label =`${monLabel} – ${friLabel}, ${year}`;
 const existing = weekGroups.find((g) => g.monday === key);
 if (existing) existing.positions.push(p);
 else weekGroups.push({ monday: key, label, positions: [p] });
 }

 if (searchActive && weekGroups.length === 0) {
 return [
 <tr key="no-search-results">
 <td colSpan={20} className="text-center py-12 tp-caption">
 No closed positions match "{appliedTickerSearch.trim()}".
 </td>
 </tr>,
 ];
 }

 return weekGroups.flatMap(({ monday, label, positions }) => {
 const isCollapsed = searchActive ? false : collapsedWeeks.has(monday);
 const weekPnl = positions.reduce((sum, p) => sum + (calcPosition(p).pnl ?? 0), 0);
 // Range space for a shift-click: this week's rows, in the order shown.
 const weekRowIds = positions.map((p) => p.id);
 return [
 <tr
 key={`week-${label}`}
 className={cn("group border-y border-border select-none", searchActive ?"" :"cursor-pointer hover:bg-muted")}
 onClick={() => { if (!searchActive) toggleWeek(monday); }}
 >
 <td colSpan={5} className={cn("py-1.5 pl-4 sticky left-0 z-[2]", searchActive ?"" :"group-hover:bg-muted")}>
 <div className="flex items-center gap-1.5">
 <SectionLabel as="span" className="text-foreground">{label}</SectionLabel>
 {!searchActive && (isCollapsed ? <ChevronDown className="h-3 w-3 text-muted-foreground shrink-0" /> : <ChevronUp className="h-3 w-3 text-muted-foreground shrink-0" />)}
 </div>
 </td>
 <td colSpan={15} className="py-1.5 pr-4 text-right">
 <StatValue className={cn("text-xs font-semibold", weekPnl >= 0 ?"text-up" :"text-down")}>
 {weekPnl >= 0 ?"+" :"−"}${Math.abs(weekPnl).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
 </StatValue>
 </td>
 </tr>,
 ...(isCollapsed ? [] : positions.map((p) => {
 const c = calcPosition(p);
 const ctd ="px-2 pb-2 text-xs font-mono tabular-nums whitespace-nowrap text-muted-foreground";
 const cs = chainSummaryByFinalLegId.get(p.id);
 const td = cs ? tdClassChained : tdClass;
 const tdNum = cs ? tdNumChained : tdNumClass;
 const tdText = cs ?"px-2 pt-2 pb-1 text-13 whitespace-nowrap" :"px-2 py-2 text-13 whitespace-nowrap";
 const isSelected = selectedIds.has(p.id);
 // Frozen cells can't take the translucent tint (scrolling content would bleed
 // through), so they use the opaque -solid equivalents — see index.css §07.
 const stickyFill = isSelected
 ?"bg-row-accent-solid group-hover:bg-row-accent-solid-hover"
 :"bg-[#fbfcfd] group-hover:bg-muted";
 // Shared by the row and its roll sub-row, so a chain highlights as one unit.
 const rowTint = isSelected ?"bg-row-accent hover:bg-row-accent-hover" :"hover:bg-muted";

 const positionRow = (
 <tr
 key={p.id}
 onClick={(e) => onRowClick(e, p.id, monday, weekRowIds)}
 // Shift-click would otherwise drag a text selection across the range.
 onMouseDown={(e) => { if (e.shiftKey) e.preventDefault(); }}
 className={cn("group cursor-pointer", rowTint, cs ?"" :"border-b border-border")}
 >
 {/* Position + Contracts — frozen */}
 <td style={{ left: 0 }} className={cn(tdText,"sticky z-[2]", stickyFill,"pl-4 pr-2")}>
 <div className="flex items-center gap-1.5">
 <span className="font-bold font-mono">{p.ticker.symbol}</span>
 {p.groupId && <Link className="h-3 w-3 text-muted-foreground shrink-0" />}
 </div>
 </td>
 <td style={{ left: 80 }} className={cn(tdText,"sticky z-[2]", stickyFill)}>
 <span className={cn(
"inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium",
 p.optionType ==="CALL" ?"bg-blue-soft text-blue-deep" :"bg-violet-soft text-violet-deep"
 )}>
 {p.optionType ==="CALL" ?"CC" :"CSP"}
 </span>
 </td>
 <td style={{ left: 152 }} className={cn(td,"sticky z-[2]", stickyFill)}>${fmtUSD(p.strikePrice)}</td>
 <td style={{ left: 232 }} className={cn(tdText,"sticky z-[2]", stickyFill)}>{fmtDate(p.expirationDate)}</td>
 <td style={{ left: 312 }} className={cn(td,"sticky z-[2]", stickyFill,"border-r border-border/50")}>{p.contracts}</td>
 {/* Dates group */}
 {isColOpen("dates") ? (
 <>
 <td className={cn(td,"border-l border-border/50")} title={fmtDateTimeFull(p.openedAt)}>{fmtDateTimeShort(p.openedAt)}</td>
 <td className={td} title={(() => {
 if (p.closedAt) return fmtDateTimeFull(p.closedAt);
 const [ey, em, ed] = p.expirationDate.split("T")[0].split("-").map(Number);
 return fmtDateTimeFull(new Date(_etToUTC(ey, em, ed, 16)).toISOString());
 })()}>{p.closedAt ? fmtDateTimeShort(p.closedAt) : fmtDate(p.expirationDate)}</td>
 <td className={td}>{c.daysInTrade != null ?`${Math.round(c.daysInTrade)}d` :"—"}</td>
 </>
 ) : (
 <td className={cn(td,"border-l border-border/50")}>
 {c.daysInTrade != null ?`${Math.round(c.daysInTrade)}d` :"—"}
 </td>
 )}
 {/* P&L group */}
 {isColOpen("pnl") ? (
 <>
 <td className={cn(td,"border-l border-border/50")}>${fmtUSD(p.premiumPerShare)}</td>
 <td className={td}>
 {p.outcome ==="EXPIRED_WORTHLESS" || p.outcome ==="ASSIGNED" ?"—" : fmt(p.closePremiumPerShare, 2,"$")}
 </td>
 <td className={td}>${fmtUSD(c.totalFees)}</td>
 <td className={tdNum}>
 {c.pnl != null ? (
 <span className={cn(c.pnl >= 0 ?"text-up" :"text-down")}>
 {c.pnl >= 0 ?"+" :"−"}${fmtUSD(Math.abs(c.pnl))}
 </span>
 ) :"—"}
 </td>
 </>
 ) : (
 <td className={cn(tdNum,"border-l border-border/50")}>
 {c.pnl != null ? (
 <span className={cn(c.pnl >= 0 ?"text-up" :"text-down")}>
 {c.pnl >= 0 ?"+" :"−"}${fmtUSD(Math.abs(c.pnl))}
 </span>
 ) :"—"}
 </td>
 )}
 {/* Always-visible trailing columns */}
 <td className={td}>
 {c.closedAnnReturn != null ? (
 <span className={cn(c.closedAnnReturn >= 0 ?"text-up" :"text-down")}>
 {fmtPct(c.closedAnnReturn)}
 </span>
 ) :"—"}
 </td>
 <td className={tdText}>
 <span className={cn(
"inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium",
 p.outcome ==="EXPIRED_WORTHLESS" ?"bg-up-soft text-up-deep" :
 p.outcome ==="ASSIGNED" ?"bg-warn-soft text-warn-deep" :
 p.outcome ==="ROLLED" ?"bg-blue-soft text-blue-deep" :
"bg-secondary text-muted-foreground"
 )}>
 {p.outcome ? outcomeLabel[p.outcome] :"—"}
 </span>
 </td>
 <td className={td}>
 {!readOnly && (
 <div className="flex items-center gap-1">
 <Tooltip content="Edit close details">
 <button
 onClick={(e) => { e.stopPropagation(); onEdit(p); }}
 className="p-1.5 rounded text-muted-foreground/40 hover:text-muted-foreground hover:bg-muted-hover transition-colors"
 >
 <Pencil className="h-3.5 w-3.5" />
 </button>
 </Tooltip>
 <Tooltip content="Delete">
 <button
 onClick={(e) => { e.stopPropagation(); setConfirmDelete(p); }}
 className="p-1.5 rounded text-muted-foreground/40 hover:text-down hover:bg-down-soft transition-colors"
 >
 <Trash2 className="h-3.5 w-3.5" />
 </button>
 </Tooltip>
 </div>
 )}
 </td>
 </tr>
 );

 // Not a click target itself — only primary rows select — but it carries the
 // selection tint so a rolled position highlights as one visual row.
 const chainRow = cs ? (
 <tr key={`${p.id}-chain`} className={cn("group border-b border-border", rowTint)}>
 {/* Label — frozen */}
 <td style={{ left: 0 }} className={cn(ctd,"sticky z-[2]", stickyFill,"pl-4 pr-2 font-medium text-muted-foreground/60 uppercase tracking-[1px] font-mono text-10")}>roll</td>
 <td style={{ left: 80 }} className={cn(ctd,"sticky z-[2]", stickyFill)} />
 <td style={{ left: 152 }} className={cn(ctd,"sticky z-[2]", stickyFill)} />
 <td style={{ left: 232 }} className={cn(ctd,"sticky z-[2]", stickyFill)} />
 <td style={{ left: 312 }} className={cn(ctd,"sticky z-[2]", stickyFill,"border-r border-border/50")} />
 {/* Dates group */}
 {isColOpen("dates") ? (
 <>
 <td className={cn(ctd,"border-l border-border/50")}>
 {fmtDateTimeShort(cs.legs[0].openedAt)}
 </td>
 <td className={ctd}>
 {new Date(cs.lastCloseMs).toLocaleDateString("en-US", { month:"numeric", day:"numeric", year:"2-digit" })}
 </td>
 <td className={ctd}>{Math.round(cs.chainDaysInTrade)}d</td>
 </>
 ) : (
 <td className={cn(ctd,"border-l border-border/50")}>{Math.round(cs.chainDaysInTrade)}d</td>
 )}
 {/* P&L group */}
 {isColOpen("pnl") ? (
 <>
 <td className={cn(ctd,"border-l border-border/50")} />
 <td className={ctd} />
 <td className={ctd}>${fmtUSD(cs.totalFees)}</td>
 <td className={ctd}>
 <span className={cn("font-medium", cs.chainPnl >= 0 ?"text-up" :"text-down")}>
 {cs.chainPnl >= 0 ?"+" :"−"}${fmtUSD(Math.abs(cs.chainPnl))}
 </span>
 </td>
 </>
 ) : (
 <td className={cn(ctd,"border-l border-border/50")}>
 <span className={cn("font-medium", cs.chainPnl >= 0 ?"text-up" :"text-down")}>
 {cs.chainPnl >= 0 ?"+" :"−"}${fmtUSD(Math.abs(cs.chainPnl))}
 </span>
 </td>
 )}
 {/* Ann. Return */}
 <td className={ctd}>
 {cs.chainAnnReturn != null ? (
 <span className={cn(cs.chainAnnReturn >= 0 ?"text-up" :"text-down")}>
 {fmtPct(cs.chainAnnReturn)}
 </span>
 ) :"—"}
 </td>
 {/* Outcome — empty; P&L + Ann. Return already convey the result */}
 <td className={ctd} />
 {/* Actions — empty */}
 <td className={ctd} />
 </tr>
 ) : null;

 return <React.Fragment key={p.id}>{positionRow}{chainRow}</React.Fragment>;
 }))];

 });
 })()}
 </tbody>
 </table>
 </div>
 {/* Sticky column-header portal — shown when the thead has scrolled above the nav */}
 {stickyRect && createPortal(
 <div style={{ position:"fixed", top: 72, left: stickyRect.left, width: stickyRect.width, zIndex: 45 }}>
 <div ref={portalScrollRef} className="bg-background overflow-x-auto" style={{ scrollbarWidth:"none" }}>
 <table className="w-full text-left border-collapse" style={{ tableLayout:"fixed" }}>
 <colgroup>
 {stickyRect.colWidths.map((w, i) => <col key={i} style={{ width:`${w}px` }} />)}
 </colgroup>
 <thead>
 <tr>
 <th colSpan={5} style={{ left: 0 }} className="sticky z-[3] bg-[#fbfcfd] px-3 pt-2 pb-1" />
 {CLOSED_COL_GROUPS.map(({ key, label, count }) => (
 <th
 key={key}
 colSpan={isColOpen(key) ? count : 1}
 onClick={() => toggleColGroup(key)}
 className={cn(
"px-3 pt-2 pb-1 text-left font-mono text-10 font-medium tracking-[0.11em] uppercase cursor-pointer select-none transition-colors",
"border-l border-border/50",
 isColOpen(key)
 ?"text-muted-foreground/70 hover:text-muted-foreground"
 :"text-muted-foreground/50 hover:text-muted-foreground/80"
 )}
 >
 <div className="flex items-center gap-1">
 {label}
 {isColOpen(key) ? <ChevronUp className="h-3 w-3 shrink-0" /> : <ChevronDown className="h-3 w-3 shrink-0" />}
 </div>
 </th>
 ))}
 <th colSpan={3} className="pt-2 pb-1" />
 </tr>
 <tr className="border-b border-border">
 <th style={{ left: 0 }} className={cn(thClass,"sticky z-[3] bg-[#fbfcfd] pl-4 pr-2")}>Ticker</th>
 <th style={{ left: 80 }} className={cn(thClass,"sticky z-[3] bg-[#fbfcfd]")}>Type</th>
 <th style={{ left: 152 }} className={cn(thClass,"sticky z-[3] bg-[#fbfcfd]")}>Strike</th>
 <th style={{ left: 232 }} className={cn(thClass,"sticky z-[3] bg-[#fbfcfd]")}>Exp</th>
 <th style={{ left: 312 }} className={cn(thClass,"sticky z-[3] bg-[#fbfcfd] border-r border-border/50")}>Contracts</th>
 {isColOpen("dates") ? (
 <>
 <th className={cn(thClass,"border-l border-border/50")}>Opened</th>
 <th className={thClass}>Closed</th>
 <th className={thClass}>Days in Trade</th>
 </>
 ) : (
 <th className={cn(thClass,"border-l border-border/50 text-muted-foreground/40")}>Days in Trade</th>
 )}
 {isColOpen("pnl") ? (
 <>
 <th className={cn(thClass,"border-l border-border/50")}>Open Prem</th>
 <th className={thClass}>Close Prem</th>
 <th className={thClass}>Total Fees</th>
 <th className={thClass}>P/L</th>
 </>
 ) : (
 <th className={cn(thClass,"border-l border-border/50 text-muted-foreground/40")}>P/L</th>
 )}
 <th className={thClass}>Ann. Return</th>
 <th className={thClass}>Outcome</th>
 <th className={thClass} />
 </tr>
 </thead>
 </table>
 </div>
 </div>,
 document.body
 )}

 {confirmDelete && createPortal((() => {
 // "Undo split" applies to a split-off leg whose still-open sibling remains
 // (splitGroupId present in the open set). Two shapes: a standalone split leg
 // (no groupId), or the terminal leg of a spun-off clone chain (has a chain
 // summary). Intermediate rolled clone legs fall through to a plain delete.
 const isUndo = confirmDelete.splitGroupId != null
 && openSplitGroupIds.has(confirmDelete.splitGroupId)
 && (confirmDelete.groupId == null || chainSummaryByFinalLegId.has(confirmDelete.id));
 const n = confirmDelete.contractsAssigned ?? confirmDelete.contracts;
 return (
 <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4">
 <div className="w-full max-w-sm rounded-lg bg-background text-foreground p-6 shadow-xl">
 <h3 className="tp-panel-title">{isUndo ?"Undo this partial close?" :"Delete position?"}</h3>
 <p className="mt-2 text-muted-foreground">
 {isUndo
 ?`This will return ${n} contract${n !== 1 ?"s" :""} to the open ${confirmDelete.ticker.symbol} $${confirmDelete.strikePrice} ${confirmDelete.optionType} position and remove the associated income and pending records. This cannot be undone.`
 :`Delete ${confirmDelete.ticker.symbol} $${confirmDelete.strikePrice} ${confirmDelete.optionType}? This cannot be undone.`}
 </p>
 <div className="mt-4 flex justify-end gap-2">
 <Button variant="secondary" onClick={() => setConfirmDelete(null)}>Cancel</Button>
 <Button variant="destructive" onClick={() => { onDelete(confirmDelete); setConfirmDelete(null); }}>{isUndo ?"Undo Split" :"Delete"}</Button>
 </div>
 </div>
 </div>
 );
 })(),
 document.body
 )}
 </>
 );
}

// ── Performance Charts ─────────────────────────────────────────────────────────

function getWeekStart(date: Date): Date {
 const d = new Date(date);
 d.setHours(0, 0, 0, 0);
 const day = d.getDay();
 d.setDate(d.getDate() - (day === 0 ? 6 : day - 1)); // back to Monday
 return d;
}

// Label a week by its Friday: M/D (e.g."5/8")
function weekFridayLabel(mondayMs: number): string {
 const fri = new Date(mondayMs + 4 * 86_400_000);
 return`${fri.getMonth() + 1}/${fri.getDate()}`;
}

// First of the month, local midnight — the monthly analogue of getWeekStart.
// A fixed-ms stride doesn't work for months (28-31 days), so monthly window
// math below steps via addMonths() — and weeks via addWeeks(), for the reason
// given there.
function getMonthStart(date: Date): Date {
 const d = new Date(date);
 d.setHours(0, 0, 0, 0);
 d.setDate(1);
 return d;
}

function addMonths(ms: number, n: number): number {
 const d = new Date(ms);
 d.setMonth(d.getMonth() + n);
 return d.getTime();
}

// Step by calendar weeks, landing on local midnight every time. A fixed 7×24h
// stride does not: the week containing a DST switch is 167 or 169 hours long, so
// after one the stride sits an hour off midnight (Sunday 23:00 after fall-back)
// and stops matching the getWeekStart() keys the premium maps are bucketed by.
function addWeeks(ms: number, n: number): number {
 const d = new Date(ms);
 d.setDate(d.getDate() + 7 * n);
 return d.getTime();
}

// Local YYYY-MM-DD of a week's Friday. The basis in effect that day sets the
// week's target, so an adjustment dated Mon–Fri lifts the week it falls in, and
// a weekend one (no session left to deploy it) starts with the following week.
function weekFridayDateStr(mondayMs: number): string {
 const fri = new Date(mondayMs);
 fri.setDate(fri.getDate() + 4);
 return fri.toLocaleDateString("en-CA");
}

// Label a month abbreviation + 2-digit year (e.g."Jul '26") — a 12-month
// window routinely crosses a year boundary, unlike the 15-week bar window.
function monthLabel(monthStartMs: number): string {
 const d = new Date(monthStartMs);
 const month = d.toLocaleDateString("en-US", { month:"short" });
 const year = String(d.getFullYear()).slice(2);
 return`${month} '${year}`;
}

// SVG path for a rect with per-corner radii (tl/tr/br/bl = top-left/top-right/bottom-right/bottom-left)
function barPath(x: number, y: number, w: number, h: number, tl: number, tr: number, br: number, bl: number) {
 return`M${x + tl},${y} H${x + w - tr} Q${x + w},${y} ${x + w},${y + tr} V${y + h - br} Q${x + w},${y + h} ${x + w - br},${y + h} H${x + bl} Q${x},${y + h} ${x},${y + h - bl} V${y + tl} Q${x},${y} ${x + tl},${y} Z`;
}

// Absorption priority for a negative premium segment: same type/other status
// first, then other type/other status, then other type/same status.
const ABSORB_ORDER: Record<string, string[]> = {
 premiumCC: ["pendingCC", "pendingCSP", "premiumCSP"],
 premiumCSP: ["pendingCSP", "pendingCC", "premiumCC"],
 pendingCC: ["premiumCC", "premiumCSP", "pendingCSP"],
 pendingCSP: ["premiumCSP", "premiumCC", "pendingCC"],
};

// Net any negative segment against the positive segments (in priority order) so
// the stacked bar never overlaps. Only an overall-negative week leaves a
// remainder (barNeg ≤ 0) to render below the axis; the rest are heights ≥ 0.
function netWeekBars(raw: { premiumCSP: number; premiumCC: number; pendingCSP: number; pendingCC: number }) {
 const v: Record<string, number> = { ...raw };
 let neg = 0;
 for (const cat of ["premiumCSP", "premiumCC", "pendingCSP", "pendingCC"]) {
 if (v[cat] >= 0) continue;
 let deficit = -v[cat];
 v[cat] = 0;
 for (const absorber of ABSORB_ORDER[cat]) {
 if (deficit <= 0) break;
 const take = Math.min(Math.max(v[absorber], 0), deficit);
 v[absorber] -= take;
 deficit -= take;
 }
 neg -= deficit;
 }
 return { barCSP: v.premiumCSP, barCC: v.premiumCC, barPendCSP: v.pendingCSP, barPendCC: v.pendingCC, barNeg: neg };
}

// Pads a [min, max] pair outward by 5% so a fixed-domain chart doesn't clip its
// extremes against the plot edges. The side that doesn't cross zero stays
// anchored at zero, so bars and the cumulative line keep a real baseline.
const padDomain = (min: number, max: number): [number, number] => {
 const lo = Math.min(0, min);
 const hi = Math.max(0, max);
 const pad = (hi - lo) * 0.05;
 if (pad === 0) return [0, 1];
 return [lo < 0 ? lo - pad : 0, hi > 0 ? hi + pad : 0];
};

// Like padDomain, but snaps the domain outward to a round step and returns the
// matching ticks, so every gridline lands on a whole value ($1k, $2k, …) instead
// of wherever the padding put the domain edges. The step is the smallest
// 1/2/5×10ⁿ — never under $1k unless the whole range is — that fits the range
// in ≤ maxIntervals; zero is always a tick. Rounding outward is the headroom.
const snapDomain = (min: number, max: number, maxIntervals = 7): { domain: [number, number]; ticks: number[] } => {
 const lo = Math.min(0, min);
 const hi = Math.max(0, max);
 if (hi - lo === 0) return { domain: [0, 1000], ticks: [0, 1000] };
 const floorStep = hi - lo >= 1000 ? 1000 : 0;
 const mag = 10 ** Math.floor(Math.log10((hi - lo) / maxIntervals));
 let step = mag * 100;
 for (const m of [1, 2, 5, 10, 20, 50]) {
 const s = m * mag;
 if (s >= floorStep && Math.ceil(hi / s) - Math.floor(lo / s) <= maxIntervals) {
 step = s;
 break;
 }
 }
 const start = Math.floor(lo / step);
 const end = Math.ceil(hi / step);
 const ticks: number[] = [];
 for (let i = start; i <= end; i++) ticks.push(i * step);
 return { domain: [start * step, end * step], ticks };
};

// Prev/next pager for the sliding chart windows. offset counts periods back
// from the most recent window, so "older" increments and "newer" decrements.
// Renders nothing when the whole series already fits in one window.
function ChartPager({ offset, maxOffset, onChange, unit }: {
 offset: number;
 maxOffset: number;
 onChange: (next: number) => void;
 unit: string;
}) {
 if (maxOffset === 0) return null;
 const btn ="rounded p-1 text-ink-3 transition-colors hover:bg-muted-hover hover:text-ink disabled:opacity-30 disabled:hover:bg-transparent disabled:hover:text-ink-3";
 return (
 <div className="flex items-center gap-0.5">
 <button
 type="button"
 aria-label={`Earlier ${unit}`}
 disabled={offset >= maxOffset}
 onClick={() => onChange(Math.min(maxOffset, offset + 1))}
 className={btn}
 >
 <ChevronLeft className="h-3.5 w-3.5" />
 </button>
 <button
 type="button"
 aria-label={`Later ${unit}`}
 disabled={offset <= 0}
 onClick={() => onChange(Math.max(0, offset - 1))}
 className={btn}
 >
 <ChevronRight className="h-3.5 w-3.5" />
 </button>
 {offset > 0 && (
 <button
 type="button"
 onClick={() => onChange(0)}
 className="ml-0.5 text-xs text-primary hover:underline"
 >
 Reset
 </button>
 )}
 </div>
 );
}

const MAX_CHART_WEEKS = 15;
const MAX_CHART_MONTHS = 12;

// Segments shorter than this many pixels are dropped, and the segment beneath
// them takes the rounded top corners instead — otherwise a solid bar gets a
// squared-off top capped by an invisible sub-pixel sliver. The y-scale is
// shared across the stack, so any rendered segment's height/value ratio
// converts a sibling's dollar value into its pixel height.
const MIN_SEG_PX = 1;
function segVisible(value: number | undefined, refPx: number, refValue: number | undefined) {
 return value != null && refValue != null && value > 0 && refValue > 0 && (value / refValue) * refPx >= MIN_SEG_PX;
}

// Props Recharts passes to a <Bar shape> render callback (position + the datum's
// stacked-segment values). Recharts types this as `any`; we narrow to what we read.
type BarShapeProps = {
 x: number; y: number; width: number; height: number;
 // Sibling stack values, spread onto shape props by Recharts at runtime but
 // absent from its static type — optional so the callback stays assignable.
 barCSP?: number; barCC?: number; barPendCSP?: number; barPendCC?: number;
};

function PerformanceCharts({
 openPositions,
 closedPositions,
 settings,
 capitalChanges,
}: {
 openPositions: OptionsPosition[];
 closedPositions: OptionsPosition[];
 settings: OptionsSettings | null;
 capitalChanges: OptionsCapitalChange[];
}) {
 // Weekly/Monthly toggle for the "Premium Collected" bar chart only — the
 // Cumulative Performance chart below it stays on its own weekly cadence.
 const [chartPeriod, setChartPeriod] = useState<"weekly" | "monthly">("weekly");

 // How many periods back each chart's window is panned; 0 = most recent.
 const [barOffset, setBarOffset] = useState(0);
 const [cumOffset, setCumOffset] = useState(0);

 // Recharts keys bars by their index in the data array, so panning re-animates
 // each slot from its old height to the new one — which reads as the bars
 // bouncing in place rather than the window sliding sideways. Keep the grow-in
 // animation for the first paint, then switch it off for good on the first pan.
 const [barAnimate, setBarAnimate] = useState(true);
 const panBar = (next: number) => {
 setBarAnimate(false);
 setBarOffset(next);
 };

 // Same for the cumulative line/area: panning re-tweens the path between two
 // different windows, which fights the sideways motion the pan is meant to read
 // as. Grow-in on first paint, flat repaint from the first pan onward.
 const [cumAnimate, setCumAnimate] = useState(true);
 const panCum = (next: number) => {
 setCumAnimate(false);
 setCumOffset(next);
 };

 // Shared week-bucketed PnL maps split by option type (CC = CALL, CSP = PUT)
 const weekPnlMap = useMemo(() => {
 const cc = new Map<number, number>();
 const csp = new Map<number, number>();
 for (const p of closedPositions) {
 const closeDate = p.closedAt ? new Date(p.closedAt) : new Date(p.expirationDate.split("T")[0]);
 const ms = getWeekStart(closeDate).getTime();
 const pnl = calcPosition(p).pnl ?? 0;
 if (p.optionType ==="CALL") cc.set(ms, (cc.get(ms) ?? 0) + pnl);
 else csp.set(ms, (csp.get(ms) ?? 0) + pnl);
 }
 return { cc, csp };
 }, [closedPositions]);

 // Pending premium per week split by option type
 const pendingPnlMap = useMemo(() => {
 const cc = new Map<number, number>();
 const csp = new Map<number, number>();
 for (const p of openPositions) {
 const expDate = new Date(p.expirationDate.split("T")[0] +"T20:00:00Z");
 const ms = getWeekStart(expDate).getTime();
 const net = calcPosition(p).totalPremiumNet;
 if (p.optionType ==="CALL") cc.set(ms, (cc.get(ms) ?? 0) + net);
 else csp.set(ms, (csp.get(ms) ?? 0) + net);
 }
 return { cc, csp };
 }, [openPositions]);

 // First trade week: use the setting if provided, otherwise first week with a close
 const startingWeek = settings?.startingWeek;
 const firstTradeWeekMs = useMemo(() => {
 if (startingWeek) {
 return getWeekStart(new Date(startingWeek +"T12:00:00")).getTime();
 }
 const allMs = [...weekPnlMap.cc.keys(), ...weekPnlMap.csp.keys()];
 if (allMs.length === 0) return null;
 return Math.min(...allMs);
 }, [startingWeek, weekPnlMap]);

 const currentWeekMs = getWeekStart(new Date()).getTime();

 // Targets follow the basis in effect during each period rather than today's
 // basis, so a deposit raises the target from its own week forward instead of
 // retroactively making earlier periods look under target.
 const targetReturn = settings?.targetReturn ?? null;
 const basisOn = useMemo(() => {
 if (settings?.startingBasis == null || firstTradeWeekMs == null) return null;
 return makeBasisLookup(
 Number(settings.startingBasis),
 new Date(firstTradeWeekMs).toLocaleDateString("en-CA"),
 capitalChanges,
 );
 }, [settings?.startingBasis, firstTradeWeekMs, capitalChanges]);

 // Weekly: the whole week steps to the basis in effect on its Friday.
 const weekTarget = useCallback((mondayMs: number): number | null => {
 if (basisOn == null || targetReturn == null) return null;
 return (basisOn(weekFridayDateStr(mondayMs)) * targetReturn) / 52;
 }, [basisOn, targetReturn]);

 // Monthly: prorated by the day-weighted basis across the month. A full step
 // is fine for a week but would let a 9/28 deposit lift all of September.
 const monthTarget = useCallback((monthStartMs: number): number | null => {
 if (basisOn == null || targetReturn == null) return null;
 const d = new Date(monthStartMs);
 const month = d.getMonth();
 let basisDays = 0;
 let days = 0;
 while (d.getMonth() === month) {
 basisDays += basisOn(d.toLocaleDateString("en-CA"));
 days++;
 d.setDate(d.getDate() + 1);
 }
 return ((basisDays / days) * targetReturn) / 12;
 }, [basisOn, targetReturn]);

 // Header legends quote the forward rate at today's basis — the one to act on.
 const todayBasis = basisOn?.(new Date().toLocaleDateString("en-CA")) ?? null;
 const targetAnnual = todayBasis != null && targetReturn != null ? todayBasis * targetReturn : null;

 // Furthest-out week carrying pending (open-position) premium, so the bar chart
 // can extend forward to show premium we still expect to realize.
 const lastPendingWeekMs = useMemo(() => {
 const ms = [...pendingPnlMap.cc.keys(), ...pendingPnlMap.csp.keys()];
 return ms.length ? Math.max(...ms) : null;
 }, [pendingPnlMap]);

 // Full weekly series, first trade week through the furthest-out pending
 // expiration (padded forward to at least MAX_CHART_WEEKS points so a short
 // history still fills the panel). The chart renders a sliding window over
 // this; the whole series is kept so the y-axis domain can stay fixed as the
 // window pans.
 const allWeeklyData = useMemo(() => {
 if (firstTradeWeekMs == null) return [];
 const lastMs = Math.max(
 currentWeekMs,
 lastPendingWeekMs ?? currentWeekMs,
 addWeeks(firstTradeWeekMs, MAX_CHART_WEEKS - 1),
 );
 const weeks: { week: string; premiumCSP: number; premiumCC: number; pendingCSP: number; pendingCC: number; barCSP: number; barCC: number; barPendCSP: number; barPendCC: number; barNeg: number; isFuture: boolean; target: number | null }[] = [];
 for (let ms = firstTradeWeekMs; ms <= lastMs; ms = addWeeks(ms, 1)) {
 const premiumCSP = weekPnlMap.csp.get(ms) ?? 0;
 const premiumCC = weekPnlMap.cc.get(ms) ?? 0;
 const pendingCSP = pendingPnlMap.csp.get(ms) ?? 0;
 const pendingCC = pendingPnlMap.cc.get(ms) ?? 0;
 weeks.push({
 week: weekFridayLabel(ms),
 premiumCSP, premiumCC, pendingCSP, pendingCC,
 ...netWeekBars({ premiumCSP, premiumCC, pendingCSP, pendingCC }),
 isFuture: ms > currentWeekMs,
 target: weekTarget(ms),
 });
 }
 return weeks;
 }, [firstTradeWeekMs, currentWeekMs, lastPendingWeekMs, weekPnlMap, pendingPnlMap, weekTarget]);

 // Monthly analogue of weekPnlMap/pendingPnlMap, for the bar chart's Monthly
 // toggle — same source loops, bucketed by month instead of week.
 const monthPnlMap = useMemo(() => {
 const cc = new Map<number, number>();
 const csp = new Map<number, number>();
 for (const p of closedPositions) {
 const closeDate = p.closedAt ? new Date(p.closedAt) : new Date(p.expirationDate.split("T")[0]);
 const ms = getMonthStart(closeDate).getTime();
 const pnl = calcPosition(p).pnl ?? 0;
 if (p.optionType ==="CALL") cc.set(ms, (cc.get(ms) ?? 0) + pnl);
 else csp.set(ms, (csp.get(ms) ?? 0) + pnl);
 }
 return { cc, csp };
 }, [closedPositions]);

 const pendingMonthPnlMap = useMemo(() => {
 const cc = new Map<number, number>();
 const csp = new Map<number, number>();
 for (const p of openPositions) {
 const expDate = new Date(p.expirationDate.split("T")[0] +"T20:00:00Z");
 const ms = getMonthStart(expDate).getTime();
 const net = calcPosition(p).totalPremiumNet;
 if (p.optionType ==="CALL") cc.set(ms, (cc.get(ms) ?? 0) + net);
 else csp.set(ms, (csp.get(ms) ?? 0) + net);
 }
 return { cc, csp };
 }, [openPositions]);

 const firstTradeMonthMs = useMemo(() => {
 if (startingWeek) {
 return getMonthStart(new Date(startingWeek +"T12:00:00")).getTime();
 }
 const allMs = [...monthPnlMap.cc.keys(), ...monthPnlMap.csp.keys()];
 if (allMs.length === 0) return null;
 return Math.min(...allMs);
 }, [startingWeek, monthPnlMap]);

 const currentMonthMs = getMonthStart(new Date()).getTime();

 const lastPendingMonthMs = useMemo(() => {
 const ms = [...pendingMonthPnlMap.cc.keys(), ...pendingMonthPnlMap.csp.keys()];
 return ms.length ? Math.max(...ms) : null;
 }, [pendingMonthPnlMap]);

 // Full monthly series: monthly analogue of allWeeklyData above, stepped via
 // addMonths() since months aren't a fixed number of ms.
 const allMonthlyData = useMemo(() => {
 if (firstTradeMonthMs == null) return [];
 const lastMs = Math.max(
 currentMonthMs,
 lastPendingMonthMs ?? currentMonthMs,
 addMonths(firstTradeMonthMs, MAX_CHART_MONTHS - 1),
 );
 const months: typeof allWeeklyData = [];
 for (let ms = firstTradeMonthMs; ms <= lastMs; ms = addMonths(ms, 1)) {
 const premiumCSP = monthPnlMap.csp.get(ms) ?? 0;
 const premiumCC = monthPnlMap.cc.get(ms) ?? 0;
 const pendingCSP = pendingMonthPnlMap.csp.get(ms) ?? 0;
 const pendingCC = pendingMonthPnlMap.cc.get(ms) ?? 0;
 months.push({
 // Field name kept as "week" (not renamed to "month") so it stays a
 // generic x-axis label field shared with allWeeklyData above.
 week: monthLabel(ms),
 premiumCSP, premiumCC, pendingCSP, pendingCC,
 ...netWeekBars({ premiumCSP, premiumCC, pendingCSP, pendingCC }),
 isFuture: ms > currentMonthMs,
 target: monthTarget(ms),
 });
 }
 return months;
 }, [firstTradeMonthMs, currentMonthMs, lastPendingMonthMs, monthPnlMap, pendingMonthPnlMap, monthTarget]);

 const targetPeriodic = targetAnnual == null ? null : chartPeriod ==="weekly" ? targetAnnual / 52 : targetAnnual / 12;

 // Full cumulative series, first trade week through the current week (padded
 // forward to at least MAX_CHART_WEEKS points).
 // actual is null for future weeks so the line stops at the current week.
 // target accrues each week's own target, so W1 = one week's target (not zero)
 // and the slope changes at the week of a basis adjustment.
 const allCumulativeData = useMemo(() => {
 if (firstTradeWeekMs == null) return [];
 const lastMs = Math.max(currentWeekMs, addWeeks(firstTradeWeekMs, MAX_CHART_WEEKS - 1));
 let cumulative = 0;
 let cumTarget = 0;
 const points: { week: string; actual: number | null; target: number | null }[] = [];
 for (let ms = firstTradeWeekMs; ms <= lastMs; ms = addWeeks(ms, 1)) {
 const isPast = ms <= currentWeekMs;
 if (isPast) cumulative += (weekPnlMap.cc.get(ms) ?? 0) + (weekPnlMap.csp.get(ms) ?? 0);
 const wt = weekTarget(ms);
 if (wt != null) cumTarget += wt;
 points.push({
 week: weekFridayLabel(ms),
 actual: isPast ? cumulative : null,
 target: wt != null ? cumTarget : null,
 });
 }
 return points;
 }, [firstTradeWeekMs, weekPnlMap, weekTarget, currentWeekMs]);

 // Sliding windows over the full series. offset counts periods back from the
 // most recent window, so 0 is the default (newest) view and larger values pan
 // toward older data. Clamped on read so a shrinking series can't strand the
 // window past the start of the data.
 const allBarData = chartPeriod ==="weekly" ? allWeeklyData : allMonthlyData;
 const barWindowSize = chartPeriod ==="weekly" ? MAX_CHART_WEEKS : MAX_CHART_MONTHS;
 const barMaxOffset = Math.max(0, allBarData.length - barWindowSize);
 const barViewOffset = Math.min(barOffset, barMaxOffset);
 const barSliceStart = Math.max(0, allBarData.length - barWindowSize - barViewOffset);
 const barChartData = allBarData.slice(barSliceStart, barSliceStart + barWindowSize);
 // Target as band-edge steps on a hidden numeric x-axis spanning [0, n]: point i
 // sits on the left edge of bar i, plus a closing point at n, so "stepAfter"
 // draws each period's target across its whole band and reaches both plot edges.
 // (On the category axis every point sits at a bar's centre, so it can't.)
 const barTargetEdges = barChartData.map((d, i) => ({ x: i, edgeTarget: d.target }));
 if (barChartData.length > 0) {
 barTargetEdges.push({ x: barChartData.length, edgeTarget: barChartData[barChartData.length - 1].target });
 }

 const cumMaxOffset = Math.max(0, allCumulativeData.length - MAX_CHART_WEEKS);
 const cumViewOffset = Math.min(cumOffset, cumMaxOffset);
 const cumSliceStart = Math.max(0, allCumulativeData.length - MAX_CHART_WEEKS - cumViewOffset);
 const cumulativeData = allCumulativeData.slice(cumSliceStart, cumSliceStart + MAX_CHART_WEEKS);

 // Fixed y-axis domains, computed across the whole series rather than the
 // visible window, so panning shifts the x-axis without rescaling y.
 const barScale = useMemo(() => {
 let lo = 0;
 let hi = 0;
 for (const d of allBarData) {
 hi = Math.max(hi, d.barCSP + d.barCC + d.barPendCSP + d.barPendCC, d.target ?? 0);
 lo = Math.min(lo, d.barNeg);
 }
 return snapDomain(lo, hi);
 }, [allBarData]);

 const cumDomain = useMemo(() => {
 let lo = 0;
 let hi = 0;
 for (const d of allCumulativeData) {
 if (d.actual != null) {
 lo = Math.min(lo, d.actual);
 hi = Math.max(hi, d.actual);
 }
 if (d.target != null) {
 lo = Math.min(lo, d.target);
 hi = Math.max(hi, d.target);
 }
 }
 return padDomain(lo, hi);
 }, [allCumulativeData]);

 // Delta for the header: actual vs target at the last week with real data.
 // Reads the full series, not the visible window, so panning back through
 // history doesn't rewrite the headline stat to an older week.
 const lastDataPoint = [...allCumulativeData].reverse().find((d) => d.actual != null);
 const delta = lastDataPoint?.target != null ? lastDataPoint.actual! - lastDataPoint.target : null;

 if (closedPositions.length === 0) return null;

 // Sign ahead of the dollar sign ("-$1.0k", not "$-1000").
 const dollarTick = (v: number) => {
 const a = Math.abs(v);
 return`${v < 0 ?"-" :""}$${a >= 1000 ?`${(a / 1000).toFixed(1)}k` : a.toFixed(0)}`;
 };

 return (
 <div className="grid grid-cols-2 gap-4">
 {/* Premium Bar Chart */}
 <Card className="p-6">
 <div className="flex items-start justify-between gap-2 mb-3">
 <div className="flex items-center gap-1">
 <SectionLabel>Premium Collected</SectionLabel>
 <ChartPager
 offset={barViewOffset}
 maxOffset={barMaxOffset}
 onChange={panBar}
 unit={chartPeriod ==="weekly" ?"weeks" :"months"}
 />
 </div>
 <div className="flex items-center gap-3">
 {targetPeriodic != null && (
 <div className="flex items-center gap-1.5">
 <svg width="16" height="8"><line x1="1" y1="4" x2="16" y2="4" stroke="var(--color-muted-foreground)" strokeWidth="1.5" strokeDasharray="0 3" strokeLinecap="round" /></svg>
 <span className="tp-caption">Target ${fmtUSD(targetPeriodic)}/{chartPeriod ==="weekly" ?"wk" :"mo"}</span>
 </div>
 )}
 <div className="flex shrink-0 items-center gap-0.5 rounded-lg bg-secondary p-0.5 text-xs font-medium">
 {(["weekly","monthly"] as const).map((v) => (
 <button
 key={v}
 onClick={() => { setChartPeriod(v); panBar(0); }}
 className={`rounded-md px-2 py-1 capitalize transition-colors ${
 chartPeriod === v
 ?"bg-background text-foreground shadow-sm"
 :"text-muted-foreground hover:text-foreground"
 }`}
 >
 {v.charAt(0).toUpperCase() + v.slice(1)}
 </button>
 ))}
 </div>
 </div>
 </div>
 <ResponsiveContainer width="100%" height={180}>
 <BarChart data={barChartData} stackOffset="sign" margin={{ top: 4, right: 8, bottom: 0, left: 0 }}>
 <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="var(--color-border)" />
 <XAxis
 dataKey="week"
 tick={{ fontSize: 10, fill:"var(--color-muted-foreground)" }}
 axisLine={false}
 tickLine={false}
 interval={0}
 />
 <XAxis xAxisId="edges" type="number" dataKey="x" domain={[0, barChartData.length]} allowDataOverflow hide />
 <YAxis
 tick={{ fontSize: 10, fill:"var(--color-muted-foreground)" }}
 axisLine={false}
 tickLine={false}
 tickFormatter={dollarTick}
 width={36}
 domain={barScale.domain}
 ticks={barScale.ticks}
 interval={0}
 />
 {/* Solid zero baseline — gridline color, so loss weeks read as below it */}
 <ReferenceLine y={0} stroke="var(--color-border)" strokeWidth={1} />
 <RechartsTooltip
 cursor={{ fill:"var(--color-muted)" }}
 content={({ active, payload, label }) => {
 if (!active || !payload?.length) return null;
 // Show raw totals (not the netted bar heights) so the breakdown still
 // reflects actual closed/pending premium, including negative closes.
 // Skip the target line's entry: it carries its own edge points, not the row.
 const row = (payload.find((p) => p.dataKey !=="edgeTarget")?.payload ?? {}) as { premiumCSP?: number; premiumCC?: number; pendingCSP?: number; pendingCC?: number; target?: number | null };
 const csp = row.premiumCSP ?? 0;
 const cc = row.premiumCC ?? 0;
 const pendingCSP = row.pendingCSP ?? 0;
 const pendingCC = row.pendingCC ?? 0;
 const realized = csp + cc;
 const pending = pendingCSP + pendingCC;
 return (
 <div className="rounded-lg border border-border bg-background shadow-md px-3 py-2 text-xs min-w-[230px]">
 <p className="font-semibold text-foreground">{label}</p>
 {realized === 0 && pending === 0 ? (
 <p className="mt-1 text-muted-foreground">$0.00</p>
 ) : (
 <>
 {realized !== 0 && (
 <div className="mt-1.5">
 <div className="flex justify-between gap-4">
 <span className="text-muted-foreground">Closed Total</span>
 <span className="font-medium text-foreground">${fmtUSD(realized)}</span>
 </div>
 <div className="mt-0.5 flex justify-between gap-4 text-muted-foreground">
 <span><span style={{ color:"var(--color-blue)" }}>CC</span>: ${fmtUSD(cc)}</span>
 <span><span style={{ color:"var(--color-violet)" }}>CSP</span>: ${fmtUSD(csp)}</span>
 </div>
 </div>
 )}
 {pending !== 0 && (
 <div className={realized !== 0 ?"mt-1.5 pt-1.5 border-t border-border" :"mt-1.5"}>
 <div className="flex justify-between gap-4">
 <span className="text-muted-foreground">Pending Total</span>
 <span className="font-medium text-foreground">${fmtUSD(pending)}</span>
 </div>
 <div className="mt-0.5 flex justify-between gap-4 text-muted-foreground">
 <span><span style={{ color:"var(--color-blue)" }}>CC</span>: ${fmtUSD(pendingCC)}</span>
 <span><span style={{ color:"var(--color-violet)" }}>CSP</span>: ${fmtUSD(pendingCSP)}</span>
 </div>
 </div>
 )}
 </>
 )}
 {row.target != null && (
 <p className="mt-1.5 pt-1.5 border-t border-border text-muted-foreground">Target: ${fmtUSD(row.target)}</p>
 )}
 </div>
 );
 }}
 />
 {/* CSP realized — solid violet, bottom of stack */}
 <Bar
 dataKey="barCSP"
 stackId="a"
 maxBarSize={32}
 isAnimationActive={barAnimate}
 shape={(props: BarShapeProps) => {
 const { x, y, width, height, barCSP, barCC, barPendCSP, barPendCC } = props;
 if (!height || height < MIN_SEG_PX) return <g />;
 const isTop = !segVisible(barCC, height, barCSP) && !segVisible(barPendCSP, height, barCSP) && !segVisible(barPendCC, height, barCSP);
 const r = 3;
 // Bottom of every positive stack sits square on the zero baseline.
 return <path d={barPath(x, y, width, height, isTop ? r : 0, isTop ? r : 0, 0, 0)} fill="var(--color-violet)" />;
 }}
 />
 {/* CC realized — solid blue, above CSP */}
 <Bar
 dataKey="barCC"
 stackId="a"
 maxBarSize={32}
 isAnimationActive={barAnimate}
 shape={(props: BarShapeProps) => {
 const { x, y, width, height, barCC, barPendCSP, barPendCC } = props;
 if (!height || height < MIN_SEG_PX) return <g />;
 const isTop = !segVisible(barPendCSP, height, barCC) && !segVisible(barPendCC, height, barCC);
 const r = 3;
 return <path d={barPath(x, y, width, height, isTop ? r : 0, isTop ? r : 0, 0, 0)} fill="var(--color-blue)" />;
 }}
 />
 {/* CSP pending — striped violet, above CC realized */}
 <Bar
 dataKey="barPendCSP"
 stackId="a"
 maxBarSize={32}
 isAnimationActive={barAnimate}
 shape={(props: BarShapeProps) => {
 const { x, y, width, height, barPendCSP, barPendCC } = props;
 if (!height || height < MIN_SEG_PX || !width || width <= 0) return <g />;
 const isTop = !segVisible(barPendCC, height, barPendCSP);
 const r = 3;
 const d = barPath(x, y, width, height, isTop ? r : 0, isTop ? r : 0, 0, 0);
 const clipId =`pending-csp-${Math.round(x * 10)}`;
 const lines: React.ReactElement[] = [];
 for (let offset = -height; offset < width + height; offset += 5) {
 lines.push(
 <line key={offset}
 x1={x + offset} y1={y + height}
 x2={x + offset + height} y2={y}
 stroke="white" strokeOpacity={0.55} strokeWidth={2}
 clipPath={`url(#${clipId})`}
 />
 );
 }
 return (
 <g>
 <defs><clipPath id={clipId}><path d={d} /></clipPath></defs>
 <path d={d} fill="var(--color-violet)" fillOpacity={0.3} />
 {lines}
 </g>
 );
 }}
 />
 {/* CC pending — striped blue, top of stack */}
 <Bar
 dataKey="barPendCC"
 stackId="a"
 maxBarSize={32}
 isAnimationActive={barAnimate}
 shape={(props: BarShapeProps) => {
 const { x, y, width, height } = props;
 if (!height || height < MIN_SEG_PX || !width || width <= 0) return <g />;
 const r = 3;
 const d = barPath(x, y, width, height, r, r, 0, 0);
 const clipId =`pending-cc-${Math.round(x * 10)}`;
 const lines: React.ReactElement[] = [];
 for (let offset = -height; offset < width + height; offset += 5) {
 lines.push(
 <line key={offset}
 x1={x + offset} y1={y + height}
 x2={x + offset + height} y2={y}
 stroke="white" strokeOpacity={0.55} strokeWidth={2}
 clipPath={`url(#${clipId})`}
 />
 );
 }
 return (
 <g>
 <defs><clipPath id={clipId}><path d={d} /></clipPath></defs>
 <path d={d} fill="var(--color-blue)" fillOpacity={0.3} />
 {lines}
 </g>
 );
 }}
 />
 {/* Net loss — solid red, below axis, only when the week is overall negative */}
 <Bar
 dataKey="barNeg"
 stackId="a"
 maxBarSize={32}
 isAnimationActive={barAnimate}
 shape={(props: BarShapeProps) => {
 // Recharts hands a below-zero bar a negative height with y on the zero
 // line; flip it to a top-left origin so barPath draws downward from 0.
 const { x, width } = props;
 const h = Math.abs(props.height ?? 0);
 if (h < MIN_SEG_PX) return <g />;
 const y = props.height < 0 ? props.y + props.height : props.y;
 const r = 3;
 // Square top on the zero baseline; rounded only at the far (bottom) end.
 return <path d={barPath(x, y, width, h, 0, 0, r, r)} fill="var(--color-down)" />;
 }}
 />
 {/* Per-period target, stepping at basis adjustments, edge to edge (see
 barTargetEdges). After the Bars so it draws on top. Recharts 3 renders a
 Line in a BarChart — keep it a BarChart, since that name is what gives
 the tooltip its full-column cursor (ComposedChart draws a hairline). */}
 {targetPeriodic != null && (
 <Line
 xAxisId="edges"
 data={barTargetEdges}
 type="stepAfter"
 dataKey="edgeTarget"
 tooltipType="none"
 stroke="var(--color-muted-foreground)"
 strokeDasharray="0 3"
 strokeLinecap="round"
 strokeWidth={1.5}
 dot={false}
 activeDot={false}
 isAnimationActive={false}
 />
 )}
 </BarChart>
 </ResponsiveContainer>
 </Card>

 {/* Cumulative Performance Chart */}
 <Card className="p-6">
 <div className="flex items-center justify-between mb-1">
 <div className="flex items-center gap-1">
 <SectionLabel>Cumulative Performance vs Target</SectionLabel>
 <ChartPager
 offset={cumViewOffset}
 maxOffset={cumMaxOffset}
 onChange={panCum}
 unit="weeks"
 />
 </div>
 <div className="flex items-center gap-4">
 <div className="flex items-center gap-1.5">
 <svg width="20" height="8"><line x1="0" y1="4" x2="20" y2="4" stroke="var(--color-primary)" strokeWidth="2" /></svg>
 <span className="tp-caption">Actual</span>
 </div>
 {targetAnnual != null && (
 <div className="flex items-center gap-1.5">
 <svg width="20" height="8"><line x1="1" y1="4" x2="20" y2="4" stroke="var(--color-muted-foreground)" strokeWidth="1.5" strokeDasharray="0 3" strokeLinecap="round" /></svg>
 <span className="tp-caption">Target</span>
 </div>
 )}
 </div>
 </div>
 {delta != null && (
 <p className={cn("text-xs font-medium mb-2", delta >= 0 ?"text-up" :"text-down")}>
 {delta >= 0 ?"Ahead" :"Behind"} of target by ${fmtUSD(Math.abs(delta))}
 </p>
 )}
 <ResponsiveContainer width="100%" height={delta != null ? 164 : 180}>
 <ComposedChart data={cumulativeData} margin={{ top: 4, right: 8, bottom: 0, left: 0 }}>
 <defs>
 <linearGradient id="cumulativeFill" x1="0" y1="0" x2="0" y2="1">
 <stop offset="5%" stopColor="var(--color-primary)" stopOpacity={0.2} />
 <stop offset="95%" stopColor="var(--color-primary)" stopOpacity={0.02} />
 </linearGradient>
 </defs>
 <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="var(--color-border)" />
 <XAxis
 dataKey="week"
 tick={{ fontSize: 10, fill:"var(--color-muted-foreground)" }}
 axisLine={false}
 tickLine={false}
 interval={0}
 />
 <YAxis
 tick={{ fontSize: 10, fill:"var(--color-muted-foreground)" }}
 axisLine={false}
 tickLine={false}
 tickFormatter={dollarTick}
 width={44}
 domain={cumDomain}
 />
 <RechartsTooltip
 content={({ active, payload, label }) => {
 if (!active || !payload?.length) return null;
 const actual = payload.find((p) => p.dataKey ==="actual");
 const target = payload.find((p) => p.dataKey ==="target");
 return (
 <div className="rounded border border-border bg-background p-2 text-xs shadow-md">
 <p className="mb-1 font-medium">{label}</p>
 {actual?.value != null && (
 <p className="text-primary">Actual: ${fmtUSD(actual.value as number)}</p>
 )}
 {target?.value != null && (
 <p className="mt-0.5 text-muted-foreground">Target: ${fmtUSD(target.value as number)}</p>
 )}
 </div>
 );
 }}
 />
 {/* Target line drawn first so actual renders on top */}
 <Line
 type="linear"
 dataKey="target"
 stroke="var(--color-muted-foreground)"
 strokeWidth={1.5}
 strokeDasharray="0 3"
 strokeLinecap="round"
 dot={false}
 connectNulls
 isAnimationActive={cumAnimate}
 />
 {/* Actual: area fill + line with dots at each past week */}
 <Area
 type="linear"
 dataKey="actual"
 stroke="var(--color-primary)"
 strokeWidth={2}
 fill="url(#cumulativeFill)"
 dot={{ r: 3, fill:"var(--color-primary)", strokeWidth: 0 }}
 activeDot={{ r: 4, fill:"var(--color-primary)", strokeWidth: 0 }}
 connectNulls={false}
 isAnimationActive={cumAnimate}
 />
 </ComposedChart>
 </ResponsiveContainer>
 </Card>
 </div>
 );
}

// ── Performance Table ──────────────────────────────────────────────────────────

const _fmtDays = (d: number | null) => (d != null ? d.toFixed(1) :"—");
const _fmtRate = (r: number | null) => (r != null ?`${r.toFixed(1)}%` :"—");

// Metric columns for one row of the performance table. Hoisted to module scope
// (rather than nested in PerformanceTable) so it's a stable component identity.
function MetricCells({ m }: { m: PerformanceMetrics }) {
 const tdCls ="px-4 py-2 text-right tabular-nums font-mono";
 return (
 <>
 <td className={tdCls}>{m.tradeCount}</td>
 <td className={tdCls}>{m.contractCount}</td>
 <td className={tdCls}>
 {m.winRate != null ? (
 <span className={m.winRate >= 50 ?"text-up" :"text-down"}>{_fmtRate(m.winRate)}</span>
 ) :"—"}
 </td>
 <td className={tdCls}>{_fmtRate(m.assignmentRate)}</td>
 <td className={tdCls}>
 {m.avgActualDays != null && m.avgExpectedDays != null ? (
 <span>{_fmtDays(m.avgActualDays)}<span className="text-muted-foreground"> / {_fmtDays(m.avgExpectedDays)}</span></span>
 ) :"—"}
 </td>
 <td className={tdCls}>
 {m.ccPremium !== 0 ? (
 <span className={m.ccPremium >= 0 ?"text-up" :"text-down"}>
 {m.ccPremium >= 0 ?"" :"−"}${fmtUSD(Math.abs(m.ccPremium))}
 </span>
 ) : <span className="text-muted-foreground">—</span>}
 </td>
 <td className={tdCls}>
 {m.cspPremium !== 0 ? (
 <span className={m.cspPremium >= 0 ?"text-up" :"text-down"}>
 {m.cspPremium >= 0 ?"" :"−"}${fmtUSD(Math.abs(m.cspPremium))}
 </span>
 ) : <span className="text-muted-foreground">—</span>}
 </td>
 <td className={tdCls}>
 {m.closedCount > 0 ? (
 <span className={m.totalPremium >= 0 ?"text-up" :"text-down"}>
 {m.totalPremium >= 0 ?"" :"−"}${fmtUSD(Math.abs(m.totalPremium))}
 </span>
 ) :"—"}
 </td>
 <td className={tdCls}>
 {m.weightedArr != null ? (
 <span className={m.weightedArr >= 0 ?"text-up" :"text-down"}>{fmtPct(m.weightedArr)}</span>
 ) :"—"}
 </td>
 </>
 );
}

// Sort state the performance-table headers read. Bundled into one object so the
// headers can live at module scope — a component defined inside a render is a
// new component type on every pass, which remounts its subtree — at the cost of
// one prop per header rather than three.
interface PerfSortCtx {
 sort: PerfSortState;
 expanded: boolean;
 onSort: (field: PerfSortField) => void;
}

// Only the sorted column shows an arrow, but every sortable column reserves
// its box — `invisible` keeps the layout and hides the glyph — so sorting
// never changes a header's width and reflows the columns around it. The
// headers give the box its room by trimming the padding on the side the arrow
// sits on, rather than by growing.
function SortIcon({ field, side, sort }: { field: PerfSortField; side:"left" |"right"; sort: PerfSortState }) {
 const active = sort?.field === field ? sort : null;
 const cls = cn("inline h-3 w-3", side ==="left" ?"mr-0.5" :"ml-0.5", !active &&"invisible");
 return active?.order ==="asc" ? <ArrowUp className={cls} /> : <ArrowDown className={cls} />;
}

// Headers only become interactive once the ticker rows are showing — sorting
// a collapsed table would reorder nothing the user can see.
function SortableHeader({ field, className, children, ctx }: {
 field: PerfSortField;
 className?: string;
 children: React.ReactNode;
 ctx: PerfSortCtx;
}) {
 // The arrow goes on the label's outer edge — left of a right-aligned column,
 // right of a left-aligned one — so the text stays pinned to the edge it's
 // aligned against instead of shifting when the icon appears. Read off the
 // alignment class itself so the two can't drift apart.
 const iconLeft = className?.includes("text-right") ?? false;
 // Rendered identically whether or not the table is expanded, so opening it
 // doesn't shift the header row either — only the interactivity is gated.
 const content = (
 <>
 {iconLeft && <SortIcon field={field} side="left" sort={ctx.sort} />}
 {children}
 {!iconLeft && <SortIcon field={field} side="right" sort={ctx.sort} />}
 </>
 );
 if (!ctx.expanded) return <ColumnHeader className={className}>{content}</ColumnHeader>;
 return (
 <ColumnHeader className={cn(className,"cursor-pointer select-none")} onClick={() => ctx.onSort(field)}>
 {content}
 </ColumnHeader>
 );
}

function PerformanceTable({ positions }: { positions: OptionsPosition[] }) {
 const [expanded, setExpanded] = useState(false);
 const [sort, setSort] = useState<PerfSortState>(null);

 if (positions.length === 0) return null;

 const symbols = Array.from(new Set(positions.map((p) => p.ticker.symbol))).sort();
 const aggregate = computePerformanceMetrics(positions);
 const byTicker = symbols.map((sym) => ({
 symbol: sym,
 metrics: computePerformanceMetrics(positions.filter((p) => p.ticker.symbol === sym)),
 }));

 // Unsorted → descending → ascending → unsorted, the same three-state cycle
 // Income and Expenses use, but descending-first on every column rather than
 // only the numeric ones.
 const toggleSort = (field: PerfSortField) => {
 setSort((prev) => {
 if (!prev || prev.field !== field) return { field, order:"desc" };
 if (prev.order ==="desc") return { field, order:"asc" };
 return null;
 });
 };

 const sortedByTicker = !sort ? byTicker : [...byTicker].sort((a, b) => {
 const dir = sort.order ==="asc" ? 1 : -1;
 if (sort.field ==="ticker") return a.symbol.localeCompare(b.symbol) * dir;
 const av = a.metrics[sort.field];
 const bv = b.metrics[sort.field];
 // Tickers with no value for the column sort last in both directions, rather
 // than piling up at whichever end the direction happens to point.
 if (av == null || bv == null) {
 if (av == null && bv == null) return a.symbol.localeCompare(b.symbol);
 return av == null ? 1 : -1;
 }
 // Ties fall back to symbol so the order stays stable across re-renders.
 return av === bv ? a.symbol.localeCompare(b.symbol) : (av - bv) * dir;
 });

 const sortCtx: PerfSortCtx = { sort, expanded, onSort: toggleSort };

 return (
 <Card className="p-6">
 <div className="pb-3 border-b border-border flex items-center gap-1.5">
 <SectionLabel as="span">Performance Details (Fully Completed Trades)</SectionLabel>
 <InfoHint>
 Rolled positions are only counted here once every leg in the chain has closed — a roll with a still-open leg is excluded entirely until it fully closes
 </InfoHint>
 </div>
 <div className="overflow-x-auto">
 <table className="w-full text-xs">
 <thead>
 <tr className="border-b border-border">
 <SortableHeader ctx={sortCtx} field="ticker" className="pl-4 pr-1 py-2 text-left whitespace-nowrap">Ticker</SortableHeader>
 <SortableHeader ctx={sortCtx} field="tradeCount" className="pl-1 pr-4 py-2 text-right whitespace-nowrap">Trades</SortableHeader>
 <SortableHeader ctx={sortCtx} field="contractCount" className="pl-1 pr-4 py-2 text-right whitespace-nowrap">Contracts</SortableHeader>
 <SortableHeader ctx={sortCtx} field="winRate" className="pl-1 pr-4 py-2 text-right whitespace-nowrap">Win Rate</SortableHeader>
 <SortableHeader ctx={sortCtx} field="assignmentRate" className="pl-1 pr-4 py-2 text-right whitespace-nowrap">Assign. Rate</SortableHeader>
 <SortableHeader ctx={sortCtx} field="avgActualDays" className="pl-1 pr-4 py-2 text-right whitespace-nowrap">Avg Days (actual / exp.)</SortableHeader>
 <SortableHeader ctx={sortCtx} field="ccPremium" className="pl-1 pr-4 py-2 text-right whitespace-nowrap">CC Premium</SortableHeader>
 <SortableHeader ctx={sortCtx} field="cspPremium" className="pl-1 pr-4 py-2 text-right whitespace-nowrap">CSP Premium</SortableHeader>
 <SortableHeader ctx={sortCtx} field="totalPremium" className="pl-1 pr-4 py-2 text-right whitespace-nowrap">Total Premium</SortableHeader>
 <SortableHeader ctx={sortCtx} field="weightedArr" className="pl-1 pr-4 py-2 text-right whitespace-nowrap">Wtd. Ann. Return</SortableHeader>
 </tr>
 </thead>
 <tbody>
 <tr
 className="border-b border-border bg-muted font-medium cursor-pointer hover:bg-muted-hover transition-colors"
 onClick={() => setExpanded((v) => !v)}
 >
 <td className="px-4 py-2 text-13">
 <span className="inline-flex items-center gap-1.5">
 All
 {expanded ? <ChevronUp className="h-3 w-3 text-muted-foreground" /> : <ChevronDown className="h-3 w-3 text-muted-foreground" />}
 </span>
 </td>
 <MetricCells m={aggregate} />
 </tr>
 {expanded && sortedByTicker.map(({ symbol, metrics }) => (
 <tr key={symbol} className="border-b border-border last:border-0 hover:bg-muted transition-colors">
 <td className="px-4 py-2 font-bold font-mono">{symbol}</td>
 <MetricCells m={metrics} />
 </tr>
 ))}
 </tbody>
 </table>
 </div>
 </Card>
 );
}

// ── Capital Distribution Bar ───────────────────────────────────────────────────

// Ordered to maximise minimum hue distance between adjacent entries (≥108°).
const TICKER_COLORS = [
"var(--color-chart-4)", // 12° red-orange
"var(--color-chart-9)", // 220° steel-blue
"var(--color-chart-10)", // 330° pink
"var(--color-chart-6)", // 158° green
"var(--color-chart-1)", // 268° blue
"var(--color-chart-3)", // 75° yellow-green
"var(--color-chart-2)", // 192° cyan
"var(--color-chart-7)", // 300° purple
"var(--color-chart-8)", // 50° orange
"var(--color-chart-5)", // 245° blue-purple
];

// Trading basis in effect today = starting basis plus every capital adjustment
// whose effective date has already arrived. Shared by the Capital at Risk panel
// and the distribution bar so both reflect deposits/withdrawals.
function computeCurrentBasis(
 settings: OptionsSettings | null,
 capitalChanges: OptionsCapitalChange[],
): number | null {
 if (settings?.startingBasis == null) return null;
 // Date-to-date: effectiveDate is a client-local calendar date with no time
 // component, so an adjustment counts for the whole of its effective day. Pinning
 // it to a clock time and comparing against Date.now() used to hide a same-day
 // adjustment until that time had passed. Local date, never UTC — a UTC-derived
 // "today" flips a day early after 5pm Pacific. See [[feedback_local_date_utc]].
 const todayStr = new Date().toLocaleDateString("en-CA"); // local YYYY-MM-DD
 return capitalChanges.reduce(
 (basis, c) => basis + (c.effectiveDate <= todayStr ? Number(c.delta) : 0),
 Number(settings.startingBasis),
 );
}

function CapitalDistributionBar({
 openPositions,
 settings,
 capitalChanges,
 tickerColorMap,
 tickerContractMap,
}: {
 openPositions: OptionsPosition[];
 settings: OptionsSettings | null;
 capitalChanges: OptionsCapitalChange[];
 tickerColorMap: Map<string, string>;
 tickerContractMap: Map<string, number>;
}) {
 const [tooltip, setTooltip] = useState<{ x: number; y: number; ticker: string; capital: number; pct: number; contracts: number | null } | null>(null);
 const tip = useCursorTooltip(tooltip);

 const tickerCapital = new Map<string, number>();
 for (const p of openPositions) {
 const sym = p.ticker.symbol;
 tickerCapital.set(sym, (tickerCapital.get(sym) ?? 0) + calcPosition(p).capitalAtRisk);
 }

 const totalDeployed = Array.from(tickerCapital.values()).reduce((s, v) => s + v, 0);
 const basis = computeCurrentBasis(settings, capitalChanges) ?? 0;
 const total = Math.max(basis, totalDeployed);

 if (total === 0) return null;

 const tickers = Array.from(tickerColorMap.keys())
 .filter((sym) => tickerCapital.has(sym))
 .map((sym) => [sym, tickerCapital.get(sym)!] as [string, number]);

 const undeployed = Math.max(0, total - totalDeployed);

 return (
 <div className="relative flex h-2 w-full overflow-hidden rounded-md">
 {tickers.map(([sym, capital]) => {
 const pct = (capital / total) * 100;
 const color = tickerColorMap.get(sym)!;
 return (
 <div
 key={sym}
 style={{ width:`${pct}%`, backgroundColor: color }}
 className="h-full transition-all cursor-default"
 onMouseEnter={(e) => setTooltip({ x: e.clientX, y: e.clientY, ticker: sym, capital, pct, contracts: tickerContractMap.get(sym) ?? null })}
 onMouseMove={(e) => setTooltip((t) => t ? { ...t, x: e.clientX, y: e.clientY } : null)}
 onMouseLeave={() => setTooltip(null)}
 />
 );
 })}
 {undeployed > 0 && (
 <div
 style={{ flex: 1, position:"relative", backgroundColor:"var(--color-muted)" }}
 className="h-full cursor-default"
 onMouseEnter={(e) => setTooltip({ x: e.clientX, y: e.clientY, ticker:"Undeployed", capital: undeployed, pct: (undeployed / total) * 100, contracts: null })}
 onMouseMove={(e) => setTooltip((t) => t ? { ...t, x: e.clientX, y: e.clientY } : null)}
 onMouseLeave={() => setTooltip(null)}
 >
 <svg width="100%" height="100%" style={{ position:"absolute", inset: 0 }}>
 <defs>
 <pattern id="undeployed-stripe" x="0" y="0" width="4" height="4" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
 <rect width="2" height="4" fill="rgba(100,116,139,0.35)" />
 </pattern>
 </defs>
 <rect width="100%" height="100%" fill="url(#undeployed-stripe)" />
 </svg>
 </div>
 )}
 {tooltip && (
 <div
 ref={tip.ref}
 className="fixed z-[60] pointer-events-none bg-white border border-border rounded-lg shadow-lg px-3 py-2 text-xs min-w-[160px]"
 style={tip.style}
 >
 <p className="font-semibold mb-1.5">{tooltip.ticker}</p>
 <div className="space-y-1">
 <div className="flex justify-between gap-4">
 <span className="text-muted-foreground">Capital</span>
 <StatValue className="font-medium">${tooltip.capital.toLocaleString("en-US", { maximumFractionDigits: 0 })}</StatValue>
 </div>
 {tooltip.contracts != null && (
 <div className="flex justify-between gap-4">
 <span className="text-muted-foreground">Contracts</span>
 <StatValue className="font-medium">{tooltip.contracts}</StatValue>
 </div>
 )}
 <div className="flex justify-between gap-4">
 <span className="text-muted-foreground">Share</span>
 <StatValue className="font-medium">{tooltip.pct.toFixed(1)}%</StatValue>
 </div>
 </div>
 </div>
 )}
 </div>
 );
}

// ── Market calendar helpers ─────────────────────────────────────────────────
// NYSE holiday / trading-day logic lives in @/lib/marketHolidays (isNonTradingDay,
// etDateParts). The ET→UTC converter below stays local because it's only needed
// for the intraday trading-hours math in the utilization analytics.

const _etOffsetFmt = new Intl.DateTimeFormat("en-US", {
 timeZone:"America/New_York", timeZoneName:"shortOffset",
});

// Convert an ET clock time (year, month, day, hour, minute) to a UTC timestamp,
// accounting for DST automatically via the shortOffset trick from priceUtils.ts.
function _etToUTC(year: number, month: number, day: number, hour: number, minute = 0): number {
 const ref = new Date(Date.UTC(year, month - 1, day, 12, 0, 0)); // noon UTC same calendar day
 const tzStr = _etOffsetFmt.formatToParts(ref).find(p => p.type ==="timeZoneName")!.value;
 const m = tzStr.match(/GMT([+-])(\d+)/)!;
 const offsetStr =`${m[1]}${m[2].padStart(2,"0")}:00`;
 const hh = String(hour).padStart(2,"0"), mm = String(minute).padStart(2,"0");
 const mo = String(month).padStart(2,"0"), dd = String(day).padStart(2,"0");
 return new Date(`${year}-${mo}-${dd}T${hh}:${mm}:00${offsetStr}`).getTime();
}

// UTC timestamp for the opening bell of a bare calendar date (9:30 ET).
// effectiveDate / saleDate carry no time component, but return sub-periods have to
// be compared against real closedAt instants, so they need SOME instant. Anything
// between the prior session's close (4pm ET) and this open attributes trades
// identically; 9:30 is chosen because _etToUTC resolves it exactly. ET midnight
// does not: _etToUTC reads the zone offset at noon, which sits on the far side of
// the 2am DST switch, so a midnight anchor lands an hour off twice a year.
function _sessionOpenMs(dateStr: string): number {
 const [y, mo, d] = dateStr.split("-").map(Number);
 return _etToUTC(y, mo, d, 9, 30);
}

// ET calendar date (YYYY-MM-DD) for a day cursor anchored near local midnight.
// Same +12h convention as isNonTradingDay, so the cursor's DST drift can't shift
// the key onto the neighbouring day.
function _etDayKey(dayMs: number): string {
 const { year, month, day } = etDateParts(dayMs + 12 * 3600_000);
 return`${year}-${String(month).padStart(2,"0")}-${String(day).padStart(2,"0")}`;
}

// Basis in effect on a given ET calendar day: a step function over the capital
// adjustments, keyed by YYYY-MM-DD rather than by timestamp. The utilization loops
// ask one question per trading day, and a change effective on day D applies to D
// itself — comparing date strings keeps that true regardless of the noon anchor
// used elsewhere for"has this date arrived yet?" checks (which pushed every step
// onto D+1) and of the DST drift in the fixed-24h day cursor.
function makeBasisLookup(
 startingBasis: number,
 windowStartDate: string,
 capitalChanges: OptionsCapitalChange[],
): (dayDate: string) => number {
 const periods: { startDate: string; basis: number }[] = [
 { startDate: windowStartDate, basis: startingBasis },
];
 const changesAfterStart = capitalChanges
 .filter((c) => c.effectiveDate >= windowStartDate)
 .sort((a, b) => a.effectiveDate.localeCompare(b.effectiveDate));
 for (const c of changesAfterStart) {
 const prevBasis = periods[periods.length - 1].basis;
 periods.push({ startDate: c.effectiveDate, basis: prevBasis + Number(c.delta) });
 }
 return (dayDate: string): number => {
 let basis = periods[0].basis;
 for (const period of periods) {
 if (period.startDate <= dayDate) basis = period.basis;
 else break;
 }
 return basis;
 };
}

// ── Summary Cards ──────────────────────────────────────────────────────────────

// Benchmark indices paginated (2 per page) inside the Benchmark Performance card.
const BENCHMARK_LAYOUT: { symbol: string; label: string }[][] = [
 [{ symbol:"^SP500TR", label:"S&P 500 TR" }, { symbol:"^IXIC", label:"Nasdaq Comp" }],
 [{ symbol:"^PUT", label:"S&P 500 PutWrite" }, { symbol:"^BXM", label:"S&P 500 BuyWrite" }],
];

function SummaryCards({
 openPositions,
 closedPositions,
 settings,
 capitalChanges,
 totalUnrealizedPnl,
 totalRealizedPnl,
 realizedRows,
}: {
 openPositions: OptionsPosition[];
 closedPositions: OptionsPosition[];
 settings: OptionsSettings | null;
 capitalChanges: OptionsCapitalChange[];
 totalUnrealizedPnl: number | null;
 totalRealizedPnl: number | null;
 realizedRows: RealizedDisposition[];
}) {
 // ── Capital utilization series ────────────────────────────────────────────
 const utilizationData = useMemo(() => {
 if (!settings?.startingWeek || !settings?.startingBasis) return null;

 const windowStartMs = getWeekStart(new Date(settings.startingWeek +"T12:00:00")).getTime();
 const windowEndMs = Date.now();
 if (windowEndMs <= windowStartMs) return null;

 // Basis step-function, keyed by calendar day so an adjustment lands on its own
 // effective date rather than the day after.
 const getBasis = makeBasisLookup(
 Number(settings.startingBasis),
 _etDayKey(windowStartMs),
 capitalChanges,
 );

 const allPositions = [...openPositions, ...closedPositions].filter(
 (p) => !p.isDraft && p.isActive
 );

 const DAY_MS = 86_400_000;
 const MINUTE_MS = 60_000;

 // For closed/expired/assigned positions with no closedAt, use expiration at 4 pm ET
 // rather than windowEndMs — otherwise they inflate utilization beyond their expiry date.
 const getPosCloseMs = (pos: OptionsPosition): number => {
 if (pos.closedAt) return new Date(pos.closedAt).getTime();
 if (pos.status ==="OPEN") return windowEndMs;
 const [ey, em, ed] = pos.expirationDate.split("T")[0].split("-").map(Number);
 return new Date(_etToUTC(ey, em, ed, 16)).getTime();
 };

 type SeriesEntry = {
 dayMs: number;
 utilization: number;
 basis: number;
 capitalDeployed: number;
 contributors: { label: string; capitalAtRisk: number; overlapMin: number }[];
 };
 const series: SeriesEntry[] = [];
 let totalCapitalMinutes = 0;
 let totalBasisMinutes = 0;

 let dayMs = windowStartMs;
 while (dayMs < windowEndMs) {
 if (isNonTradingDay(dayMs)) { dayMs += DAY_MS; continue; }

 const dayEndMs = Math.min(dayMs + DAY_MS, windowEndMs);
 const dayDurationMin = (dayEndMs - dayMs) / MINUTE_MS;
 const basis = getBasis(_etDayKey(dayMs));

 if (basis > 0) {
 let capitalMin = 0;
 const contributors: SeriesEntry["contributors"] = [];
 for (const pos of allPositions) {
 const openMs = new Date(pos.openedAt).getTime();
 const closeMs = getPosCloseMs(pos);
 const overlapStart = Math.max(openMs, dayMs);
 const overlapEnd = Math.min(closeMs, dayEndMs);
 if (overlapEnd > overlapStart) {
 const overlapMin = (overlapEnd - overlapStart) / MINUTE_MS;
 const car = calcPosition(pos).capitalAtRisk;
 capitalMin += car * overlapMin;
 const expStr = pos.expirationDate.split("T")[0].slice(5); // MM-DD
 contributors.push({
 label:`${pos.ticker.symbol} ${pos.status} ${pos.side} ${pos.optionType} $${pos.strikePrice} exp ${expStr} ×${pos.contracts}`,
 capitalAtRisk: car,
 overlapMin,
 });
 }
 }
 const capitalDeployed = capitalMin / dayDurationMin;
 const utilization = capitalDeployed / basis;
 series.push({ dayMs, utilization, basis, capitalDeployed, contributors });
 totalCapitalMinutes += capitalMin;
 totalBasisMinutes += basis * dayDurationMin;
 }

 dayMs += DAY_MS;
 }

 const overallRate = totalBasisMinutes > 0 ? (totalCapitalMinutes / totalBasisMinutes) * 100 : null;
 const yMax = Math.max(1.0, ...series.map((d) => d.utilization));

 return { series, overallRate, yMax };
 }, [openPositions, closedPositions, settings, capitalChanges]);
 void utilizationData; // 24hr version kept for reference; panel render removed

 // ── Capital utilization (market hours only: 9:30–4:00 ET) ─────────────────
 const utilizationDataTrading = useMemo(() => {
 if (!settings?.startingWeek || !settings?.startingBasis) return null;

 const windowStartMs = getWeekStart(new Date(settings.startingWeek +"T12:00:00")).getTime();
 const windowEndMs = Date.now();
 if (windowEndMs <= windowStartMs) return null;

 // Basis step-function, keyed by calendar day so an adjustment lands on its own
 // effective date rather than the day after.
 const getBasis = makeBasisLookup(
 Number(settings.startingBasis),
 _etDayKey(windowStartMs),
 capitalChanges,
 );

 const allPositions = [...openPositions, ...closedPositions].filter(
 (p) => !p.isDraft && p.isActive
 );

 const DAY_MS = 86_400_000;
 const MINUTE_MS = 60_000;

 const getPosCloseMs = (pos: OptionsPosition): number => {
 if (pos.closedAt) return new Date(pos.closedAt).getTime();
 if (pos.status ==="OPEN") return windowEndMs;
 const [ey, em, ed] = pos.expirationDate.split("T")[0].split("-").map(Number);
 return new Date(_etToUTC(ey, em, ed, 16)).getTime();
 };

 type TradingSeriesEntry = {
 dayMs: number;
 utilization: number;
 basis: number;
 capitalDeployed: number;
 ccDeployed: number;
 cspDeployed: number;
 tradingDurationMin: number;
 contributors: { label: string; capitalAtRisk: number; overlapMin: number; optionType: string }[];
 };
 const series: TradingSeriesEntry[] = [];
 let totalCapitalMinutes = 0;
 let totalBasisMinutes = 0;

 let dayMs = windowStartMs;
 while (dayMs < windowEndMs) {
 // Anchor to UTC midnight so ET clock times are timezone-independent
 if (isNonTradingDay(dayMs)) { dayMs += DAY_MS; continue; }
 const { year: etY, month: etMo, day: etD } = etDateParts(dayMs + 12 * 3600_000);
 const tradingOpenMs = _etToUTC(etY, etMo, etD, 9, 30);
 const tradingCloseMs = Math.min(_etToUTC(etY, etMo, etD, 16, 0), windowEndMs);

 if (tradingOpenMs < windowEndMs && tradingCloseMs > tradingOpenMs) {
 const tradingDurationMin = (tradingCloseMs - tradingOpenMs) / MINUTE_MS;
 const basis = getBasis(_etDayKey(dayMs));

 if (basis > 0) {
 let capitalMin = 0;
 let ccCapitalMin = 0;
 let cspCapitalMin = 0;
 const contributors: TradingSeriesEntry["contributors"] = [];
 for (const pos of allPositions) {
 const openMs = new Date(pos.openedAt).getTime();
 const closeMs = getPosCloseMs(pos);
 const overlapStart = Math.max(openMs, tradingOpenMs);
 const overlapEnd = Math.min(closeMs, tradingCloseMs);
 if (overlapEnd > overlapStart) {
 const overlapMin = (overlapEnd - overlapStart) / MINUTE_MS;
 const car = calcPosition(pos).capitalAtRisk;
 capitalMin += car * overlapMin;
 if (pos.optionType ==="CALL") ccCapitalMin += car * overlapMin;
 else cspCapitalMin += car * overlapMin;
 const expStr = pos.expirationDate.split("T")[0].slice(5);
 contributors.push({
 label:`${pos.ticker.symbol} ${pos.status} ${pos.side} ${pos.optionType} $${pos.strikePrice} exp ${expStr} ×${pos.contracts}`,
 capitalAtRisk: car,
 overlapMin,
 optionType: pos.optionType,
 });
 }
 }
 const capitalDeployed = capitalMin / tradingDurationMin;
 const ccDeployed = ccCapitalMin / tradingDurationMin;
 const cspDeployed = cspCapitalMin / tradingDurationMin;
 const utilization = capitalDeployed / basis;
 series.push({ dayMs, utilization, basis, capitalDeployed, ccDeployed, cspDeployed, tradingDurationMin, contributors });
 totalCapitalMinutes += capitalMin;
 totalBasisMinutes += basis * tradingDurationMin;
 }
 }

 dayMs += DAY_MS;
 }

 const overallRate = totalBasisMinutes > 0 ? (totalCapitalMinutes / totalBasisMinutes) * 100 : null;
 // Absolute-dollar scale: the tallest of (basis, deployed) across all days sets the
 // track height, so each bar's gray background encodes the basis in effect that day
 // (it steps at capital adjustments) while over-deployed days still overflow their gray.
 const absMax = Math.max(1, ...series.map((d) => Math.max(d.basis, d.capitalDeployed)));
 // Basis on the most recent trading day — used for the faded future bars.
 const currentBasis = series.length > 0 ? series[series.length - 1].basis : 0;

 return { series, overallRate, absMax, currentBasis };
 }, [openPositions, closedPositions, settings, capitalChanges]);

 const chartContainerRef = useRef<HTMLDivElement>(null);
 const [chartWidth, setChartWidth] = useState(0);
 useEffect(() => {
 const el = chartContainerRef.current;
 if (!el) return;
 const ro = new ResizeObserver(entries => setChartWidth(Math.floor(entries[0].contentRect.width)));
 ro.observe(el);
 return () => ro.disconnect();
 // eslint-disable-next-line react-hooks/exhaustive-deps
 }, [utilizationDataTrading != null]);

 // Weeks scrolled back from the most recent window; clamped against the current
 // max below so a resize that widens the window never strands the view past the start.
 const [utilWeekOffset, setUtilWeekOffset] = useState(0);

 // Pre-compute display bars (past trading days + future bars to fill available width)
 // with x positions that include a 2px gap at each week boundary. History that
 // overflows the container is windowed by whole weeks and paged with ChartPager.
 const displayBars = useMemo(() => {
 if (!utilizationDataTrading || chartWidth === 0) return null;
 const td = utilizationDataTrading;
 const BAR_W = 5, GAP = 2, DAY_MS = 86_400_000;
 type Bar = { dayMs: number; seriesIdx: number | null; utilization: number; basis: number; isFuture: boolean; x: number };

 // Group series indices into weeks — a new week starts at any bar ≥3 calendar days
 // after the previous one, which marks week boundaries even when Monday is a holiday.
 const weeks: number[][] = [];
 for (let i = 0; i < td.series.length; i++) {
 if (i === 0 || td.series[i].dayMs - td.series[i - 1].dayMs >= 3 * DAY_MS) weeks.push([]);
 weeks[weeks.length - 1].push(i);
 }
 // Widest run of whole weeks that fits, walking from `from` in direction `dir`.
 const weeksThatFit = (from: number, dir: 1 | -1) => {
 let w = 0, n = 0;
 for (let k = from; k >= 0 && k < weeks.length; k += dir) {
 const add = weeks[k].length * BAR_W + (n > 0 ? GAP : 0);
 if (n > 0 && w + add > chartWidth) break;
 w += add;
 n++;
 }
 return n;
 };
 const maxOffset = Math.max(0, weeks.length - weeksThatFit(0, 1));
 const offset = Math.min(utilWeekOffset, maxOffset);
 const lastWeek = weeks.length - 1 - offset;
 const firstWeek = Math.max(0, lastWeek - weeksThatFit(lastWeek, -1) + 1);

 const bars: Bar[] = [];
 let x = 0;
 for (let k = firstWeek; k <= lastWeek; k++) {
 if (k > firstWeek) x += GAP;
 for (const i of weeks[k]) {
 const s = td.series[i];
 bars.push({ dayMs: s.dayMs, seriesIdx: i, utilization: s.utilization, basis: s.basis, isFuture: false, x });
 x += BAR_W;
 }
 }

 // Future bars only pad the most recent window — paged-back windows are all history.
 if (offset === 0) {
 let prevDayMs = td.series.length > 0 ? td.series.at(-1)!.dayMs : null;
 let dayMs = td.series.length > 0 ? td.series.at(-1)!.dayMs + DAY_MS : Date.now();
 while (dayMs < Date.now() + 400 * DAY_MS) {
 if (!isNonTradingDay(dayMs)) {
 const gap = prevDayMs !== null && dayMs - prevDayMs >= 3 * DAY_MS ? GAP : 0;
 if (x + gap + BAR_W > chartWidth) break;
 x += gap;
 bars.push({ dayMs, seriesIdx: null, utilization: 0, basis: td.currentBasis, isFuture: true, x });
 prevDayMs = dayMs;
 x += BAR_W;
 }
 dayMs += DAY_MS;
 }
 }

 return { bars, vbWidth: x, offset, maxOffset };
 }, [utilizationDataTrading, chartWidth, utilWeekOffset]);

 const [hoveredBarIdxTrading, setHoveredBarIdxTrading] = useState<number | null>(null);
 const [showUtilModal, setShowUtilModal] = useState(false);

 const handleChartMouseMoveTrading = (e: React.MouseEvent<SVGSVGElement>) => {
 if (!displayBars) return;
 const { bars } = displayBars;
 const rect = e.currentTarget.getBoundingClientRect();
 const xVB = e.clientX - rect.left;
 const bar = bars.find(b => xVB >= b.x && xVB < b.x + 5);
 setHoveredBarIdxTrading(bar && !bar.isFuture ? bar.seriesIdx : null);
 };


 const totalCapitalAtRisk = openPositions.reduce((sum, p) => {
 return sum + calcPosition(p).capitalAtRisk;
 }, 0);

 // Basis in effect today (starting basis + applied adjustments) drives capital available.
 const currentBasis = computeCurrentBasis(settings, capitalChanges);

 const cumulativePremium = closedPositions.reduce((sum, p) => {
 const c = calcPosition(p);
 return sum + (c.pnl ?? 0);
 }, 0);

 // Annualized rate: cumulative pnl / basis over time elapsed since the starting week.
 // When capital changes exist, the period is split at each change date and each sub-period
 // is weighted by its own basis so deposits/withdrawals don't distort past returns.
 const annReturnFirstDate = (() => {
 if (settings?.startingWeek) {
 return getWeekStart(new Date(settings.startingWeek +"T12:00:00")).getTime();
 }
 const allDates = closedPositions.map((p) => new Date(p.openedAt).getTime());
 return allDates.length > 0 ? Math.min(...allDates) : null;
 })();

 // Benchmark total return (S&P 500 TR + Nasdaq Composite) over the same window as
 // the account's marked return, for side-by-side comparison.
 const benchmarkStartStr = annReturnFirstDate != null
 ? new Date(annReturnFirstDate).toISOString().slice(0, 10)
 : null;
 const shared = useSharedOptions();
 const { data: benchmarkData } = useApi(
 () => !benchmarkStartStr ? Promise.resolve({ benchmarks: [] })
 : shared ? getSharedOptionsBenchmark(shared.token, benchmarkStartStr)
 : getOptionsBenchmark(benchmarkStartStr),
 [benchmarkStartStr]
 );
 // Benchmark card pagination: measure one page's height so the vertical-slide
 // carousel can translate by exact pixels (all pages share the same structure).
 const [benchPage, setBenchPage] = useState(0);
 const benchTrackRef = useRef<HTMLDivElement>(null);
 const [benchPageH, setBenchPageH] = useState(0);
 useLayoutEffect(() => {
 const first = benchTrackRef.current?.children[0] as HTMLElement | undefined;
 if (first) setBenchPageH(first.offsetHeight);
 }, [benchmarkData]);

 const annReturn = (() => {
 if (!settings?.startingBasis || cumulativePremium === 0 || annReturnFirstDate == null) return null;
 const totalElapsedDays = (Date.now() - annReturnFirstDate) / 86_400_000;
 if (totalElapsedDays < 1) return null;

 // No capital changes — use original simple formula
 const changesAfterStart = capitalChanges.filter(
 (c) => _sessionOpenMs(c.effectiveDate) > annReturnFirstDate
 );
 if (changesAfterStart.length === 0) {
 return (cumulativePremium / settings.startingBasis) * (365 / totalElapsedDays) * 100;
 }

 // Build sub-period boundaries sorted by date
 const sorted = [...changesAfterStart].sort((a, b) => a.effectiveDate.localeCompare(b.effectiveDate));
 const periods: { startMs: number; basis: number }[] = [
 // Number(): startingBasis is a string at runtime (Prisma Decimal); without it
 // `prevBasis + Number(delta)` string-concats into a billion-dollar basis.
 { startMs: annReturnFirstDate, basis: Number(settings.startingBasis) },
];
 for (const c of sorted) {
 const changeMs = _sessionOpenMs(c.effectiveDate);
 const prevBasis = periods[periods.length - 1].basis;
 periods.push({ startMs: changeMs, basis: prevBasis + Number(c.delta) });
 }

 // Sum premium earned in each sub-period weighted by that period's basis
 let totalWeightedReturn = 0;
 for (let i = 0; i < periods.length; i++) {
 const periodStart = periods[i].startMs;
 const periodEnd = i + 1 < periods.length ? periods[i + 1].startMs : Date.now();
 const periodBasis = periods[i].basis;
 if (periodBasis <= 0) continue;

 const periodPremium = closedPositions.reduce((sum, p) => {
 const closeMs = p.closedAt
 ? new Date(p.closedAt).getTime()
 : new Date(p.expirationDate).getTime();
 if (closeMs >= periodStart && closeMs < periodEnd) {
 return sum + (calcPosition(p).pnl ?? 0);
 }
 return sum;
 }, 0);
 totalWeightedReturn += periodPremium / periodBasis;
 }

 return totalWeightedReturn * (365 / totalElapsedDays) * 100;
 })();

 // Live P&L of open positions (mark-to-market against current premium).
 // Matches the per-row livePnl used in OpenPositionsTable's footer.
 const totalLivePnl = openPositions.reduce<number | null>((acc, p) => {
 const curPrem = p.currentPremiumPerShare ?? null;
 if (curPrem == null || p.excludeFromLivePnl) return acc;
 const pnl = (p.premiumPerShare - curPrem) * 100 * p.contracts - (p.feesOpen ?? 0);
 return (acc ?? 0) + pnl;
 }, null);

 // Total current return: realized premium + live P&L of open positions +
 // underlying P&L (realized + unrealized from assigned lots).
 const totalMarkedPnl =
 cumulativePremium + (totalLivePnl ?? 0) + (totalUnrealizedPnl ?? 0) + (totalRealizedPnl ?? 0);

 // % return on the capital base, as a true time-weighted return.
 // We chain per-period returns split at each basis adjustment. Each period's NAV
 // is pinned at its boundaries using the stored mark-to-market snapshot, so a
 // deposit is treated as a flow (never a gain) and the % always shares the sign
 // of the dollar figure. Requires every boundary to carry a snapshot; otherwise
 // (older rows / market data unavailable) we fall back to a plain ratio.
 const markedReturnPct = (() => {
 if (!settings?.startingBasis || annReturnFirstDate == null) return null;

 const currentBasis = computeCurrentBasis(settings, capitalChanges);
 const fallback = () =>
 currentBasis != null && currentBasis > 0 ? (totalMarkedPnl / currentBasis) * 100 : null;

 const boundaries = capitalChanges
 .filter((c) => _sessionOpenMs(c.effectiveDate) > annReturnFirstDate)
 .sort((a, b) => a.effectiveDate.localeCompare(b.effectiveDate));

 // No adjustments → plain markedPnl / startingBasis (== fallback on starting basis).
 if (boundaries.length === 0) {
 return settings.startingBasis > 0 ? (totalMarkedPnl / settings.startingBasis) * 100 : null;
 }
 // Any boundary missing its NAV snapshot → can't chain accurately; fall back.
 if (boundaries.some((c) => c.unrealizedSnapshot == null)) return fallback();

 // Current unrealized mark (open-option live P&L + assigned-share unrealized).
 // Realized dispositions are attributed by sale date below, not counted here.
 const uNow = (totalLivePnl ?? 0) + (totalUnrealizedPnl ?? 0);

 // Periods: each starts at a boundary (or the window start) and carries the
 // basis in effect and the unrealized mark at its start (0 before any holdings).
 const periods: { startMs: number; basis: number; uStart: number }[] = [
 // Number(): startingBasis arrives as a string (Prisma Decimal), so without
 // coercion `prev.basis + delta` would string-concat into a billion-dollar basis.
 { startMs: annReturnFirstDate, basis: Number(settings.startingBasis), uStart: 0 },
 ];
 for (const c of boundaries) {
 const changeMs = _sessionOpenMs(c.effectiveDate);
 const prev = periods[periods.length - 1];
 periods.push({ startMs: changeMs, basis: prev.basis + Number(c.delta), uStart: Number(c.unrealizedSnapshot) });
 }

 const realizedInRange = (startMs: number, endMs: number) => {
 const premium = closedPositions.reduce((sum, p) => {
 const closeMs = p.closedAt
 ? new Date(p.closedAt).getTime()
 : new Date(p.expirationDate).getTime();
 return closeMs >= startMs && closeMs < endMs ? sum + (calcPosition(p).pnl ?? 0) : sum;
 }, 0);
 const disp = realizedRows.reduce((sum, r) => {
 const saleMs = _sessionOpenMs(r.saleDate);
 return saleMs >= startMs && saleMs < endMs ? sum + r.realizedPnl : sum;
 }, 0);
 return premium + disp;
 };

 // We assume premium and capital gains are withdrawn rather than left to
 // compound, so each period's return is measured against the contributed basis
 // in effect — prior gains never inflate a later period's denominator.
 let chained = 1;
 for (let i = 0; i < periods.length; i++) {
 const periodStart = periods[i].startMs;
 const periodEnd = i + 1 < periods.length ? periods[i + 1].startMs : Date.now();
 const uStart = periods[i].uStart;
 const uEnd = i + 1 < periods.length ? periods[i + 1].uStart : uNow;

 // Period gain = realized cash in the window + change in unrealized mark.
 const gain = realizedInRange(periodStart, periodEnd) + (uEnd - uStart);
 const basis = periods[i].basis;
 if (basis > 0) chained *= 1 + gain / basis;
 }

 return (chained - 1) * 100;
 })();

 return (
 <>
 <div className="grid grid-cols-4 gap-4">
 {/* Capital at Risk */}
 <Card className="p-6">
 <SectionLabel>Capital at Risk</SectionLabel>
 <div className="flex items-end mt-1">
 <div className="flex-1 min-w-0">
 <p className="tp-stat truncate">
 {totalCapitalAtRisk > 0 ?`$${totalCapitalAtRisk.toLocaleString("en-US", { maximumFractionDigits: 0 })}` :"—"}
 </p>
 <p className="tp-caption mt-0.5 truncate">
 {openPositions.length > 0 ?`${openPositions.length} open position${openPositions.length !== 1 ?"s" :""}` :"No open positions"}
 </p>
 </div>
 {currentBasis != null && (
 <>
 <div className="w-px bg-border self-stretch shrink-0" />
 <div className="flex-1 min-w-0 pl-3">
 <p className="tp-stat truncate text-ink-3">
 {`$${(currentBasis - totalCapitalAtRisk).toLocaleString("en-US", { maximumFractionDigits: 0 })}`}
 </p>
 <p className="tp-caption mt-0.5">capital available</p>
 </div>
 </>
 )}
 </div>
 </Card>

 {/* Capital Utilization — 3-card-wide module beside Capital at Risk */}
 {utilizationDataTrading && utilizationDataTrading.series.length > 0 && (
 <Card className="p-6 col-span-3 flex items-start">
 <div className="shrink-0 w-1/3">
 <span className="flex items-center gap-1">
 <SectionLabel as="span">Capital Utilization</SectionLabel>
 <button
 onClick={() => setShowUtilModal(true)}
 className="inline-flex items-center text-muted-foreground hover:text-foreground"
 title="How is this calculated?"
 >
 <Info className="h-3 w-3" />
 </button>
 {displayBars && (
 <ChartPager
 offset={displayBars.offset}
 maxOffset={displayBars.maxOffset}
 onChange={(next) => { setHoveredBarIdxTrading(null); setUtilWeekOffset(next); }}
 unit="weeks"
 />
 )}
 </span>
 <p className="tp-stat mt-1">
 {utilizationDataTrading.overallRate != null ? fmtPct(utilizationDataTrading.overallRate) :"—"}
 </p>
 {settings?.startingWeek && (() => {
 const fmt = (d: Date) => d.toLocaleDateString("en-US", { month:"numeric", day:"numeric", year:"2-digit" });
 const start = getWeekStart(new Date(settings.startingWeek +"T12:00:00"));
 return <p className="tp-caption mt-0.5">{fmt(start)} to {fmt(new Date())}</p>;
 })()}
 </div>
 {/* ref always mounts so ResizeObserver can measure before displayBars computes */}
 <div className="flex-1 min-w-0 relative" ref={chartContainerRef}>
 {displayBars && (
 <svg
 viewBox={`0 0 ${displayBars.vbWidth} 66`}
 width={displayBars.vbWidth}
 height="66"
 onMouseMove={handleChartMouseMoveTrading}
 onMouseLeave={() => setHoveredBarIdxTrading(null)}
 >
 {displayBars.bars.map((bar, i) => {
 const absMax = utilizationDataTrading.absMax;
 // Gray track height encodes the basis in effect that day; fills are deployed dollars.
 const bgH = (bar.basis / absMax) * 66;
 const fillH = bar.isFuture ? 0 : Math.min((bar.utilization * bar.basis / absMax) * 66, 66);
 const isHovered = bar.seriesIdx !== null && hoveredBarIdxTrading === bar.seriesIdx;
 const isOver = bar.utilization > 1;
 const dimmed = hoveredBarIdxTrading !== null && !isHovered;
 const s = bar.seriesIdx !== null ? utilizationDataTrading.series[bar.seriesIdx] : null;
 const cspH = s ? Math.min((s.cspDeployed / absMax) * 66, fillH) : 0;
 const ccH = fillH - cspH;
 // Over-100% days render in two ambers (darker = CSP, mirroring violet under
 // blue); the hovered bar reverts to violet/blue to match the tooltip lines.
 const amber = isOver && !isHovered;
 return (
 <g key={i}>
 <rect x={bar.x} y={66 - bgH} width={5} height={bgH} fill="var(--color-border)" opacity={bar.isFuture ? 0.5 : 1} />
 {!bar.isFuture && cspH > 0 && (
 <rect x={bar.x} y={66 - cspH} width={5} height={cspH}
 fill={amber ?"var(--color-warn-mid)" :"var(--color-violet)"} opacity={dimmed ? 0.4 : 1}
 />
 )}
 {!bar.isFuture && ccH > 0 && (
 <rect x={bar.x} y={66 - fillH} width={5} height={ccH}
 fill={amber ?"var(--color-warn)" :"var(--color-blue)"} opacity={dimmed ? 0.4 : 1}
 />
 )}
 </g>
 );
 })}
 </svg>
 )}
 {displayBars && hoveredBarIdxTrading !== null && utilizationDataTrading.series[hoveredBarIdxTrading] && (() => {
 const bar = utilizationDataTrading.series[hoveredBarIdxTrading];
 const hovBar = displayBars.bars.find(b => b.seriesIdx === hoveredBarIdxTrading);
 if (!hovBar) return null;
 const leftPx =`${hovBar.x + 2}px`;
 const label = new Date(bar.dayMs).toLocaleDateString("en-US", { month:"short", day:"numeric" });
 return (
 <div
 className="absolute bottom-[calc(100%+6px)] pointer-events-none z-[60] flex flex-col items-center"
 style={{ left: leftPx, transform:"translateX(-50%)" }}
 >
 <div className="rounded border border-border bg-background p-2 text-xs shadow-md whitespace-nowrap">
 <p className="font-medium mb-1">{label} — <span className={bar.utilization > 1 ?"text-warn" : undefined}>{(bar.utilization * 100).toFixed(1)}%</span></p>
 {bar.ccDeployed > 0 && <p style={{ color:"var(--color-blue)" }}>CC: ${Math.round(bar.ccDeployed).toLocaleString()} ({(bar.ccDeployed / bar.basis * 100).toFixed(1)}%)</p>}
 {bar.cspDeployed > 0 && <p style={{ color:"var(--color-violet)" }}>CSP: ${Math.round(bar.cspDeployed).toLocaleString()} ({(bar.cspDeployed / bar.basis * 100).toFixed(1)}%)</p>}
 </div>
 <div className="w-px h-1.5 bg-border" />
 </div>
 );
 })()}
 </div>
 </Card>
 )}
 </div>

 {/* Row 2: cumulative / underlying / marked totals / benchmark */}
 <div className="grid grid-cols-4 gap-4">
 {/* Cumulative Premium — split cumulative total / annualized ROR */}
 <Card className="p-6">
 <div className="flex items-center gap-1.5">
 <SectionLabel as="span">Cumulative Premium</SectionLabel>
 <InfoHint>
 Premium collected on positions that have been <span className="font-medium text-foreground">closed</span>
 </InfoHint>
 </div>
 <div className="flex items-end mt-1">
 <div className="flex-1 min-w-0">
 <p className={`tp-stat truncate ${cumulativePremium >= 0 ?"text-up" :"text-down"}`}>
 {`$${fmtUSD(cumulativePremium)}`}
 </p>
 <p className="tp-caption mt-0.5 truncate">
 {annReturnFirstDate != null ?`since ${fmtDateTimeShort(new Date(annReturnFirstDate).toISOString())}` :"—"}
 </p>
 </div>
 <div className="w-px bg-border self-stretch shrink-0" />
 <div className="flex-1 min-w-0 pl-3">
 <p className={`tp-stat truncate ${annReturn != null ? (annReturn >= (settings?.targetReturn ?? 0) * 100 ?"text-up" :"text-warn") :""}`}>
 {annReturn != null ? fmtPct(annReturn) :"—"}
 </p>
 <p className="tp-caption mt-0.5">Annualized ROR</p>
 </div>
 </div>
 </Card>

 {/* Underlying P&L — unrealized and realized from assigned lots */}
 <Card className="p-6">
 <div className="flex items-center gap-1.5">
 <SectionLabel as="span">Underlying P&L</SectionLabel>
 <InfoHint>
 Current gain or loss of shares that have been assigned from a put
 </InfoHint>
 </div>
 <div className="flex items-end mt-1">
 <div className="flex-1 min-w-0">
 <p className={`tp-stat truncate ${totalUnrealizedPnl != null && totalUnrealizedPnl !== 0 ? (totalUnrealizedPnl >= 0 ?"text-up" :"text-down") :""}`}>
 {totalUnrealizedPnl != null
 ?`${totalUnrealizedPnl >= 0 ?"+" :"−"}$${fmtUSD(Math.abs(totalUnrealizedPnl))}`
 :"—"}
 </p>
 <p className="tp-caption mt-0.5">Unrealized</p>
 </div>
 <div className="w-px bg-border self-stretch shrink-0" />
 <div className="flex-1 min-w-0 pl-3">
 <p className={`tp-stat truncate ${totalRealizedPnl != null && totalRealizedPnl !== 0 ? (totalRealizedPnl >= 0 ?"text-up" :"text-down") :""}`}>
 {totalRealizedPnl != null
 ?`${totalRealizedPnl >= 0 ?"+" :"−"}$${fmtUSD(Math.abs(totalRealizedPnl))}`
 :"—"}
 </p>
 <p className="tp-caption mt-0.5">Realized</p>
 </div>
 </div>
 </Card>

 {/* Total Marked P&L — total current return / time-weighted % on basis */}
 <Card className="p-6">
 <div className="flex items-center gap-1.5">
 <SectionLabel as="span">Total Marked P&L</SectionLabel>
 <InfoHint>
 Rollup of premium collected, current P&L of open positions, and total P&L of underlying shares. Positions flagged <span className="font-medium text-foreground">Exclude from Total Live P&L</span> in their edit modal are left out of the open-position mark. The % is a <span className="font-medium text-foreground">time-weighted return on basis</span> (chained across any basis adjustments so deposits aren't counted as gains) and is <span className="font-medium text-foreground">not</span> annualized.
 {capitalChanges.some((c) => c.snapshotExcludesOptions) && (
 <span className="block mt-1">Note: a back-dated basis adjustment valued only assigned shares at that date, excluding open-option P&L.</span>
 )}
 </InfoHint>
 </div>
 <div className="flex items-end mt-1">
 <div className="flex-1 min-w-0">
 <p className={`tp-stat truncate ${totalMarkedPnl !== 0 ? (totalMarkedPnl >= 0 ?"text-up" :"text-down") :""}`}>
 {`${totalMarkedPnl >= 0 ?"+" :"−"}$${fmtUSD(Math.abs(totalMarkedPnl))}`}
 </p>
 <p className="tp-caption mt-0.5">Total current return</p>
 </div>
 <div className="w-px bg-border self-stretch shrink-0" />
 <div className="flex-1 min-w-0 pl-3">
 <p className={`tp-stat truncate ${markedReturnPct != null && markedReturnPct !== 0 ? (markedReturnPct >= 0 ?"text-up" :"text-down") :""}`}>
 {markedReturnPct != null ? fmtPct(markedReturnPct) :"—"}
 </p>
 <p className="tp-caption mt-0.5">Return on basis</p>
 </div>
 </div>
 </Card>

 {/* Benchmark Performance — paginated total return of 4 indices since start date */}
 <Card className="p-6">
 <div className="flex items-center gap-1.5">
 <SectionLabel as="span">Benchmark Performance</SectionLabel>
 <InfoHint>
 Compare performance since your start date to the S&P 500 (<span className="font-medium text-foreground">^SP500TR</span>), Nasdaq Composite (<span className="font-medium text-foreground">^IXIC</span>), CBOE PutWrite (<span className="font-medium text-foreground">^PUT</span>), and BuyWrite (<span className="font-medium text-foreground">^BXM</span>) indices.
 </InfoHint>
 </div>
 {(() => {
 const pct = (symbol: string) => benchmarkData?.benchmarks.find((b) => b.symbol === symbol)?.pctChange ?? null;
 const cls = (v: number | null) => v != null && v !== 0 ? (v >= 0 ?"text-up" :"text-down") :"";
 const renderStat = (symbol: string, label: string, padLeft: boolean) => {
 const v = pct(symbol);
 return (
 <div className={cn("flex-1 min-w-0", padLeft &&"pl-3")}>
 <p className={`tp-stat truncate ${cls(v)}`}>{v != null ? fmtPct(v) :"—"}</p>
 <p className="tp-caption mt-0.5 whitespace-nowrap">{label}</p>
 </div>
 );
 };
 return (
 <>
 {/* Even split like the other cards; the centered chevron floats over the gutter */}
 <div className="overflow-hidden mt-1" style={{ height: benchPageH || undefined }}>
 <div
 ref={benchTrackRef}
 className="transition-transform duration-300 ease-out"
 style={{ transform:`translateY(-${benchPage * benchPageH}px)` }}
 >
 {BENCHMARK_LAYOUT.map((pair, i) => (
 <div key={i} className="flex items-end">
 {renderStat(pair[0].symbol, pair[0].label, false)}
 <div className="w-px bg-border self-stretch shrink-0" />
 {renderStat(pair[1].symbol, pair[1].label, true)}
 </div>
 ))}
 </div>
 </div>
 {/* Single toggle chevron, vertically centered in the whole card */}
 <button
 type="button"
 onClick={() => setBenchPage((p) => (p === 0 ? 1 : 0))}
 className="absolute right-4 top-1/2 -translate-y-1/2 text-muted-foreground/60 hover:text-foreground transition-colors"
 aria-label={benchPage === 0 ?"Show more benchmarks" :"Show previous benchmarks"}
 >
 {benchPage === 0
 ? <ChevronDown className="h-3.5 w-3.5" />
 : <ChevronUp className="h-3.5 w-3.5" />}
 </button>
 </>
 );
 })()}
 </Card>
 </div>

 {showUtilModal && (
 <div
 className="fixed inset-0 z-50 flex items-center justify-center bg-background/80 backdrop-blur-sm p-4"
 onClick={() => setShowUtilModal(false)}
 >
 <div
 className="relative max-h-[85vh] w-full max-w-lg overflow-y-auto rounded-xl border border-border bg-card p-6 shadow-xl"
 onClick={(e) => e.stopPropagation()}
 >
 <button
 onClick={() => setShowUtilModal(false)}
 className="absolute right-4 top-4 rounded-sm p-1 text-muted-foreground opacity-70 hover:opacity-100 hover:bg-muted"
 >
 <X className="h-4 w-4" />
 </button>

 <h3 className="mb-1 tp-panel-title">How Capital Utilization is calculated</h3>
 <p className="mb-5 tp-caption">
 Measures how actively your available options capital was deployed in positions, counting only NYSE trading hours (9:30 AM – 4:00 PM ET, excluding weekends and market holidays).
 </p>

 <div className="space-y-5">
 <section>
 <h4 className="mb-1.5 font-semibold text-foreground">The formula</h4>
 <p className="text-muted-foreground leading-relaxed">
 For each trading day: (Σ capital × minutes deployed per position) ÷ (available basis × trading minutes that day). The overall percentage aggregates this ratio across the full period since your Starting Week.
 </p>
 </section>

 <section>
 <h4 className="mb-1.5 font-semibold text-foreground">Available basis</h4>
 <p className="text-muted-foreground leading-relaxed">
 Uses your Starting Basis from Settings, adjusted over time by any dated Basis Adjustments you've recorded. Each bar's gray background is scaled to the basis in effect that day, so the track steps up or down when you record an adjustment.
 </p>
 </section>

 <section>
 <h4 className="mb-1.5 font-semibold text-foreground">Above 100%</h4>
 <p className="text-muted-foreground leading-relaxed">
 A day exceeds 100% when capital deployed exceeds your available basis — for example, when using margin. The colored fill rises above its gray track and the bar appears in amber — darker amber for cash-secured puts, lighter for covered calls. Hovering the bar shows it in the usual violet and blue.
 </p>
 </section>
 </div>
 </div>
 </div>
 )}
 </>
 );
}

// ── Option Screener ────────────────────────────────────────────────────────────

const DEFAULT_PARAMS: ScreenerParams = {
 tickers: [],
 optionType:"PUT",
 minDTE: 0,
 maxDTE: 7,
 minDelta: 0.10,
 maxDelta: 0.30,
 minOI: undefined,
 minVolume: undefined,
};

function OptionScreener({ trackedTickers, holdingTickers, recentTickers, onDraftCreated }: {
 trackedTickers: OptionsTicker[];
 holdingTickers: string[];
 recentTickers: string[];
 onDraftCreated: (ticker: string, underlyingPrice: number | null) => void;
}) {
 const [isOpen, setIsOpen] = useState(false);
 const [params, setParams] = useState<ScreenerParams>(DEFAULT_PARAMS);
 const [tickerInput, setTickerInput] = useState("");
 const [results, setResults] = useState<ScreenerResult[] | null>(null);
 const [earningsMap, setEarningsMap] = useState<Record<string, EarningsInfo | null>>({});
 const [highlightedRows, setHighlightedRows] = useState<Set<number>>(new Set());
 const [contractsMap, setContractsMap] = useState<Map<number, number>>(new Map());
 const [addingRow, setAddingRow] = useState<number | null>(null);
 const [addedRows, setAddedRows] = useState<Set<number>>(new Set());
 const [loading, setLoading] = useState(false);
 const [error, setError] = useState<string | null>(null);

 const setParam = <K extends keyof ScreenerParams>(k: K, v: ScreenerParams[K]) =>
 setParams((p) => ({ ...p, [k]: v }));

 const addTicker = (sym: string) => {
 const upper = sym.trim().toUpperCase();
 if (!upper || params.tickers.includes(upper)) return;
 setParam("tickers", [...params.tickers, upper]);
 setTickerInput("");
 };

 const removeTicker = (sym: string) =>
 setParam("tickers", params.tickers.filter((t) => t !== sym));

 const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
 if (e.key ==="Enter" || e.key ===",") {
 e.preventDefault();
 addTicker(tickerInput);
 }
 };

 const handleRun = async () => {
 if (params.tickers.length === 0) return;
 setLoading(true);
 setError(null);
 setResults(null);
 try {
 const data = await runOptionsScreener(params);
 setResults(data);
 setHighlightedRows(new Set());
 setContractsMap(new Map());
 setAddedRows(new Set());
 // Non-blocking: results render regardless of whether earnings resolve.
 getOptionsEarnings(params.tickers, localToday())
 .then(setEarningsMap)
 .catch(() => setEarningsMap({}));
 } catch (e) {
 setError(e instanceof Error ? e.message :"Screener failed");
 } finally {
 setLoading(false);
 }
 };

 const handleAddDraft = async (r: ScreenerResult, rowIdx: number) => {
 const contracts = contractsMap.get(rowIdx) ?? 1;
 setAddingRow(rowIdx);
 try {
 let ticker = trackedTickers.find((t) => t.symbol === r.ticker);
 if (!ticker) {
 ticker = await createOptionsTicker({ symbol: r.ticker });
 }
 await createOptionsPosition({
 tickerId: ticker.id,
 optionType: r.optionType,
 strikePrice: r.strike,
 expirationDate: r.expiration,
 openedAt: new Date().toISOString(),
 contracts,
 premiumPerShare: r.last ?? 0,
 currentPremiumPerShare: r.last ?? undefined,
 stockPriceAtOpen: r.underlyingPrice ?? undefined,
 deltaAtOpen: r.delta ?? undefined,
 deltaAtOpenCapturedAt: new Date().toISOString(),
 isDraft: true,
 });
 setAddedRows((prev) => new Set(prev).add(rowIdx));
 onDraftCreated(r.ticker, r.underlyingPrice);
 } catch {
 // leave button in normal state; user can retry
 } finally {
 setAddingRow(null);
 }
 };

 // Results arrive sorted ticker → expiration → strike, so the first row whose
 // expiry clears the earnings call is where that ticker's warning belongs —
 // every row below it carries the same risk.
 const earningsBanners = useMemo(() => {
 const banners = new Map<number, EarningsInfo>();
 if (!results) return banners;
 const flagged = new Set<string>();
 results.forEach((r, i) => {
 if (flagged.has(r.ticker)) return;
 const e = earningsMap[r.ticker.toUpperCase()] ?? null;
 if (!earningsBeforeExpiry(e, r.expiration)) return;
 flagged.add(r.ticker);
 banners.set(i, e!);
 });
 return banners;
 }, [results, earningsMap]);

 const suggestedHoldingTickers = holdingTickers.filter((s) => !params.tickers.includes(s));
 const suggestedRecentTickers = recentTickers.filter((s) => !params.tickers.includes(s));

 return (
 <Card>
 {/* Header */}
 <button
 type="button"
 className="flex w-full items-center justify-between px-4 py-3 text-left hover:bg-muted transition-colors rounded-t-lg"
 onClick={() => setIsOpen((o) => !o)}
 >
 <div className="flex items-center gap-2">
 <ScanSearch className="h-4 w-4 text-muted-foreground" />
 <SectionLabel as="span">Option Screener</SectionLabel>
 {results != null && !loading && (
 <span className="ml-2 inline-flex items-center justify-center rounded-full bg-primary/10 text-primary text-xs px-1.5 py-0.5 font-medium">
 {results.length} result{results.length !== 1 ?"s" :""}
 </span>
 )}
 </div>
 {isOpen ? <ChevronUp className="h-4 w-4 text-muted-foreground" /> : <ChevronDown className="h-4 w-4 text-muted-foreground" />}
 </button>

 {isOpen && (
 <div className="border-t border-border">
 {/* Filter controls */}
 <div className="px-4 py-4 space-y-4">
 {/* Tickers */}
 <div>
 <div className="flex items-center justify-between mb-1">
 <label>Tickers</label>
 {params.tickers.length > 0 && (
 <label className="text-right">
 Screening {params.tickers.length} ticker{params.tickers.length !== 1 ?"s" :""} — one API call per expiration date.
 </label>
 )}
 </div>
 <div className="flex flex-wrap gap-1.5 items-center min-h-[38px] rounded-md border border-border bg-[rgba(255,255,255,0.78)] shadow-[var(--shadow-input)] px-3 py-2 focus-within:border-primary focus-within:shadow-[var(--shadow-focus-ring)] transition-[border-color,box-shadow] duration-[120ms]">
 {params.tickers.map((sym) => (
 <span key={sym} className="inline-flex items-center gap-1 rounded bg-primary/10 px-1.5 py-0.5 text-xs font-medium text-primary">
 {sym}
 <button type="button" onClick={() => removeTicker(sym)} className="hover:text-down transition-colors">
 <X className="h-3 w-3" />
 </button>
 </span>
 ))}
 <input
 value={tickerInput}
 onChange={(e) => setTickerInput(e.target.value.toUpperCase())}
 onKeyDown={handleKeyDown}
 onBlur={() => tickerInput && addTicker(tickerInput)}
 placeholder={params.tickers.length === 0 ?"Type ticker + Enter…" :""}
 className="flex-1 min-w-[100px] outline-none placeholder:text-muted-foreground"
 style={{ background:"transparent", border:"none", boxShadow:"none", borderRadius: 0, padding: 0 }}
 />
 </div>
 {/* Quick-add: current holdings (uncovered), then recently traded */}
 {(suggestedHoldingTickers.length > 0 || suggestedRecentTickers.length > 0) && (
 <div className="flex flex-wrap items-center gap-1 pt-2">
 {suggestedHoldingTickers.map((sym) => (
 <button
 key={sym}
 type="button"
 onClick={() => addTicker(sym)}
 className="rounded border border-border px-1.5 py-0.5 tp-caption hover:border-primary hover:text-primary transition-colors"
 >
 + {sym}
 </button>
 ))}
 {suggestedHoldingTickers.length > 0 && suggestedRecentTickers.length > 0 && (
 <span className="h-4 w-px bg-border mx-1" />
 )}
 {suggestedRecentTickers.map((sym) => (
 <button
 key={sym}
 type="button"
 onClick={() => addTicker(sym)}
 className="rounded border border-border px-1.5 py-0.5 tp-caption hover:border-primary hover:text-primary transition-colors"
 >
 + {sym}
 </button>
 ))}
 </div>
 )}
 </div>

 {/* Row: option type + DTE + delta + OI + volume + strike (single ticker) */}
 <div className="flex flex-wrap items-end gap-6">
 {/* Option Type */}
 <div>
 <label className="block text-xs font-medium mb-1">Type</label>
 <div className="flex gap-1">
 {(["PUT","CALL","BOTH"] as const).map((t) => (
 <button
 key={t}
 type="button"
 onClick={() => setParam("optionType", t)}
 className={cn(
"rounded px-3 py-2 font-medium border transition-colors",
 params.optionType === t
 ?"bg-primary text-primary-foreground border-primary"
 :"border-border text-muted-foreground hover:border-primary hover:text-primary"
 )}
 >
 {t ==="BOTH" ?"Both" : t}
 </button>
 ))}
 </div>
 </div>

 {/* DTE */}
 <div>
 <div className="flex items-baseline gap-2 mb-1">
 <label className="text-xs font-medium">DTE Range</label>
 {(params.minDTE != null || params.maxDTE != null) && (
 <button
 type="button"
 onClick={() => { setParam("minDTE", undefined); setParam("maxDTE", undefined); }}
 className="text-xs text-primary hover:text-primary/80 transition-colors"
 >
 clear
 </button>
 )}
 </div>
 <div className="flex items-center gap-1.5">
 <input
 type="number"
 value={params.minDTE ?? ""}
 min={0}
 onFocus={(e) => e.target.select()}
 onChange={(e) => { const v = e.target.value; setParam("minDTE", v === "" ? undefined : Math.max(0, parseInt(v) || 0)); }}
 className="w-16 rounded-md border border-border bg-background px-3 py-2 text-center [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
 />
 <span className="text-muted-foreground text-xs shrink-0">–</span>
 <input
 type="number"
 value={params.maxDTE ?? ""}
 min={0}
 onFocus={(e) => e.target.select()}
 onChange={(e) => { const v = e.target.value; setParam("maxDTE", v === "" ? undefined : Math.max(0, parseInt(v) || 0)); }}
 className="w-16 rounded-md border border-border bg-background px-3 py-2 text-center [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
 />
 </div>
 </div>

 {/* Delta */}
 <div>
 <div className="flex items-baseline gap-2 mb-1">
 <label className="text-xs font-medium">Delta Range</label>
 {(params.minDelta != null || params.maxDelta != null) && (
 <button
 type="button"
 onClick={() => { setParam("minDelta", undefined); setParam("maxDelta", undefined); }}
 className="text-xs text-primary hover:text-primary/80 transition-colors"
 >
 clear
 </button>
 )}
 </div>
 <div className="flex items-center gap-1.5">
 <input
 type="number"
 value={params.minDelta ?? ""}
 min={0}
 max={1}
 step={0.01}
 onFocus={(e) => e.target.select()}
 onChange={(e) => { const v = e.target.value; setParam("minDelta", v === "" ? undefined : Math.min(1, Math.max(0, parseFloat(v) || 0))); }}
 className="w-16 rounded-md border border-border bg-background px-3 py-2 text-center [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
 />
 <span className="text-muted-foreground text-xs shrink-0">–</span>
 <input
 type="number"
 value={params.maxDelta ?? ""}
 min={0}
 max={1}
 step={0.01}
 onFocus={(e) => e.target.select()}
 onChange={(e) => { const v = e.target.value; setParam("maxDelta", v === "" ? undefined : Math.min(1, Math.max(0, parseFloat(v) || 0))); }}
 className="w-16 rounded-md border border-border bg-background px-3 py-2 text-center [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
 />
 </div>
 </div>

 {/* Strike Price — only when exactly 1 ticker */}
 {params.tickers.length === 1 && (
 <div>
 <div className="flex items-baseline gap-2 mb-1">
 <label className="text-xs font-medium">Strike Price</label>
 {(params.strikeMin != null || params.strikeMax != null) && (
 <button
 type="button"
 onClick={() => { setParam("strikeMin", undefined); setParam("strikeMax", undefined); }}
 className="text-xs text-primary hover:text-primary/80 transition-colors"
 >
 clear
 </button>
 )}
 </div>
 <div className="flex items-center gap-1.5">
 <input
 type="number"
 value={params.strikeMin ?? ""}
 min={0}
 step={0.5}
 placeholder="min"
 onFocus={(e) => e.target.select()}
 onChange={(e) => { const v = e.target.value; setParam("strikeMin", v === "" ? undefined : Math.max(0, parseFloat(v) || 0)); }}
 className="w-16 rounded-md border border-border bg-background px-3 py-2 text-center [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
 />
 <span className="text-muted-foreground text-xs shrink-0">–</span>
 <input
 type="number"
 value={params.strikeMax ?? ""}
 min={0}
 step={0.5}
 placeholder="max"
 onFocus={(e) => e.target.select()}
 onChange={(e) => { const v = e.target.value; setParam("strikeMax", v === "" ? undefined : Math.max(0, parseFloat(v) || 0)); }}
 className="w-16 rounded-md border border-border bg-background px-3 py-2 text-center [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
 />
 </div>
 </div>
 )}

 {/* Run button — pushed to the right end of the filter row */}
 <div className="flex items-end ml-auto">
 <Button
 onClick={handleRun}
 disabled={loading || params.tickers.length === 0}
 >
 <Search className="h-4 w-4" />
 {loading ?"Scanning…" :"Run Screener"}
 </Button>
 </div>
 </div>
 </div>

 {/* Results */}
 {error && (
 <div className="mx-4 mb-4 rounded-md border border-down/30 bg-down/10 px-3 py-2 text-down">
 {error}
 </div>
 )}

 {results != null && !loading && (
 results.length === 0 ? (
 <div className="px-4 pb-4 text-muted-foreground">
 No options matched your filters.
 </div>
 ) : (
 <div className="overflow-x-auto border-t border-border mt-2">
 <table className="w-full text-13">
 <thead>
 <tr className="border-b border-border">
 <th className="pl-4 pr-2 py-2 text-left tp-table-header whitespace-nowrap">Ticker</th>
 <th className="px-2 py-2 text-left tp-table-header whitespace-nowrap">Type</th>
 <th className="px-2 py-2 text-left tp-table-header whitespace-nowrap">Exp</th>
 <th className="px-2 py-2 text-right tp-table-header whitespace-nowrap">DTE</th>
 <th className="px-2 py-2 text-right tp-table-header whitespace-nowrap">Strike</th>
 <th className="px-2 py-2 text-right tp-table-header whitespace-nowrap">Underlying</th>
 <th className="px-2 py-2 text-right tp-table-header whitespace-nowrap">% to Strike</th>
 <th className="px-2 py-2 text-right tp-table-header whitespace-nowrap">Delta</th>
 <th className="px-2 py-2 text-right tp-table-header whitespace-nowrap">IV</th>
 <th className="px-2 py-2 text-right tp-table-header whitespace-nowrap">Last</th>
 <th className="px-2 py-2 text-right tp-table-header whitespace-nowrap">Bid / Ask</th>
 <th className="px-2 py-2 text-right tp-table-header whitespace-nowrap">Ann. Return</th>
 <th className="px-2 py-2 text-right tp-table-header whitespace-nowrap">OI</th>
 <th className="px-2 py-2 text-right tp-table-header whitespace-nowrap">Volume</th>
 <th className="px-2 py-2 text-center tp-table-header whitespace-nowrap">Contracts</th>
 <th className="px-2 py-2"></th>
 </tr>
 </thead>
 <tbody>
 {results.map((r, i) => {
 const pctToStrike = r.underlyingPrice != null
 ? ((r.strike - r.underlyingPrice) / r.underlyingPrice) * 100
 : null;
 const annReturnDenominator = r.optionType ==="CALL"
 ? r.underlyingPrice
 : r.strike;
 // Price the return off the bid/ask mark, not the last trade — on thin strikes
 // `last` can be hours old and far outside the current quote. Fall back to
 // `last` only when the chain comes back without a two-sided quote.
 const mark = r.bid != null && r.ask != null && r.ask > 0
 ? (r.bid + r.ask) / 2
 : r.last;
 const annReturn = mark != null && mark > 0 && r.dte > 0 && annReturnDenominator != null && annReturnDenominator > 0
 ? (mark / annReturnDenominator) * (365 / r.dte) * 100
 : null;
 const isHighlighted = highlightedRows.has(i);
 const toggleHighlight = () =>
 setHighlightedRows((prev) => {
 const next = new Set(prev);
 if (next.has(i)) next.delete(i); else next.add(i);
 return next;
 });
 const banner = earningsBanners.get(i);
 return (
 <React.Fragment key={i}>
 {banner && (
 <tr className="border-b border-border bg-row-warn">
 <td colSpan={16} className="px-4 py-2">
 <div className="flex items-center gap-2 text-xs text-warn-deep">
 <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
 <span>Warning: {earningsWarningText(banner)}</span>
 </div>
 </td>
 </tr>
 )}
 <tr
 onClick={toggleHighlight}
 className={cn(
"border-b border-border transition-colors whitespace-nowrap cursor-pointer",
 isHighlighted ?"bg-row-accent hover:bg-row-accent-hover" :"hover:bg-muted"
 )}
 >
 <td className="pl-4 pr-2 py-2 font-bold font-mono">{r.ticker}</td>
 <td className="px-2 py-2">
 <span className={cn(
"inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium",
 r.optionType ==="PUT" ?"bg-violet-soft text-violet-deep" :"bg-blue-soft text-blue-deep"
 )}>
 {r.optionType}
 </span>
 </td>
 <td className="px-2 py-2 text-muted-foreground">{fmtDate(r.expiration)}</td>
 <td className="px-2 py-2 text-right tabular-nums font-mono">{r.dte}d</td>
 <td className="px-2 py-2 text-right tp-numeric">${r.strike.toFixed(2)}</td>
 <td className="px-2 py-2 text-right tabular-nums font-mono text-muted-foreground">
 {r.underlyingPrice != null ?`$${r.underlyingPrice.toFixed(2)}` :"—"}
 </td>
 <td className={cn("px-2 py-2 text-right tabular-nums font-mono", pctToStrike != null && pctToStrike < 0 ?"text-up" : pctToStrike != null && pctToStrike > 0 ?"text-down" :"")}>
 {pctToStrike != null ?`${pctToStrike >= 0 ?"+" :""}${pctToStrike.toFixed(1)}%` :"—"}
 </td>
 <td className={cn("px-2 py-2 text-right tabular-nums font-mono", r.delta != null && Math.abs(r.delta) > 0.5 ?"text-warn" :"")}>
 {r.delta != null ? r.delta.toFixed(3) :"—"}
 </td>
 <td className="px-2 py-2 text-right tabular-nums font-mono text-muted-foreground">
 {r.iv != null ?`${(r.iv * 100).toFixed(1)}%` :"—"}
 </td>
 <td className="px-2 py-2 text-right tp-numeric">
 {r.last != null ?`$${r.last.toFixed(2)}` :"—"}
 </td>
 <td className="px-2 py-2 text-right tabular-nums font-mono text-muted-foreground">
 {r.bid != null ?`$${r.bid.toFixed(2)}` :"—"} / {r.ask != null ?`$${r.ask.toFixed(2)}` :"—"}
 </td>
 <td className={cn("px-2 py-2 text-right tp-numeric", annReturn != null ?"text-up" :"")}>
 {annReturn != null ?`${annReturn.toFixed(1)}%` :"—"}
 </td>
 <td className="px-2 py-2 text-right tabular-nums font-mono text-muted-foreground">
 {r.openInterest != null ? r.openInterest.toLocaleString() :"—"}
 </td>
 <td className="px-2 py-2 text-right tabular-nums font-mono text-muted-foreground">
 {r.volume != null ? r.volume.toLocaleString() :"—"}
 </td>
 <td className="px-2 py-2 text-center" onClick={(e) => e.stopPropagation()}>
 <input
 type="number"
 min={1}
 value={contractsMap.get(i) ?? 1}
 onChange={(e) => {
 const v = Math.max(1, parseInt(e.target.value) || 1);
 setContractsMap((prev) => new Map(prev).set(i, v));
 }}
 className="w-12 rounded border border-border bg-background px-1 py-0.5 text-center [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
 />
 </td>
 <td className="px-2 py-2" onClick={(e) => e.stopPropagation()}>
 <Tooltip content={addedRows.has(i) ? "Added to drafts" : "Add to drafts"}>
 <button
 type="button"
 disabled={addingRow === i || addedRows.has(i)}
 onClick={() => handleAddDraft(r, i)}
 className={cn(
"p-1.5 rounded transition-colors disabled:cursor-not-allowed",
 addedRows.has(i)
 ?"text-up cursor-default"
 : addingRow === i
 ?"text-muted-foreground/40"
 :"text-muted-foreground/40 hover:text-primary hover:bg-primary/10"
 )}
 >
 {addedRows.has(i)
 ? <BookmarkCheck className="h-3.5 w-3.5" />
 : <BookmarkPlus className="h-3.5 w-3.5" />}
 </button>
 </Tooltip>
 </td>
 </tr>
 </React.Fragment>
 );
 })}
 </tbody>
 </table>
 </div>
 )
 )}
 </div>
 )}
 </Card>
 );
}

// ── Share Modal ────────────────────────────────────────────────────────────────

// Manages the single read-only share link: create it, copy it, replace it (which
// kills the old URL), or stop sharing altogether.
function ShareModal({ onClose }: { onClose: () => void }) {
 const { data: link, loading, error: loadError, refetch } = useApi<OptionsShareLink | null>(getOptionsShareLink, []);
 const [busy, setBusy] = useState(false);
 const [error, setError] = useState<string | null>(null);
 const [copied, setCopied] = useState(false);
 const url = link ? optionsShareUrl(link.token) : null;

 const run = async (action: () => Promise<unknown>) => {
 setBusy(true);
 setError(null);
 setCopied(false);
 try {
 await action();
 refetch();
 } catch (e) {
 setError(e instanceof Error ? e.message :"Something went wrong");
 } finally {
 setBusy(false);
 }
 };

 const copy = async () => {
 if (!url) return;
 try {
 await navigator.clipboard.writeText(url);
 setCopied(true);
 setTimeout(() => setCopied(false), 2000);
 } catch {
 setError("Couldn't copy — select the link and copy it manually.");
 }
 };

 return (
 <Modal open onClose={onClose} title="Share Options Trading">
 <div className="space-y-4">
 <div className="flex items-start gap-2 rounded-md bg-blue-soft px-3 py-2.5 text-xs text-blue-deep">
 <Info className="h-3.5 w-3.5 mt-0.5 shrink-0" />
 <span>
 Anyone with the link can view this page — positions, dollar amounts and performance — without signing in.
 They can't change anything or reach the rest of Beacon. Prices shown are from your most recent refresh.
 </span>
 </div>

 {loading && link == null ? (
 <p className="tp-caption">Loading…</p>
 ) : loadError ? (
 <p className="text-xs text-down">Couldn't load the share link: {loadError}</p>
 ) : url ? (
 <>
 <div className="flex items-center gap-2">
 <input
 readOnly
 value={url}
 onFocus={(e) => e.target.select()}
 className="flex-1 min-w-0 rounded-md border border-border bg-muted px-3 py-2 text-13 text-foreground focus:outline-none"
 />
 <Button onClick={copy} disabled={busy}>
 {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
 {copied ?"Copied" :"Copy"}
 </Button>
 </div>
 <div className="flex items-center justify-between gap-4">
 <p className="tp-caption">Regenerating replaces the link — the current one stops working.</p>
 <div className="flex items-center gap-2 shrink-0">
 <Button variant="secondary" className="border border-border" disabled={busy} onClick={() => run(createOptionsShareLink)}>
 Regenerate
 </Button>
 <Button variant="destructive" disabled={busy} onClick={() => run(revokeOptionsShareLink)}>
 Stop sharing
 </Button>
 </div>
 </div>
 </>
 ) : (
 <div className="flex items-center justify-between gap-4">
 <p className="tp-caption">This page isn't shared. Create a link to share a read-only view.</p>
 <Button className="shrink-0" disabled={busy} onClick={() => run(createOptionsShareLink)}>
 <Link className="h-4 w-4" />
 Create link
 </Button>
 </div>
 )}

 {error && <p className="text-xs text-down">{error}</p>}
 </div>
 </Modal>
 );
}

// ── Main Page ──────────────────────────────────────────────────────────────────

export function OptionsTrading() {
 const [tab, setTab] = useState<"open" |"closed">("open");
 // Held in state, not a ref: the tables read this node during render to portal
 // their toolbars into it, which a ref can't provide until after first paint.
 const [tabBarEl, setTabBarEl] = useState<HTMLDivElement | null>(null);
 const [positionModal, setPositionModal] = useState<"new" | OptionsPosition | PositionPrefill | null>(null);
 const [closeModal, setCloseModal] = useState<OptionsPosition | null>(null);
 const [editCloseModal, setEditCloseModal] = useState<OptionsPosition | null>(null);
 const [confirmDraftModal, setConfirmDraftModal] = useState<OptionsPosition | null>(null);
 const [rollDraftModal, setRollDraftModal] = useState<OptionsPosition | null>(null);
 const [settingsModal, setSettingsModal] = useState(false);
 const [importModalOpen, setImportModalOpen] = useState(false);

 const [shareModal, setShareModal] = useState(false);

 // Set only on the public share page (/share/options/:token). Every read below
 // then resolves from the share feed's payload instead of an authenticated
 // endpoint, and every control that would change something is left out. This
 // is presentation only — the server is what actually refuses writes.
 const shared = useSharedOptions();
 const readOnly = shared != null;

 const { refetch: refetchNotifications } = useNotifications();
 const { data: settings, refetch: refetchSettings } = useApi(shared ? async () => shared.data.settings : getOptionsSettings, []);
 const { data: allPositions, refetch: refetchPositions } = useApi(shared ? async () => shared.data.positions : () => getOptionsPositions(), []);
 const { data: tickers, refetch: refetchTickers } = useApi(shared ? async () => [] : getOptionsTickers, []);
 const { data: groups, refetch: refetchGroups } = useApi(shared ? async () => [] : getOptionsGroups, []);
 const { data: capitalChanges, refetch: refetchCapitalChanges } = useApi(shared ? async () => shared.data.capitalChanges : getOptionsCapitalChanges, []);

 const normalizedPositions = (allPositions ?? []).map(normalizePosition);
 const draftPositions = normalizedPositions.filter((p) => p.isDraft);
 const openPositions = normalizedPositions.filter((p) => p.status ==="OPEN" && !p.isDraft);
 const closedPositions = normalizedPositions.filter((p) => p.status !=="OPEN");

 // Account to preselect when opening a new position: the one on the most
 // recently entered position (createdAt, not openedAt — backfilling an old
 // trade is still the account you're working in). Derived from the positions
 // already loaded, so nothing extra is stored.
 const lastUsedInvestmentAccountId = useMemo(() => {
 let latest: { at: number; id: string } | null = null;
 for (const p of allPositions ?? []) {
 if (!p.investmentAccountId) continue;
 const at = new Date(p.createdAt).getTime();
 if (latest === null || at > latest.at) latest = { at, id: p.investmentAccountId };
 }
 return latest?.id ?? null;
 }, [allPositions]);

 // Chain metrics for open rolled positions:
 // - chainPnlMap: sum of closed legs' P&L (open leg's live P&L is added at render time)
 // - chainFirstOpenedMap: earliest openedAt across ALL legs (open + closed) in the chain
 // - chainMaxCapitalAtRiskMap: max capitalAtRisk across ALL legs — matches the
 // closed-tab denominator so live ARR doesn't jump when the final leg closes.
 const chainPnlMap = new Map<string, number>();
 const chainFirstOpenedMap = new Map<string, number>();
 const chainMaxCapitalAtRiskMap = new Map<string, number>();
 for (const p of normalizedPositions) {
 if (!p.groupId) continue;
 if (p.status !=="OPEN") {
 const pnl = calcPosition(p).pnl;
 if (pnl != null) chainPnlMap.set(p.groupId, (chainPnlMap.get(p.groupId) ?? 0) + pnl);
 }
 const ms = new Date(p.openedAt).getTime();
 const prevMs = chainFirstOpenedMap.get(p.groupId);
 if (prevMs == null || ms < prevMs) chainFirstOpenedMap.set(p.groupId, ms);
 const car = calcPosition(p).capitalAtRisk;
 const prevCar = chainMaxCapitalAtRiskMap.get(p.groupId);
 if (prevCar == null || car > prevCar) chainMaxCapitalAtRiskMap.set(p.groupId, car);
 }

 const openTickerMap = new Map<string, number>();
 for (const p of openPositions) {
 openTickerMap.set(p.ticker.symbol, (openTickerMap.get(p.ticker.symbol) ?? 0) + p.contracts);
 }

 const tickerColorMap = new Map(
 Array.from(openTickerMap.keys())
 .map((sym, i) => [sym, TICKER_COLORS[i % TICKER_COLORS.length]] as [string, string])
 );

 const tradingWeekLabel = getTradingWeekLabel();
 const tickerEntries = Array.from(openTickerMap.entries());

 // ── Assigned lot prices (shared across SummaryCards, OpenPositionsTable, AssignedSharesCard) ──
 const { data: activeHoldings, refetch: refetchActiveHoldings } = useApi(shared ? async () => shared.data.activeHoldings : getActiveAssignedHoldings, []);
 const { data: realizedAssignedData, refetch: refetchRealizedAssigned } = useApi(shared ? async () => shared.data.realized : getRealizedDispositions, []);
 const activeLotTickers = useMemo(
 () => [...new Set((activeHoldings ?? []).map((r) => r.ticker))],
 [activeHoldings]
 );

 // Screener quick-add row 1: current holdings (assigned lots) that still have
 // shares not already tied up as covered-call collateral.
 const uncoveredHoldingTickers = useMemo(() => {
 const byTicker = new Map<string, { shares: number; covered: number }>();
 for (const h of activeHoldings ?? []) {
 const covered = Math.min(h.openCallContracts * 100, h.shares);
 const entry = byTicker.get(h.ticker) ?? { shares: 0, covered: 0 };
 entry.shares += h.shares;
 entry.covered += covered;
 byTicker.set(h.ticker, entry);
 }
 return [...byTicker.entries()]
 .filter(([, v]) => v.covered < v.shares)
 .map(([ticker]) => ticker)
 .sort();
 }, [activeHoldings]);

 // Screener quick-add row 2: the 10 most recently traded tickers (by openedAt)
 // that aren't already in the holdings row above.
 const recentlyTradedTickers = useMemo(() => {
 const holdingSet = new Set(uncoveredHoldingTickers);
 const lastTradedAt = new Map<string, number>();
 for (const p of allPositions ?? []) {
 if (p.isDraft) continue;
 const sym = p.ticker.symbol;
 const t = new Date(p.openedAt).getTime();
 if ((lastTradedAt.get(sym) ?? 0) < t) lastTradedAt.set(sym, t);
 }
 return [...lastTradedAt.entries()]
 .filter(([sym]) => !holdingSet.has(sym))
 .sort((a, b) => b[1] - a[1])
 .slice(0, 10)
 .map(([sym]) => sym);
 }, [allPositions, uncoveredHoldingTickers]);

 const [assignedQuotes, setAssignedQuotes] = useState<Record<string, { price: number }>>(() => {
 // Seed from the same localStorage cache that OpenPositionsTable uses for livePrices,
 // so assigned-lot prices are available even when the staleness guard skips the fetch.
 const cache = shared ? (shared.data.prices?.quotes ?? {}) : readLivePriceCache();
 return Object.fromEntries(Object.entries(cache).map(([t, e]) => [t, { price: e.price }]));
 });
 const handlePricesUpdated = useCallback((prices: Map<string, number>) => {
 setAssignedQuotes((prev) => {
 const next = { ...prev };
 for (const [ticker, price] of prices) {
 next[ticker] = { price };
 }
 return next;
 });
 }, []);
 const totalUnrealizedPnl = useMemo(() => {
 if (activeHoldings == null) return null;
 let total = 0;
 for (const h of activeHoldings) {
 const price = assignedQuotes[h.ticker]?.price;
 if (price == null) continue;
 // Each covered block caps at its own call's strike (not the average), and
 // uncovered shares ride the live price — same math as the Assigned Lots table.
 total += cappedUnrealizedPnl(h, price).capped;
 }
 return total;
 }, [activeHoldings, assignedQuotes]);
 const totalRealizedPnl = realizedAssignedData != null ? (realizedAssignedData.netRealizedPnl ?? 0) : null;

 const [seededLivePrices, setSeededLivePrices] = useState<Map<string, number>>(new Map());

 const refetchAll = useCallback(() => {
 refetchPositions();
 refetchTickers();
 // Opening/editing a covered call changes lot coverage, so keep the
 // Assigned Lots table in sync without a manual page refresh.
 refetchActiveHoldings();
 refetchRealizedAssigned();
 }, [refetchPositions, refetchTickers, refetchActiveHoldings, refetchRealizedAssigned]);

 const handleDraftCreated = useCallback((ticker: string, underlyingPrice: number | null) => {
 if (underlyingPrice != null) {
 setSeededLivePrices((prev) => new Map(prev).set(ticker, underlyingPrice));
 }
 refetchAll();
 }, [refetchAll]);

 // "Sell covered call" shortcut from an assigned lot: open the position modal
 // in create mode pre-filled to write a CC against that lot.
 const handleSellCoveredCall = useCallback((seed: SellCoveredCallSeed) => {
 const tickerId = (tickers ?? []).find((t) => t.symbol === seed.ticker)?.id ?? null;
 setPositionModal({
 kind:"prefill",
 tickerId,
 tickerSymbol: seed.ticker,
 investmentAccountId: seed.accountId,
 assignedBatchKey:`${seed.assignmentStrike}|${seed.assignmentExpiration}`,
 });
 }, [tickers]);

 const handleDelete = async (p: OptionsPosition) => {
 await deleteOptionsPosition(p.id);
 // Undoing a split returns contracts to the open original and removes its
 // income/pending records, so refresh notifications alongside positions.
 refetchPositions();
 refetchNotifications();
 refetchActiveHoldings();
 refetchRealizedAssigned();
 };

 // "A" keyboard shortcut to open the "Open Position" modal, matching the
 // Expenses/Income pages convention.
 useEffect(() => {
 const handleKeyDown = (e: KeyboardEvent) => {
 if (readOnly) return;
 if (positionModal || closeModal || editCloseModal || confirmDraftModal || rollDraftModal || settingsModal || importModalOpen || shareModal) return;
 const target = e.target as HTMLElement;
 if (["INPUT","TEXTAREA","SELECT"].includes(target.tagName) || target.isContentEditable) return;
 if (e.key ==="a" || e.key ==="A") {
 // Prevent the keystroke from also landing in the modal's
 // auto-focused ticker field once it mounts.
 e.preventDefault();
 setPositionModal("new");
 }
 };
 document.addEventListener("keydown", handleKeyDown);
 return () => document.removeEventListener("keydown", handleKeyDown);
 }, [readOnly, positionModal, closeModal, editCloseModal, confirmDraftModal, rollDraftModal, settingsModal, importModalOpen, shareModal]);

 const tabClass = (active: boolean) =>
 cn(
"px-4 py-2 font-medium border-b-2 transition-colors",
 active
 ?"border-primary text-foreground"
 :"border-transparent text-muted-foreground hover:text-foreground"
 );

 if (!allPositions) return <BeaconLoader />;

 return (
 <div className="space-y-6">
 {/* Header + Capital Distribution Bar */}
 <div>
 <div className="flex items-start justify-between">
 <h2 className="tp-page-title">Options Trading</h2>
 {!readOnly && (
 <div className="flex items-center gap-3">
 <button
 type="button"
 onClick={() => setShareModal(true)}
 className="tp-nav-link hover:bg-muted hover:text-ink"
 >
 <Share2 className="h-4 w-4" />
 Share
 </button>
 <button
 type="button"
 onClick={() => setSettingsModal(true)}
 className="tp-nav-link hover:bg-muted hover:text-ink"
 >
 <Settings className="h-4 w-4" />
 Settings
 </button>
 <Button variant="secondary" className="border border-border" onClick={() => setImportModalOpen(true)}>
 <Upload className="h-4 w-4" /> Import
 </Button>
 <Button onClick={() => setPositionModal("new")}>
 <Plus className="h-4 w-4" />
 Open Position
 </Button>
 </div>
 )}
 </div>
 <p className="tp-caption mt-0.5 mb-3 flex items-center flex-wrap gap-x-6">
 <span>{tradingWeekLabel}</span>
 {tickerEntries.length > 0 && (
 <span className="flex items-center gap-x-4">
 {tickerEntries.map(([sym]) => (
 <span key={sym} className="flex items-center gap-1.5">
 <span
 className="inline-block w-2 h-2 rounded-sm flex-shrink-0"
 style={{ backgroundColor: tickerColorMap.get(sym) }}
 />
 {sym}
 </span>
 ))}
 </span>
 )}
 </p>
 <CapitalDistributionBar
 openPositions={openPositions}
 settings={settings ?? null}
 capitalChanges={capitalChanges ?? []}
 tickerColorMap={tickerColorMap}
 tickerContractMap={openTickerMap}
 />
 </div>

 {/* Summary Cards */}
 <SummaryCards
 openPositions={openPositions}
 closedPositions={closedPositions}
 settings={settings ?? null}
 capitalChanges={capitalChanges ?? []}
 totalUnrealizedPnl={totalUnrealizedPnl}
 totalRealizedPnl={totalRealizedPnl}
 realizedRows={realizedAssignedData?.rows ?? []}
 />

 {/* Tabs */}
 <Card>
 <div ref={setTabBarEl} className="flex border-b border-border px-4">
 <button className={tabClass(tab ==="open")} onClick={() => setTab("open")}>
 Open Positions
 {openPositions.length > 0 && (
 <span className="ml-2 inline-flex items-center justify-center rounded-full bg-primary/10 text-primary text-xs px-1.5 py-0.5 font-medium">
 {openPositions.length}
 </span>
 )}
 </button>
 <button className={tabClass(tab ==="closed")} onClick={() => setTab("closed")}>
 Closed / Expired
 {closedPositions.length > 0 && (
 <span className="ml-2 inline-flex items-center justify-center rounded-full bg-border text-muted-foreground text-xs px-1.5 py-0.5 font-medium">
 {closedPositions.length}
 </span>
 )}
 </button>
 </div>
 <div className="p-0">
 {tab ==="open" ? (
 <OpenPositionsTable
 positions={openPositions}
 draftPositions={draftPositions}
 chainPnlMap={chainPnlMap}
 chainFirstOpenedMap={chainFirstOpenedMap}
 chainMaxCapitalAtRiskMap={chainMaxCapitalAtRiskMap}
 // An imported roll draft edits and confirms through the Roll form.
 onEdit={(p) => isImportedRollDraft(p) ? setRollDraftModal(p) : setPositionModal(p)}
 onClose={(p) => setCloseModal(p)}
 onConfirm={(p) => isImportedRollDraft(p) ? setRollDraftModal(p) : setConfirmDraftModal(p)}
 onBulkConfirm={async (ids) => {
 const { results } = await confirmImportedDrafts(ids);
 refetchAll(); refetchGroups();
 const done = results.filter((r) => r.ok).length;
 const left = results.filter((r) => !r.ok);
 return left.length === 0
 ?`${done} confirmed`
 :`${done} confirmed · ${left.length} left for review (${[...new Set(left.map((r) => r.reason))].join(",")})`;
 }}
 onPositionUpdated={refetchPositions}
 extraTickers={activeLotTickers}
 onPricesUpdated={handlePricesUpdated}
 seedLivePrices={seededLivePrices}
 tabBarEl={tabBarEl}
 />
 ) : (
 <ClosedPositionsTable
 positions={closedPositions}
 openChainGroupIds={new Set(openPositions.filter((p) => p.groupId).map((p) => p.groupId as string))}
 openSplitGroupIds={new Set(openPositions.filter((p) => p.splitGroupId).map((p) => p.splitGroupId as string))}
 onEdit={(p) => setEditCloseModal(p)}
 onDelete={handleDelete}
 tabBarEl={tabBarEl}
 />
 )}
 </div>
 </Card>

 {/* Assigned stock (acquired via assigned CSPs) */}
 <AssignedSharesCard externalQuotes={assignedQuotes} active={activeHoldings} realized={realizedAssignedData} onSellCoveredCall={readOnly ? undefined : handleSellCoveredCall} targetReturn={settings?.targetReturn ?? null} />

 {/* Performance Charts */}
 <PerformanceCharts
 openPositions={openPositions}
 closedPositions={closedPositions}
 settings={settings ?? null}
 capitalChanges={capitalChanges ?? []}
 />

 {/* Performance Table */}
 <PerformanceTable positions={normalizedPositions.filter((p) => !p.isDraft)} />

 {/* Option Screener */}
 {!readOnly && (
 <OptionScreener
 trackedTickers={tickers ?? []}
 holdingTickers={uncoveredHoldingTickers}
 recentTickers={recentlyTradedTickers}
 onDraftCreated={handleDraftCreated}
 />
 )}

 {/* Modals */}
 {!readOnly && (positionModal !== null) && (
 <PositionModal
 tickers={tickers ?? []}
 groups={groups ?? []}
 editing={positionModal ==="new" || (typeof positionModal ==="object" &&"kind" in positionModal) ? null : positionModal}
 prefill={typeof positionModal ==="object" && positionModal !== null &&"kind" in positionModal ? positionModal : undefined}
 defaultInvestmentAccountId={lastUsedInvestmentAccountId}
 onClose={() => setPositionModal(null)}
 onSaved={() => { setPositionModal(null); refetchAll(); }}
 onDelete={async () => { if (typeof positionModal ==="object" && positionModal !== null && !("kind" in positionModal)) { await handleDelete(positionModal); setPositionModal(null); } }}
 onTickerCreated={refetchTickers}
 />
 )}

 {!readOnly && closeModal && (
 <ClosePositionModal
 position={closeModal}
 onClose={() => setCloseModal(null)}
 onSaved={() => { setCloseModal(null); refetchPositions(); refetchGroups(); refetchNotifications(); refetchActiveHoldings(); refetchRealizedAssigned(); }}
 defaultBankingAccountId={settings?.defaultCashAccountId ?? null}
 />
 )}

 {!readOnly && editCloseModal && (
 <EditCloseModal
 position={editCloseModal}
 onClose={() => setEditCloseModal(null)}
 onSaved={() => { setEditCloseModal(null); refetchPositions(); refetchNotifications(); refetchActiveHoldings(); refetchRealizedAssigned(); }}
 onEditPositionDetails={() => { setPositionModal(editCloseModal); setEditCloseModal(null); }}
 />
 )}

 {!readOnly && settingsModal && (
 <SettingsModal
 current={settings ?? null}
 capitalChanges={capitalChanges ?? []}
 onClose={() => setSettingsModal(false)}
 onSaved={() => { setSettingsModal(false); refetchSettings(); }}
 onCapitalChangeMutated={refetchCapitalChanges}
 />
 )}

 {!readOnly && confirmDraftModal && (
 <ConfirmDraftModal
 position={confirmDraftModal}
 onClose={() => setConfirmDraftModal(null)}
 onSaved={() => { setConfirmDraftModal(null); refetchAll(); }}
 />
 )}

 {!readOnly && rollDraftModal && (
 <RollDraftConfirmModal
 draft={rollDraftModal}
 openPositions={openPositions}
 draftPositions={draftPositions}
 onClose={() => setRollDraftModal(null)}
 onSaved={() => { setRollDraftModal(null); refetchAll(); refetchGroups(); }}
 />
 )}

 {shareModal && !readOnly && <ShareModal onClose={() => setShareModal(false)} />}

 {!readOnly && importModalOpen && (
 <ImportOptionsModal
 onClose={() => setImportModalOpen(false)}
 onComplete={() => { setImportModalOpen(false); refetchAll(); }}
 />
 )}
 </div>
 );
}

// ── Import Modal ───────────────────────────────────────────────────────────────

interface ParsedOptionsRow {
 raw: string[];
 ticker: string;
 optionType:"CALL" |"PUT";
 strikePrice: number;
 expirationDate: string;
 openedAt: string;
 premiumPerShare: number;
 contracts: number;
 shareCostBasis: number | null;
 stockPriceAtOpen: number | null;
 feesOpen: number | null;
 notes: string | null;
 errors: string[];
}

// Returns { date:"YYYY-MM-DD", time:"HH:MM" | null } or null if unparseable.
// Handles YYYY-MM-DD, M/D/YYYY, M/D/YY, and optional" H:MM AM/PM" suffix.
function parseOpenedDate(s: string): { date: string; time: string | null } | null {
 s = s.trim();

 // Split off optional time suffix:"H:MM AM" /"HH:MM AM" /"H:MM" (24h)
 let datePart = s;
 let time: string | null = null;
 const timeMatch = s.match(/^(.+?)\s+(\d{1,2}:\d{2}(?:\s*[AP]M)?)$/i);
 if (timeMatch) {
 datePart = timeMatch[1].trim();
 const rawTime = timeMatch[2].trim();
 const ampm = rawTime.match(/([AP]M)$/i);
 const [hStr, mStr] = rawTime.replace(/\s*[AP]M$/i,"").split(":");
 let h = parseInt(hStr, 10);
 const min = parseInt(mStr, 10);
 if (ampm) {
 if (ampm[1].toUpperCase() ==="PM" && h !== 12) h += 12;
 if (ampm[1].toUpperCase() ==="AM" && h === 12) h = 0;
 }
 time =`${String(h).padStart(2,"0")}:${String(min).padStart(2,"0")}`;
 }

 // Parse date portion
 let date: string | null = null;
 if (/^\d{4}-\d{2}-\d{2}$/.test(datePart)) {
 date = datePart;
 } else {
 const m = datePart.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/);
 if (m) {
 let year = parseInt(m[3], 10);
 if (year < 100) year += 2000;
 date =`${year}-${m[1].padStart(2,"0")}-${m[2].padStart(2,"0")}`;
 }
 }
 if (!date) return null;
 return { date, time };
}

function parseOptionDate(s: string): string | null {
 const r = parseOpenedDate(s);
 return r ? r.date : null;
}

function parseOptionCSVLine(line: string, delimiter: string): string[] {
 const fields: string[] = [];
 let current ="";
 let inQuotes = false;
 for (let i = 0; i < line.length; i++) {
 const ch = line[i];
 if (inQuotes) {
 if (ch ==='"' && line[i + 1] ==='"') { current +='"'; i++; }
 else if (ch ==='"') { inQuotes = false; }
 else { current += ch; }
 } else {
 if (ch ==='"') { inQuotes = true; }
 else if (ch === delimiter) { fields.push(current.trim()); current =""; }
 else { current += ch; }
 }
 }
 fields.push(current.trim());
 return fields;
}

function parseOptionType(s: string):"CALL" |"PUT" | null {
 const v = s.trim().toLowerCase();
 if (v ==="call" || v ==="c" || v ==="cc") return"CALL";
 if (v ==="put" || v ==="p" || v ==="csp") return"PUT";
 return null;
}

function ImportOptionsModal({ onClose, onComplete }: {
 onClose: () => void;
 onComplete: () => void;
}) {
 const [mode, setMode] = useState<"robinhood" |"csv">("robinhood");
 const [step, setStep] = useState<"upload" |"preview" |"result">("upload");
 const [rows, setRows] = useState<ParsedOptionsRow[]>([]);
 const [showErrorsOnly, setShowErrorsOnly] = useState(false);
 const [importing, setImporting] = useState(false);
 const [result, setResult] = useState<{ imported: number; errors: Array<{ row: number; message: string }> } | null>(null);
 const fileRef = useRef<HTMLInputElement>(null);

 const handleFile = (e: React.ChangeEvent<HTMLInputElement>) => {
 const file = e.target.files?.[0];
 if (!file) return;
 const reader = new FileReader();
 reader.onload = () => {
 const text = reader.result as string;
 const lines = text.split(/\r?\n/).filter((l) => l.trim());
 if (lines.length < 2) return;

 const delimiter = lines[0].includes("\t") ?"\t" :",";
 const parsed: ParsedOptionsRow[] = [];

 for (let i = 1; i < lines.length; i++) {
 const fields = parseOptionCSVLine(lines[i], delimiter);
 if (fields.length < 7) continue;

 // Columns: Ticker, Type, Strike Price, Expiration, Date Opened, Premium, Contracts,
 // Cost Basis (opt), Stock Price (opt), Fees (opt), Notes (opt)
 const [rawTicker, rawType, rawStrike, rawExp, rawDate, rawPremium, rawContracts,
 rawCostBasis, rawStockPrice, rawFees, rawNotes] = fields;
 const errors: string[] = [];

 const ticker = rawTicker?.trim().toUpperCase() ||"";
 if (!ticker) errors.push("Missing ticker");
 else if (!/^[A-Z]{1,10}$/.test(ticker)) errors.push(`Invalid ticker"${ticker}"`);

 const optionType = parseOptionType(rawType ??"");
 if (!optionType) errors.push(`Invalid type"${rawType?.trim()}" (expected CALL or PUT)`);

 const strikeStr = (rawStrike ??"").replace(/[$,]/g,"");
 const strikePrice = parseFloat(strikeStr);
 if (isNaN(strikePrice) || strikePrice <= 0) errors.push("Invalid strike price");

 const expirationDate = parseOptionDate(rawExp ??"");
 if (!expirationDate) errors.push("Invalid expiration date");

 const parsedOpened = parseOpenedDate(rawDate ??"");
 if (!parsedOpened) errors.push("Invalid date opened");
 // If a time was provided treat it as ET wall-clock; otherwise default to noon ET (16:00 UTC)
 const openedAt = parsedOpened
 ? parsedOpened.time
 ? etToUtc(`${parsedOpened.date}T${parsedOpened.time}`)
 :`${parsedOpened.date}T16:00:00.000Z`
 :"";

 const premStr = (rawPremium ??"").replace(/[$,]/g,"");
 const premiumPerShare = parseFloat(premStr);
 if (isNaN(premiumPerShare) || premiumPerShare <= 0) errors.push("Invalid premium");

 const contracts = parseInt((rawContracts ??"").replace(/,/g,""), 10);
 if (isNaN(contracts) || contracts <= 0) errors.push("Invalid contracts (must be positive integer)");

 const parsedCostBasis = rawCostBasis?.trim()
 ? parseFloat(rawCostBasis.replace(/[$,]/g,""))
 : null;
 const shareCostBasis = parsedCostBasis != null && !isNaN(parsedCostBasis) && parsedCostBasis > 0
 ? parsedCostBasis : null;

 const parsedStockPrice = rawStockPrice?.trim()
 ? parseFloat(rawStockPrice.replace(/[$,]/g,""))
 : null;
 const stockPriceAtOpen = parsedStockPrice != null && !isNaN(parsedStockPrice) && parsedStockPrice > 0
 ? parsedStockPrice : null;

 const parsedFees = rawFees?.trim()
 ? parseFloat(rawFees.replace(/[$,]/g,""))
 : null;
 const feesOpen = parsedFees != null && !isNaN(parsedFees) && parsedFees !== 0
 ? Math.abs(parsedFees) : null;

 const notes = rawNotes?.trim() || null;

 parsed.push({
 raw: fields,
 ticker,
 optionType: optionType ??"CALL",
 strikePrice: isNaN(strikePrice) ? 0 : strikePrice,
 expirationDate: expirationDate || (rawExp?.trim() ??""),
 openedAt,
 premiumPerShare: isNaN(premiumPerShare) ? 0 : premiumPerShare,
 contracts: isNaN(contracts) ? 0 : contracts,
 shareCostBasis,
 stockPriceAtOpen,
 feesOpen,
 notes,
 errors,
 });
 }

 setRows(parsed);
 setStep("preview");
 };
 reader.readAsText(file);
 };

 const validRows = useMemo(() => rows.filter((r) => r.errors.length === 0), [rows]);
 const errorRows = useMemo(() => rows.filter((r) => r.errors.length > 0), [rows]);
 const visibleRows = showErrorsOnly ? errorRows : rows;

 const handleImport = async () => {
 setImporting(true);
 try {
 const payload = validRows.map((r) => ({
 tickerSymbol: r.ticker,
 optionType: r.optionType,
 strikePrice: r.strikePrice,
 expirationDate: r.expirationDate,
 openedAt: r.openedAt,
 premiumPerShare: r.premiumPerShare,
 contracts: r.contracts,
 shareCostBasis: r.shareCostBasis,
 stockPriceAtOpen: r.stockPriceAtOpen,
 feesOpen: r.feesOpen,
 notes: r.notes,
 }));
 const res = await importOptionsPositions(payload);
 setResult(res);
 setStep("result");
 } catch (e) {
 const message = e instanceof Error ? e.message :"Import request failed";
 setResult({ imported: 0, errors: [{ row: 0, message }] });
 setStep("result");
 }
 setImporting(false);
 };

 if (mode ==="robinhood") {
 return (
 <Modal open onClose={onClose} title="Import Options" className="max-w-3xl">
 <ImportModeToggle mode={mode} onChange={setMode} />
 <RobinhoodImportPanel onClose={onClose} onComplete={onComplete} />
 </Modal>
 );
 }

 return (
 <Modal open onClose={onClose} title="Import Options">
 {step ==="upload" && <ImportModeToggle mode={mode} onChange={setMode} />}
 {step ==="upload" && (
 <div className="space-y-4">
 <p className="text-muted-foreground">
 Upload a CSV or TSV file with these columns in order:
 </p>
 <div className="rounded-md border border-border bg-card px-3 py-2 text-xs font-mono leading-relaxed">
 Ticker, Type, Strike Price, Expiration, Date Opened, Premium, Contracts,
 Cost Basis, Stock Price, Fees, Notes
 </div>
 <p className="tp-caption">
 First row should be a header (it will be skipped). Dates can be YYYY-MM-DD or M/D/YYYY.
 Type accepts CALL, PUT, CC, or CSP. Cost Basis, Stock Price, Fees, and Notes are optional.
 Dates without a time are treated as noon Eastern Time.
 </p>
 <div>
 <input
 ref={fileRef}
 type="file"
 accept=".csv,.tsv,.txt"
 onChange={handleFile}
 className="hidden"
 />
 <Button
 type="button"
 variant="secondary"
 onClick={() => fileRef.current?.click()}
 className="w-full justify-center"
 >
 <FileText className="h-4 w-4" /> Choose File
 </Button>
 </div>
 <div className="flex justify-end pt-2">
 <Button type="button" variant="secondary" onClick={onClose}>Cancel</Button>
 </div>
 </div>
 )}

 {step ==="preview" && (
 <div className="space-y-4">
 <div className="flex items-center justify-between">
 <p className="font-medium">
 {validRows.length} of {rows.length} rows valid
 </p>
 {errorRows.length > 0 && (
 <button
 type="button"
 onClick={() => setShowErrorsOnly((v) => !v)}
 className={`flex items-center gap-1.5 rounded px-2 py-0.5 text-xs transition-colors ${
 showErrorsOnly
 ?"bg-down/15 text-down font-medium"
 :"text-down hover:bg-down/10"
 }`}
 >
 <AlertCircle className="h-3 w-3" />
 {errorRows.length} error{errorRows.length !== 1 ?"s" :""}
 {showErrorsOnly ?" — show all" :" — show only"}
 </button>
 )}
 </div>

 <div className="max-h-[50vh] overflow-auto rounded-md border border-border bg-white">
 <table className="w-full text-xs">
 <thead className="sticky top-0 bg-muted">
 <tr className="border-b border-border text-left text-muted-foreground">
 <ColumnHeader className="px-2 py-1.5">#</ColumnHeader>
 <ColumnHeader className="px-2 py-1.5">Ticker</ColumnHeader>
 <ColumnHeader className="px-2 py-1.5">Type</ColumnHeader>
 <ColumnHeader className="px-2 py-1.5 text-right">Strike</ColumnHeader>
 <ColumnHeader className="px-2 py-1.5">Exp</ColumnHeader>
 <ColumnHeader className="px-2 py-1.5">Opened</ColumnHeader>
 <ColumnHeader className="px-2 py-1.5 text-right">Premium</ColumnHeader>
 <ColumnHeader className="px-2 py-1.5 text-right">Qty</ColumnHeader>
 <ColumnHeader className="px-2 py-1.5 text-right whitespace-nowrap">Cost Basis</ColumnHeader>
 <ColumnHeader className="px-2 py-1.5 text-right whitespace-nowrap">Stock Price</ColumnHeader>
 <ColumnHeader className="px-2 py-1.5 text-right">Fees</ColumnHeader>
 <ColumnHeader className="px-2 py-1.5">Notes</ColumnHeader>
 <ColumnHeader className="px-2 py-1.5">Status</ColumnHeader>
 </tr>
 </thead>
 <tbody>
 {visibleRows.map((row) => {
 const i = rows.indexOf(row);
 return (
 <tr key={i} className={`border-b border-border last:border-b-0 ${row.errors.length > 0 ?"bg-down/5" :""}`}>
 <td className="px-2 py-1.5 text-muted-foreground">{i + 1}</td>
 <td className="px-2 py-1.5 font-bold font-mono">{row.ticker ||"—"}</td>
 <td className="px-2 py-1.5">{row.optionType}</td>
 <td className="px-2 py-1.5 text-right">{row.strikePrice > 0 ?`$${row.strikePrice.toFixed(2)}` :"—"}</td>
 <td className="px-2 py-1.5">{row.expirationDate ? new Date(row.expirationDate).toLocaleDateString("en-US", { timeZone:"America/New_York", month:"numeric", day:"numeric", year:"2-digit" }) :"—"}</td>
 <td className="px-2 py-1.5">{row.openedAt ? new Date(row.openedAt).toLocaleDateString("en-US", { timeZone:"America/New_York", month:"numeric", day:"numeric", year:"2-digit" }) :"—"}</td>
 <td className="px-2 py-1.5 text-right">{row.premiumPerShare > 0 ?`$${row.premiumPerShare.toFixed(2)}` :"—"}</td>
 <td className="px-2 py-1.5 text-right">{row.contracts > 0 ? row.contracts :"—"}</td>
 <td className="px-2 py-1.5 text-right">{row.shareCostBasis != null ?`$${row.shareCostBasis.toFixed(2)}` :"—"}</td>
 <td className="px-2 py-1.5 text-right">{row.stockPriceAtOpen != null ?`$${row.stockPriceAtOpen.toFixed(2)}` :"—"}</td>
 <td className="px-2 py-1.5 text-right">{row.feesOpen != null ?`$${row.feesOpen.toFixed(2)}` :"—"}</td>
 <td className="px-2 py-1.5 max-w-[120px] truncate text-muted-foreground">{row.notes ||"—"}</td>
 <td className="px-2 py-1.5">
 {row.errors.length > 0 ? (
 <span className="text-down" title={row.errors.join(";")}>
 <AlertCircle className="inline h-3 w-3" /> {row.errors[0]}
 </span>
 ) : (
 <span className="text-up"><Check className="inline h-3 w-3" /></span>
 )}
 </td>
 </tr>
 );
 })}
 </tbody>
 </table>
 </div>

 <div className="flex items-center justify-between pt-2">
 <Button type="button" variant="secondary" onClick={() => { setStep("upload"); setRows([]); }}>
 Back
 </Button>
 <div className="flex gap-2">
 <Button type="button" variant="secondary" onClick={onClose}>Cancel</Button>
 <Button
 type="button"
 disabled={validRows.length === 0 || importing}
 onClick={handleImport}
 >
 {importing ?"Importing..." :`Import ${validRows.length} Position${validRows.length !== 1 ?"s" :""}`}
 </Button>
 </div>
 </div>
 </div>
 )}

 {step ==="result" && result && (
 <div className="space-y-4">
 <div className="flex items-center gap-3 rounded-md border border-border bg-muted p-4">
 <CheckCircle2 className="h-6 w-6 text-up shrink-0" />
 <div>
 <p className="font-medium">
 {result.imported} position{result.imported !== 1 ?"s" :""} imported successfully
 </p>
 {result.errors.length > 0 && (
 <p className="text-xs text-down mt-1">
 {result.errors.length} row{result.errors.length !== 1 ?"s" :""} failed on server
 </p>
 )}
 </div>
 </div>

 {result.errors.length > 0 && (
 <div className="max-h-[150px] overflow-auto rounded-md border border-border p-2 text-xs text-down">
 {result.errors.map((e, i) => (
 <div key={i}>Row {e.row}: {e.message}</div>
 ))}
 </div>
 )}

 <div className="flex justify-end pt-2">
 <Button type="button" onClick={onComplete}>Done</Button>
 </div>
 </div>
 )}
 </Modal>
 );
}

// ── Robinhood import ───────────────────────────────────────────────────────────

function ImportModeToggle({ mode, onChange }: { mode:"robinhood" |"csv"; onChange: (m:"robinhood" |"csv") => void }) {
 const options = [
 { value:"robinhood" as const, label:"Robinhood export (JSON)" },
 { value:"csv" as const, label:"CSV" },
];
 return (
 <div className="mb-4 flex rounded-md border border-border overflow-hidden text-13 font-medium">
 {options.map((o, i) => (
 <button
 key={o.value}
 type="button"
 onClick={() => onChange(o.value)}
 className={cn(
"flex-1 py-2 px-3 transition-colors",
 i > 0 &&"border-l border-border",
 mode === o.value ?"bg-primary text-primary-foreground" :"bg-background text-foreground hover:bg-muted"
 )}
 >
 {o.label}
 </button>
 ))}
 </div>
 );
}

// Upload a Robinhood options export (built by Claude from the Robinhood
// connector). The dry run previews what each fill becomes; Import creates the
// drafts, which are reviewed and confirmed in Draft Positions.
function RobinhoodImportPanel({ onClose, onComplete }: { onClose: () => void; onComplete: () => void }) {
 const { data: latest } = useApi(getLatestImportedFill, []);
 const [file, setFile] = useState<unknown>(null);
 const [pasted, setPasted] = useState("");
 const [preview, setPreview] = useState<RobinhoodStageResult | null>(null);
 const [result, setResult] = useState<RobinhoodStageResult | null>(null);
 const [busy, setBusy] = useState(false);
 const [error, setError] = useState("");
 const [copied, setCopied] = useState(false);
 const fileRef = useRef<HTMLInputElement>(null);

 const load = async (text: string) => {
 setError("");
 let json: unknown;
 try { json = JSON.parse(text); } catch { setError("That isn't valid JSON."); return; }
 setBusy(true);
 try {
 setPreview(await stageRobinhoodImport(json, true));
 setFile(json);
 } catch (e) {
 setError(e instanceof Error ? e.message :"The file was rejected.");
 } finally {
 setBusy(false);
 }
 };

 const handleImport = async () => {
 setBusy(true);
 setError("");
 try {
 setResult(await stageRobinhoodImport(file, false));
 } catch (e) {
 setError(e instanceof Error ? e.message :"Import failed.");
 } finally {
 setBusy(false);
 }
 };

 const latestFill = latest?.latestFill ?? null;
 const copyLatest = async () => {
 if (!latestFill) return;
 try { await navigator.clipboard.writeText(latestFill); setCopied(true); setTimeout(() => setCopied(false), 1500); } catch { /* clipboard blocked */ }
 };

 if (result) {
 const c = result.counts;
 return (
 <div className="space-y-4">
 <div className="flex items-center gap-3 rounded-md border border-border bg-muted p-4">
 <CheckCircle2 className="h-6 w-6 text-up shrink-0" />
 <div>
 <p className="font-medium">{c.created} draft{c.created !== 1 ?"s" :""} created</p>
 <p className="tp-caption mt-0.5">
 Review and confirm them in Draft Positions.
 {c.alreadyImported > 0 &&` ${c.alreadyImported} already imported.`}
 {c.invalid > 0 &&` ${c.invalid} invalid.`}
 {c.skipped > 0 &&` ${c.skipped} skipped.`}
 </p>
 </div>
 </div>
 <div className="flex justify-end pt-2">
 <Button type="button" onClick={onComplete}>Done</Button>
 </div>
 </div>
 );
 }

 if (preview) {
 const c = preview.counts;
 const statusOf = (r: RobinhoodStageResult["rows"][number]) => {
 if (r.status ==="already_imported") return { text:"Already imported", cls:"text-muted-foreground" };
 if (r.status ==="invalid") return { text: r.errors[0] ??"Invalid", cls:"text-down" };
 if (r.flags.needsMatch) return { text:"Needs a match", cls:"text-warn" };
 if (r.flags.possibleDuplicateOfId) return { text:"Possible duplicate", cls:"text-warn" };
 return { text:"New", cls:"text-up" };
 };
 const notesOf = (r: RobinhoodStageResult["rows"][number]) => [
 r.kind ==="roll" && r.flags.closeLeg ?`from $${fmtUSD(r.flags.closeLeg.strike)} ${fmtDate(r.flags.closeLeg.expiration)}` : null,
 r.kind ==="roll" && r.flags.netCreditPerShare != null ?`net ${r.flags.netCreditPerShare >= 0 ?"+" :"−"}$${fmtUSD(Math.abs(r.flags.netCreditPerShare))}` : null,
 r.lotLinked ?"lot linked" : null,
 r.flags.lotChoices?.length ?"lot to pick" : null,
 r.flags.uncovered ?"uncovered?" : null,
 ].filter(Boolean).join(" · ");
 return (
 <div className="space-y-4">
 <p className="font-medium">
 {c.created} new{c.alreadyImported > 0 &&` · ${c.alreadyImported} already imported`}{c.invalid > 0 &&` · ${c.invalid} invalid`}{c.skipped > 0 &&` · ${c.skipped} skipped`}
 </p>
 {!preview.account.matched && (
 <div className="flex items-start gap-2 rounded-md bg-warn-soft px-3 py-2.5 text-xs text-warn-deep">
 <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-px" />
 <span>No investment account is named "{preview.account.name}". Drafts will have no account, and covered calls won't be matched to lots.</span>
 </div>
 )}
 <div className="max-h-[45vh] overflow-auto rounded-md border border-border bg-white">
 <table className="w-full text-xs">
 <thead className="sticky top-0 bg-muted">
 <tr className="border-b border-border text-left text-muted-foreground">
 <ColumnHeader className="px-2 py-1.5">Kind</ColumnHeader>
 <ColumnHeader className="px-2 py-1.5">Ticker</ColumnHeader>
 <ColumnHeader className="px-2 py-1.5">Type</ColumnHeader>
 <ColumnHeader className="px-2 py-1.5 text-right">Strike</ColumnHeader>
 <ColumnHeader className="px-2 py-1.5">Exp</ColumnHeader>
 <ColumnHeader className="px-2 py-1.5">Filled (ET)</ColumnHeader>
 <ColumnHeader className="px-2 py-1.5 text-right">Qty</ColumnHeader>
 <ColumnHeader className="px-2 py-1.5 text-right">Premium</ColumnHeader>
 <ColumnHeader className="px-2 py-1.5">Status</ColumnHeader>
 <ColumnHeader className="px-2 py-1.5">Notes</ColumnHeader>
 </tr>
 </thead>
 <tbody>
 {preview.rows.map((r) => {
 const st = statusOf(r);
 return (
 <tr key={r.externalId} className="border-b border-border last:border-b-0">
 <td className="px-2 py-1.5 capitalize">{r.kind}</td>
 <td className="px-2 py-1.5 font-bold font-mono">{r.ticker}</td>
 <td className="px-2 py-1.5">{r.optionType ==="CALL" ?"CC" :"CSP"}</td>
 <td className="px-2 py-1.5 text-right tabular-nums">${fmtUSD(r.strike)}</td>
 <td className="px-2 py-1.5 tabular-nums">{fmtDate(r.expiration)}</td>
 <td className="px-2 py-1.5 tabular-nums whitespace-nowrap">{fmtDateTimeFull(r.openedAt)}</td>
 <td className="px-2 py-1.5 text-right tabular-nums">{r.contracts}</td>
 <td className="px-2 py-1.5 text-right tabular-nums">${fmtUSD(r.premiumPerShare)}</td>
 <td className={cn("px-2 py-1.5 whitespace-nowrap", st.cls)} title={r.errors.join("; ") || undefined}>{st.text}</td>
 <td className="px-2 py-1.5 text-muted-foreground whitespace-nowrap">{notesOf(r)}</td>
 </tr>
 );
 })}
 </tbody>
 </table>
 </div>
 {preview.skipped.length > 0 && (
 <div className="rounded-md border border-border px-3 py-2 text-xs text-muted-foreground space-y-0.5">
 <p className="font-medium text-foreground">Skipped by the export</p>
 {preview.skipped.map((sk, i) => (
 <div key={i}>{sk.summary ?? sk.robinhoodOrderId}{sk.reason ?` — ${sk.reason}` :""}</div>
 ))}
 </div>
 )}
 {error && <p className="text-down">{error}</p>}
 <div className="flex items-center justify-between pt-2">
 <Button type="button" variant="secondary" onClick={() => { setPreview(null); setFile(null); setError(""); }}>Back</Button>
 <div className="flex gap-2">
 <Button type="button" variant="secondary" onClick={onClose}>Cancel</Button>
 <Button type="button" disabled={c.created === 0 || busy} onClick={handleImport}>
 {busy ?"Importing…" :`Create ${c.created} Draft${c.created !== 1 ?"s" :""}`}
 </Button>
 </div>
 </div>
 </div>
 );
 }

 return (
 <div className="space-y-4">
 <div className="flex items-center justify-between rounded-md border border-border px-3 py-2">
 <div>
 <p className="text-xs font-medium">Latest imported fill</p>
 <p className="tp-caption">{latestFill ? fmtDateTimeFull(latestFill) :"Nothing imported yet"}</p>
 </div>
 {latestFill && (
 <Button type="button" variant="secondary" size="sm" onClick={copyLatest}>
 {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
 {copied ?"Copied" :"Copy"}
 </Button>
 )}
 </div>
 <p className="text-muted-foreground">
 Ask Claude to export your Robinhood option trades since that time, then upload or paste the file. Nothing is written until you confirm the preview, and every fill lands as a draft for review.
 </p>
 <div>
 <input
 ref={fileRef}
 type="file"
 accept=".json,application/json"
 className="hidden"
 onChange={(e) => {
 const f = e.target.files?.[0];
 if (!f) return;
 f.text().then(load);
 e.target.value ="";
 }}
 />
 <Button type="button" variant="secondary" onClick={() => fileRef.current?.click()} className="w-full justify-center" disabled={busy}>
 <FileText className="h-4 w-4" /> Choose File
 </Button>
 </div>
 <div>
 <label className="block text-xs font-medium mb-1">Or paste JSON</label>
 <textarea
 value={pasted}
 onChange={(e) => setPasted(e.target.value)}
 rows={5}
 placeholder='{"schemaVersion": 1, …}'
 className="w-full rounded-md border border-border px-3 py-2 font-mono text-xs focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary"
 />
 </div>
 {error && <p className="text-down">{error}</p>}
 <div className="flex justify-end gap-2 pt-2">
 <Button type="button" variant="secondary" onClick={onClose}>Cancel</Button>
 <Button type="button" disabled={!pasted.trim() || busy} onClick={() => load(pasted)}>
 {busy ?"Checking…" :"Preview"}
 </Button>
 </div>
 </div>
 );
}
