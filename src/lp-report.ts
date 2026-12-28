import type { ExitRecord } from "./exit-record";
import { realExits, realizedPnl } from "./exit-history";

const zone = "Asia/Makassar";
const dateFormat = new Intl.DateTimeFormat("en-CA", {
  timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit",
});
export const witaDay = (time: number | Date = Date.now()) => dateFormat.format(time);
export const witaTime = (time: number) => new Intl.DateTimeFormat("id-ID", {
  timeZone: zone, day: "2-digit", month: "short", year: "numeric",
  hour: "2-digit", minute: "2-digit", hour12: false,
}).format(time) + " WITA";

export function reportPnl(r: ExitRecord): number | null {
  return r.accounting === "estimate" && Number.isFinite(r.pnlSol) ? r.pnlSol : realizedPnl(r);
}

export function exitTotals(records: ExitRecord[]) {
  const values = records.map(reportPnl).filter((value): value is number => value !== null);
  const wins = values.filter(value => value > 0).length;
  const losses = values.filter(value => value < 0).length;
  return {
    total: values.reduce((sum, value) => sum + value, 0),
    known: values.length, wins, losses, unknown: records.length - values.length,
    estimated: records.filter(r => r.accounting === "estimate").length,
    winRate: values.length ? wins / values.length * 100 : null,
  };
}

export const sol = (value: number | null | undefined, decimals = 4) =>
  Number.isFinite(value) ? value!.toFixed(decimals) + " SOL" : "N/A";
export const pct = (value: number | null | undefined) =>
  Number.isFinite(value) ? value!.toFixed(2) + "%" : "N/A";
export const reportAmount = (totals: ReturnType<typeof exitTotals>) =>
  totals.unknown && !totals.known ? "N/A"
    : (totals.estimated || totals.unknown ? "≈ " : "") + sol(totals.total);

export function shiftMonth(month: string, shift: number): string {
  const [year, mon] = month.split("-").map(Number);
  return new Date(Date.UTC(year, mon - 1 + shift, 1)).toISOString().slice(0, 7);
}

export function monthlyCalendar(month: string, history: ExitRecord[]) {
  const [year, mon] = month.split("-").map(Number);
  const records = realExits(history).filter(r => witaDay(Date.parse(r.timestamp)).startsWith(month + "-"));
  const days = Array.from({ length: new Date(Date.UTC(year, mon, 0)).getUTCDate() }, (_, i) => {
    const date = month + "-" + String(i + 1).padStart(2, "0");
    const items = records.filter(r => witaDay(Date.parse(r.timestamp)) === date);
    return { date, items, ...exitTotals(items) };
  });
  const completeDays = days.filter(d => d.items.length && d.unknown === 0);
  const ranked = completeDays.sort((a, b) => b.total - a.total);
  return {
    days, offset: (new Date(Date.UTC(year, mon - 1, 1)).getUTCDay() + 6) % 7,
    ...exitTotals(records), green: ranked.filter(d => d.total > 0).length, red: ranked.filter(d => d.total < 0).length,
    best: ranked[0] ?? null, worst: ranked.at(-1) ?? null,
  };
}
