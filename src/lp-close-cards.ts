import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Resvg } from "@resvg/resvg-js";
import type { ExitRecord } from "./exit-record";
import { adaptiveAmount, monthlyCalendar, pnlMoney, reportValue } from "./lp-report";
import type { PnlCurrency } from "./lp-report";
import { escapeHtml } from "./telegram-format";

const width = 900;
const cream = "#F6E8D0";
const gold = "#DF9E52";
const green = "#3CF479";
const red = "#FF6049";
const gray = "#ACA6A0";
const font = "DejaVu Sans, Arial, sans-serif";
const condensed = "DejaVu Sans Condensed, Arial Narrow, DejaVu Sans, sans-serif";
const artwork = resolve(__dirname, "..", "assets", "samurai-front.png");
let samurai: string | undefined;

type Anchor = "start" | "middle" | "end";
function text(x: number, y: number, value: string, size: number, color = cream, anchor: Anchor = "start", narrow = false) {
  return `<text x="${x}" y="${y}" fill="${color}" text-anchor="${anchor}" font-size="${size}" font-weight="bold" font-family="${narrow ? condensed : font}">${escapeHtml(value)}</text>`;
}
function fitted(x: number, y: number, value: string, size: number, max: number, color = cream, anchor: Anchor = "start") {
  return text(x, y, value, Math.min(size, Math.floor(max / Math.max(1, Array.from(value).length * .72))), color, anchor);
}
function box(x: number, y: number, w: number, h: number, fill: string, radius = 0) {
  return `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${fill}" rx="${radius}"/>`;
}
function line(x: number, y: number, x2: number, y2 = y, stroke = gold, thickness = 2) {
  return `<path d="M${x} ${y}L${x2} ${y2}" stroke="${stroke}" stroke-width="${thickness}"/>`;
}
function tint(value: number | null) {
  return value === null || value === 0 ? gray : value > 0 ? green : red;
}
function amount(value: number | null | undefined, decimals: number, signed = false) {
  if (value == null || !Number.isFinite(value)) return "N/A";
  const abs = Math.abs(value);
  const digits = abs > 0 && abs < 0.01 ? Math.min(7, Math.max(decimals, Math.ceil(-Math.log10(abs)) + 1)) : decimals;
  const body = abs >= 10000 || abs > 0 && abs < 0.000001 ? abs.toExponential(1) : abs.toFixed(digits);
  return (value < 0 ? "-" : signed && value > 0 ? "+" : "") + body;
}
function frame(height: number, title: string, content: string): Buffer {
  const markup = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${width}" height="${height}">
    <defs>
      <linearGradient id="card" x2=".85" y2="1"><stop stop-color="#191816"/><stop offset="1" stop-color="#101010"/></linearGradient>
      <linearGradient id="art-fade" x2="0" y2="1"><stop offset=".60" stop-color="#141311" stop-opacity="0"/><stop offset="1" stop-color="#141311"/></linearGradient>
    </defs>
    ${box(0, 0, width, height, "#090909")}${box(15, 14, 870, height - 28, "url(#card)", 17)}
    ${content}
    ${text(49, 96, "EXITBOT", 62)}
    ${text(385, 96, "/", 58, "#EF4E35")}
    ${text(435, 89, title, 31, cream, "start", true)}
  </svg>`;
  return new Resvg(markup, { font: { defaultFontFamily: "DejaVu Sans" } }).render().asPng();
}

function hero(height: number) {
  samurai ??= readFileSync(artwork).toString("base64");
  return line(50, 122, 850) +
    `<image x="519" y="100" width="357" height="${height}" preserveAspectRatio="xMaxYMin meet" xlink:href="data:image/png;base64,${samurai}"/>` +
    box(519, 135, 357, height - 35, "url(#art-fade)");
}

function duration(record: ExitRecord) {
  const milliseconds = Date.parse(record.timestamp) - (record.openedAtMs ?? NaN);
  if (!Number.isFinite(milliseconds) || milliseconds < 0) return "N/A";
  const minutes = Math.floor(milliseconds / 60_000);
  if (!minutes) return "<1m";
  if (minutes < 60) return minutes + "m";
  if (minutes < 1440) return Math.floor(minutes / 60) + "h " + minutes % 60 + "m";
  return Math.floor(minutes / 1440) + "d " + Math.floor(minutes % 1440 / 60) + "h";
}

function chart(record: ExitRecord, pnl: number | null) {
  const series = record.pnlSeries?.filter(Number.isFinite).slice(-60) ?? [];
  const bins = record.chart?.filter(Number.isFinite).slice(0, 256) ?? [];
  const pnlChart = series.length >= 2 || series.length === 1 && pnl !== null;
  const data = pnlChart ? [...series, ...(pnl === null ? [] : [pnl])] : bins;
  const label = pnlChart ? "POSITION P&L · SOL" : data.length >= 2 ? "LIQUIDITY BY BIN" : "CHART N/A";
  if (data.length < 2) return line(50, 515, 850, 515, "#383431") + text(52, 476, label, 22, gray);
  const color = pnlChart ? tint(pnl) : gray;
  const min = Math.min(...data);
  const max = Math.max(...data);
  const points = data.map((value, index) => [
    50 + index / (data.length - 1) * 800,
    max === min ? 452 : 500 - (value - min) / (max - min) * 82,
  ]);
  const path = points.map(([x, y]) => `${x.toFixed(1)} ${y.toFixed(1)}`).join("L");
  const [x, y] = points.at(-1)!;
  return `<defs><linearGradient id="chart-fill" x2="0" y2="1"><stop stop-color="${color}" stop-opacity=".38"/><stop offset="1" stop-color="${color}" stop-opacity="0"/></linearGradient></defs>
    <path d="M${path}L850 551H50Z" fill="url(#chart-fill)"/>
    <path d="M${path}" fill="none" stroke="${color}" stroke-width="5" stroke-linejoin="round"/>
    <circle cx="${x}" cy="${y}" r="7" fill="${color}"/>` + text(54, 402, label, 19, gray, "start", true);
}

export function closeCardPng(record: ExitRecord): Buffer {
  const simulation = record.dryRun;
  const confirmed = !simulation && (record.closeAttribution === "BOT_CONFIRMED" ||
    record.closeAttribution === "MANUAL_EXTERNAL" && !!record.txSig);
  const closedOnChain = !simulation && (confirmed || record.closeAttribution === "MANUAL_EXTERNAL" ||
    record.closeAttribution === "BOT_UNCONFIRMED_BUT_CLOSED");
  const evidence = reportValue({ ...record, dryRun: false });
  const pnl = evidence?.value ?? null;
  const shown = (value: number | null | undefined, units: string, decimals: number, signed = false) =>
    value != null && Number.isFinite(value) ? amount(value, decimals, signed) + units : "N/A";
  const approximation = evidence?.estimated ? "≈ " : "";
  const reason = {
    TRAILING_PROFIT: "Trailing profit", HARD_STOP_LOSS: "Hard stop loss",
    RSI_BB: "RSI + Bollinger Bands", RSI_MACD: "RSI + MACD", MANUAL: "Manual close",
  }[record.triggerType ?? (record.exitSource === "MANUAL" ? "MANUAL" : "RSI_BB")];
  const rows = [
    ["CAPITAL", shown(record.depositValueSol, " SOL", 3), cream],
    ["EXIT VALUE", shown(record.exitValueSol, " SOL", 3), cream],
    ["NET P&L", approximation + shown(pnl, " SOL", 3, true), tint(pnl)],
    ["DURATION", duration(record), cream],
    ["EXIT REASON", record.triggerType || record.exitSource === "MANUAL" ? reason : "N/A", cream],
  ];
  const status = simulation ? "SIMULATION" : confirmed ? "CONFIRMED" : closedOnChain ? "CLOSED ON-CHAIN" : "STATUS UNKNOWN";
  const roi = pnl === null ? null : record.pnlEstimate && record.accounting !== "reconciled"
    ? (record.depositValueSol ? pnl / record.depositValueSol * 100 : null) : record.pnlPercent;
  return frame(1120, simulation ? "CLOSE PREVIEW" : closedOnChain ? "POSITION CLOSED" : "CLOSE STATUS",
    hero(357) + box(50, 152, 8, 43, "#EA4C39") +
    fitted(75, 188, (record.tokenXSymbol + "/" + record.tokenYSymbol).toUpperCase().slice(0, 40), 44, 445) +
    fitted(49, 328, approximation + shown(roi, "%", 2, true), 106, 474, tint(pnl)) +
    fitted(53, 383, approximation + shown(pnl, " SOL", 3, true), 56, 450, tint(pnl)) +
    chart(record, pnl) + line(50, 552, 850, 552, "#C6A278") +
    rows.map(([label, value, color], i) => {
      const y = 603 + i * 60;
      return text(55, y, label, 28) + fitted(847, y, value, 31, 500, value === "N/A" ? gray : color, "end") +
        line(55, y + 17, 847, y + 17, "#625B53", 1.5);
    }).join("") +
    `<circle cx="66" cy="1005" r="15" fill="${confirmed ? green : gray}"/>` +
    text(105, 1020, status, 45) + line(583, 1005, 850));
}

function calendarTotal(value: number | null, currency: PnlCurrency, approximate: boolean, partial: boolean) {
  const label = (approximate ? "≈ " : "") + adaptiveAmount(value, currency === "USD" ? 2 : 4, true);
  if (value === null) return text(49, 350, label, 86, gray);
  const size = Math.min(99, Math.floor(375 / (label.length * .68)));
  return `<text x="49" y="350" font-size="${size}" font-family="${font}" font-weight="bold" fill="${partial ? cream : tint(value)}">${escapeHtml(label)}<tspan dx="8" font-size="${Math.floor(size * .56)}">${currency}</tspan></text>`;
}

export function calendarPng(month: string, calendar: ReturnType<typeof monthlyCalendar>): Buffer {
  const x0 = 48;
  const y0 = 455;
  const column = 115;
  const row = 77;
  const weeks = Math.ceil((calendar.offset + calendar.days.length) / 7);
  const footer = y0 + weeks * row + 25;
  const monthName = new Intl.DateTimeFormat("en", { month: "long", year: "numeric", timeZone: "UTC" })
    .format(new Date(month + "-01T00:00:00Z")).toUpperCase();
  const sum = calendar.known ? calendar.total : null;
  const partial = calendar.unknown > 0;
  const approximate = (calendar.estimated > 0 || partial) && sum !== null;
  const closes = calendar.known + calendar.unknown;
  const stat = (label: string, value: number | null, y: number) => text(638, y, label, 24) +
    fitted(638, y + 40, (value !== null && approximate ? "≈ " : "") + pnlMoney(value, calendar.currency),
      35, 211, partial ? gray : tint(value));
  return frame(footer + 234, "MONTHLY P&L",
    hero(340) + fitted(49, 198, monthName, 45, 475) +
    text(52, 251, partial && sum !== null ? "SUBTOTAL P&L" : "NET P&L", 28) +
    calendarTotal(sum, calendar.currency, approximate, partial) +
    text(51, 384, "WITA (UTC+8)", 18, gray) +
    ["MON", "TUE", "WED", "THU", "FRI", "SAT", "SUN"].map((day, i) =>
      text(x0 + i * column + 54, 436, day, 25, cream, "middle", true)).join("") +
    Array.from({ length: weeks * 7 }, (_, cell) => {
      const day = calendar.days[cell - calendar.offset];
      const totals = day?.fallback ?? day;
      const value = totals?.known ? totals.total : null;
      const partial = value !== null && !!(totals?.unknown || day?.fallback);
      const x = x0 + cell % 7 * column;
      const y = y0 + Math.floor(cell / 7) * row;
      const background = partial || value === null || value === 0 ? "#242323" : value > 0 ? "#193725" : "#492420";
      const milli = totals?.currency === "SOL" && value !== null && Math.abs(value) > 0 && Math.abs(value) < 0.001;
      const display = !day?.items.length ? "" : (totals?.estimated && value !== null ? "≈" : "") +
        (milli ? adaptiveAmount(value * 1000, 2, true, 5) + "m" : adaptiveAmount(value, 2, true, 5));
      return box(x, y, 109, 71, background, 11) + (day ? text(x + 11, y + 29, day.date.slice(-2).replace(/^0/, ""), 28) +
        (partial ? text(x + 99, y + 27, day.fallback ? "SOL*" : "*", day.fallback ? 17 : 22, gray, "end") : "") +
        (display ? fitted(x + 99, y + 60, display, 24, 98, partial ? cream : tint(value), "end") : "") : "");
    }).join("") +
    line(51, footer, 850) +
    line(274, footer + 33, 274, footer + 173, "#807363", 1.5) +
    line(603, footer + 33, 603, footer + 173, "#807363", 1.5) +
    fitted(68, footer + 112, String(closes), 85, 188) +
    text(70, footer + 156, "CLOSED", 27) +
    fitted(310, footer + 101, calendar.winRate === null ? "N/A" :
      (approximate ? "≈ " : "") + amount(calendar.winRate, 1) + "%", 67, 272) +
    text(310, footer + 137, "WIN RATE", 26) +
    text(310, footer + 170, calendar.known + " / " + closes + " WITH P&L", 22, gray) +
    stat("BEST DAY", calendar.best?.total ?? null, footer + 57) +
    stat("WORST DAY", calendar.worst?.total ?? null, footer + 139));
}
