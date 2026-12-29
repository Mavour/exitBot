import type { ExitRecord } from "./exit-record";
import { realExits } from "./exit-history";
import { finite, pnlEvidence } from "./pnl-evidence";
import type { SolUsdPrice } from "./status-price";

const zone = "Asia/Makassar";
const dateFormat = new Intl.DateTimeFormat("en-CA", {
  timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit",
});
export const witaDay = (time: number | Date = Date.now()) => dateFormat.format(time);
export const witaTime = (time: number) => new Intl.DateTimeFormat("id-ID", {
  timeZone: zone, day: "2-digit", month: "short", year: "numeric",
  hour: "2-digit", minute: "2-digit", hour12: false,
}).format(time) + " WITA";

export type PnlCurrency = "SOL" | "USD";
export type PnlBasis = "sol" | "close_usd" | "close_rate" | "current_rate";
export type ReportPnl = { value: number; estimated: boolean; basis: PnlBasis };

export function closeRate(record: ExitRecord, quote: SolUsdPrice | null | undefined) {
  return quote && finite(quote.price) && quote.price > 0 &&
    Math.abs(Date.parse(record.timestamp) - Date.parse(quote.updatedAt)) <= 120_000 ? quote : null;
}

export function reportValue(record: ExitRecord, currency: PnlCurrency = "SOL", quote?: SolUsdPrice | null): ReportPnl | null {
  const pnl = pnlEvidence(record);
  if (!pnl) return null;
  if (currency === "SOL") return { ...pnl, basis: "sol" };
  if (finite(record.pnlUsdAtClose)) return { ...pnl, value: record.pnlUsdAtClose, basis: "close_usd" };
  const historical = closeRate(record, record.solUsdAtClose);
  const rate = historical ?? quote;
  if (pnl.value === 0) return { ...pnl, basis: "sol" };
  if (!rate || !finite(rate.price) || rate.price <= 0) return null;
  const value = pnl.value * rate.price;
  return finite(value) ? { value, estimated: true, basis: historical ? "close_rate" : "current_rate" } : null;
}

export const reportPnl = (r: ExitRecord) => reportValue(r)?.value ?? null;

export function exitTotals(records: ExitRecord[], currency: PnlCurrency = "SOL", quote?: SolUsdPrice | null) {
  const values = records.flatMap(record => {
    const value = reportValue(record, currency, quote);
    return value ? [value] : [];
  });
  const wins = values.filter(pnl => pnl.value > 0).length;
  const losses = values.filter(pnl => pnl.value < 0).length;
  let total = 0;
  let residual = 0;
  for (const { value } of values) {
    const next = total + value;
    residual += Math.abs(total) >= Math.abs(value) ? (total - next) + value : (value - next) + total;
    total = next;
  }
  return {
    total: total + residual,
    known: values.length, wins, losses, unknown: records.length - values.length,
    estimated: values.filter(pnl => pnl.estimated).length,
    bases: [...new Set(values.map(pnl => pnl.basis))],
    winRate: values.length ? wins / values.length * 100 : null,
    currency,
  };
}

export const sol = (value: number | null | undefined, decimals = 4) =>
  Number.isFinite(value) ? value!.toFixed(decimals) + " SOL" : "N/A";
export const pct = (value: number | null | undefined) =>
  Number.isFinite(value) ? value!.toFixed(2) + "%" : "N/A";

export function adaptiveAmount(value: number | null, decimals: number, signed = false, maxDecimals = 12): string {
  if (!finite(value)) return "N/A";
  const abs = Math.abs(value);
  const digits = abs > 0 && abs < 1 ? Math.max(decimals, Math.ceil(-Math.log10(abs)) + 1) : decimals;
  const number = digits > maxDecimals || abs >= 1e9
    ? abs.toExponential(2) : abs.toFixed(digits);
  return (value < 0 ? "-" : signed && value > 0 ? "+" : "") + number;
}

export function pnlMoney(value: number | null, currency: PnlCurrency, signed = true): string {
  return value === null ? "N/A" : adaptiveAmount(value, currency === "USD" ? 2 : 4, signed) + " " + currency;
}

export const reportAmount = (totals: ReturnType<typeof exitTotals>) =>
  !totals.known ? "N/A" : (totals.estimated || totals.unknown ? "≈ " : "") + pnlMoney(totals.total, totals.currency);

export function shiftMonth(month: string, shift: number): string {
  const [year, mon] = month.split("-").map(Number);
  return new Date(Date.UTC(year, mon - 1 + shift, 1)).toISOString().slice(0, 7);
}

export function monthlyCalendar(month: string, history: ExitRecord[], requested: PnlCurrency = "SOL", quote?: SolUsdPrice | null) {
  const [year, mon] = month.split("-").map(Number);
  const records = realExits(history).filter(r => witaDay(Date.parse(r.timestamp)).startsWith(month + "-"));
  const requestedTotals = exitTotals(records, requested, quote);
  const solTotals = requested === "USD" ? exitTotals(records) : requestedTotals;
  const totals = requested === "USD" && !requestedTotals.known && solTotals.known ? solTotals : requestedTotals;
  const days = Array.from({ length: new Date(Date.UTC(year, mon, 0)).getUTCDate() }, (_, i) => {
    const date = month + "-" + String(i + 1).padStart(2, "0");
    const items = records.filter(r => witaDay(Date.parse(r.timestamp)) === date);
    const day = exitTotals(items, totals.currency, quote);
    const fallback = totals.currency === "USD" && !day.known ? exitTotals(items) : null;
    return { date, items, ...day, fallback: fallback?.known ? fallback : null };
  });
  const ranked = days.filter(d => d.known).sort((a, b) => b.total - a.total);
  return {
    days, offset: (new Date(Date.UTC(year, mon - 1, 1)).getUTCDay() + 6) % 7,
    ...totals, requested, solKnown: solTotals.known,
    green: days.filter(d => d.known && !d.unknown && d.total > 0).length,
    red: days.filter(d => d.known && !d.unknown && d.total < 0).length,
    best: ranked[0] ?? null, worst: ranked.at(-1) ?? null,
  };
}
