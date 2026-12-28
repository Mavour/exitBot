import { Resvg } from "@resvg/resvg-js";
import { escapeHtml } from "./telegram-format";
export { calendarPng, closeCardPng as receiptPng } from "./lp-close-cards";

const forest = "#234D3B";
const teal = "#36C9A4";
const red = "#9B4D51";
const ink = "#0B0E13";
const paper = "#F5F2E8";
const mono = "DejaVu Sans Mono, Consolas, monospace";
const serif = "DejaVu Serif, Georgia, serif";
const width = 900;

function text(x: number, y: number, value: unknown, size = 30, color = forest, family = mono) {
  return `<text x="${x}" y="${y}" fill="${color}" font-size="${size}" font-family="${family}">${escapeHtml(value)}</text>`;
}
function rect(x: number, y: number, w: number, h: number, color: string, rx = 0) {
  return `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${color}" rx="${rx}"/>`;
}
function png(height: number, content: string, dark = false): Buffer {
  const texture = dark ? "" : '<defs><pattern id="paper" width="7" height="7" patternUnits="userSpaceOnUse"><circle cx="2" cy="2" r=".6" fill="#534737" opacity=".13"/></pattern></defs>' +
    rect(0, 0, width, height, "url(#paper)");
  const markup = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${rect(0, 0, width, height, dark ? ink : paper)}${texture}${content}</svg>`;
  return new Resvg(markup, { font: { defaultFontFamily: "DejaVu Sans" } }).render().asPng();
}

function bars(values: number[], top: number, height: number, dark = false, activeIndex = -1) {
  if (!values.length) return text(54, top + 48, "Distribusi bin N/A", 29, dark ? "#AFB9C8" : forest);
  const count = Math.min(112, values.length);
  const grouped = Array.from({ length: count }, (_, index) =>
    values.slice(Math.floor(index * values.length / count), Math.floor((index + 1) * values.length / count))
      .reduce((sum, value) => sum + (Number.isFinite(value) && value > 0 ? value : 0), 0));
  const max = Math.max(...grouped, 1);
  const step = 792 / count;
  const cursor = activeIndex >= 0 && activeIndex < values.length ? 54 + (activeIndex + 0.5) * 792 / values.length : -1;
  return grouped.map((value, i) => {
    const h = Math.max(2, value * height / max);
    return rect(54 + i * step, top + height - h, Math.max(1, step - 2), h, dark ? teal : forest, 2);
  }).join("") + (cursor < 0 ? "" : rect(cursor, top, 3, height + 12, "#EAB468"));
}

export function binsPng(input: { pair: string; range: string; status: string; price: string; active: string; bins: number[]; activeIndex: number }): Buffer {
  return png(640, rect(30, 30, 840, 580, "#141A22", 22) +
    text(54, 84, "EXITBOT  /  LIVE BINS", 28, teal) +
    text(54, 160, input.pair.slice(0, 24), 56, "#EEF3F7", serif) +
    text(54, 218, input.status, 32, input.status === "IN RANGE" ? teal : "#EAB468") +
    text(54, 268, input.price, 29, "#EEF3F7") +
    text(54, 321, input.active, 28, "#EAB468") +
    bars(input.bins, 364, 150, true, input.activeIndex) +
    text(54, 571, input.range, 28, "#AFB9C8"), true);
}


export function dashboardPng(input: {
  mode: string;
  active: number;
  metrics: [string, string][];
  positions: { pair: string; time: string }[];
  note: string;
}): Buffer {
  const positions = input.positions.slice(0, 6);
  return png(755 + positions.length * 55,
    text(44, 62, "EXITBOT  /  LP MANAGER", 28, teal) +
    text(44, 148, "Dashboard", 65, "#EEF3F7", serif) +
    text(46, 204, input.active + " posisi aktif  ·  " + input.mode, 29, "#AFB9C8") +
    input.metrics.map(([label, value], i) => {
      const x = i % 2 ? 455 : 44;
      const y = 243 + Math.floor(i / 2) * 120;
      return rect(x, y, 399, 105, "#141A22", 16) + text(x + 21, y + 38, label, 27, "#AFB9C8") +
        text(x + 21, y + 83, value, 37, value.startsWith("-") || value.startsWith("≈ -") ? "#E39792" : teal, serif);
    }).join("") +
    text(46, 654, input.note, 25, "#AFB9C8") +
    (positions.length ? text(46, 718, "Posisi aktif", 32, "#EEF3F7", serif) : "") +
    positions.map((p, i) =>
      text(46, 771 + i * 55, p.pair.slice(0, 26), 30, "#EEF3F7") +
      text(574, 771 + i * 55, p.time, 28, "#AFB9C8")
    ).join(""), true);
}
