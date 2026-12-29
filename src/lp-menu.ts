import DLMM, { getPriceOfBinByBinId } from "@meteora-ag/dlmm";
import { CONFIG } from "./config";
import { getExitHistory, realExits } from "./exit-history";
import { adaptiveAmount, exitTotals, monthlyCalendar, pct, pnlMoney, reportAmount, reportValue, shiftMonth, sol, witaDay, witaTime } from "./lp-report";
import type { PnlCurrency } from "./lp-report";
import { readState, stateFile, writeState } from "./state-file";
import { solUsdPrices } from "./status-price";
import { binsPng, calendarPng, dashboardPng } from "./lp-render";
import { sendLpImage } from "./lp-images";
import { getTrackedPositionsSnapshot } from "./tracked-state";
import { escapeHtml, shortenAddress } from "./telegram-format";
import { freshPnl } from "./pnl-freshness";
import { withRpcFallback } from "./rpc-manager";
import { estimateReopen, getReposition, parseReposition, repositionPlan, saveReposition } from "./reposition-preview";
import { formatUnits } from "./exit-proceeds";
import type { ActivePosition } from "./position-fetcher";

type Button = { text: string; callback_data: string } | { text: string; url: string };
export const button = (text: string, callback_data: string): Button => ({ text, callback_data });
export const keyboard = (...inline_keyboard: Button[][]) => ({ inline_keyboard });
const home = button("‹ Menu", "lp_menu");
const WITA_MONTH = () => witaDay().slice(0, 7);

export const managerMenu = () => keyboard(
  [button("Dashboard", "lp_dash"), button("Posisi", "lp_positions")],
  [button("Live Bins", "lp_bins"), button("Kalender", "lp_cal")],
  [button("Riwayat", "lp_history"), button("Settings", "lp_settings")],
  [button("Alerts", "lp_alerts")],
);
const currencyFile = stateFile("calendar-currency");
export function selectedCurrency(chat: number, choice?: string, file = currencyFile): PnlCurrency {
  const saved = readState<Record<string, PnlCurrency>>(file, {}, data =>
    !!data && typeof data === "object" && !Array.isArray(data));
  if (choice === "SOL" || choice === "USD") {
    if (saved[chat] !== choice) writeState(file, { ...saved, [chat]: choice });
    return choice;
  }
  return saved[chat] === "USD" ? "USD" : "SOL";
}

function valuationNotes(
  totals: ReturnType<typeof exitTotals> & { requested: PnlCurrency; solKnown: number },
  quote: ReturnType<typeof solUsdPrices.get>
): string[] {
  if (totals.requested !== "USD") return [];
  if (totals.currency === "SOL" && totals.solKnown) return ["Kurs USD tidak tersedia; nilai SOL ditampilkan."];
  return [
    ...(totals.bases.includes("close_usd") ? ["USD historis dari valuasi close yang tersimpan."] : []),
    ...(totals.bases.includes("close_rate") ? ["≈ Konversi dengan kurs SOL/USD saat close."] : []),
    ...(totals.bases.includes("current_rate") && quote
      ? ["≈ Kurs saat ini " + pnlMoney(quote.price, "USD", false) + "/SOL · " + witaTime(Date.parse(quote.updatedAt))] : []),
    ...(totals.solKnown > totals.known ? [totals.solKnown - totals.known + " close punya P&L SOL, kurs USD belum tersedia."] : []),
  ];
}

const pair = (p: ActivePosition) => escapeHtml(p.tokenXSymbol + "/" + p.tokenYSymbol);
const address = (p: ActivePosition) => p.positionPubkey.toBase58();

export function rangeState(active: number | null, lower: number, upper: number) {
  return active === null ? "UNKNOWN" : active < lower || active > upper ? "OUT OF RANGE" : "IN RANGE";
}

function duration(time?: number): string {
  if (!time || time > Date.now()) return "N/A";
  const mins = Math.floor((Date.now() - time) / 60000);
  return mins >= 1440 ? `${Math.floor(mins / 1440)}h ${Math.floor(mins % 1440 / 60)}j`
    : `${Math.floor(mins / 60)}j ${mins % 60}m`;
}

function marketLinks(pos: ActivePosition): Button[] {
  const mint = pos.baseTokenMint === "So11111111111111111111111111111111111111112" ? pos.quoteTokenMint : pos.baseTokenMint;
  return [
    { text: "Meteora ↗", url: "https://app.meteora.ag/dlmm/" + pos.poolAddress.toBase58() },
    { text: "GMGN ↗", url: "https://gmgn.ai/sol/token/" + mint },
    { text: "DexScreener ↗", url: "https://dexscreener.com/solana/" + pos.poolAddress.toBase58() },
  ];
}
const ageLimit = () => Math.max(30_000, CONFIG.pollIntervalMs * 2);
const setupInput = new Map<number, string>();

export function hasPreviewInput(chat: number): boolean { return setupInput.has(chat); }

export async function receivePreviewInput(chat: number, input: string, send: Send): Promise<void> {
  const key = setupInput.get(chat);
  if (!key) return;
  if (input === "/cancel") {
    setupInput.delete(chat);
    await send("Pengaturan preview dibatalkan.", keyboard([home]));
    return;
  }
  if (!getTrackedPositionsSnapshot().some(p => address(p) === key)) {
    setupInput.delete(chat);
    await send("Posisi sudah tidak aktif.", keyboard([home]));
    return;
  }
  const value = parseReposition(input, getReposition(key, CONFIG.slippageBps));
  if (!value) {
    await send("Format belum valid. Contoh 7.5 0.05 100 60 SPOT. Kirim /cancel untuk batal.");
    return;
  }
  saveReposition(key, value);
  setupInput.delete(chat);
  await send("Pengaturan preview tersimpan.", keyboard([button("Lihat preview", "lp_rep:" + key), home]));
}

type Send = (text: string, markup?: ReturnType<typeof keyboard>) => Promise<void>;

function dashboard(positions: ActivePosition[]) {
  const pnls = positions.map(p => p.pnl?.observedAtMs && (!p.displayPnl?.observedAtMs ||
    p.pnl.observedAtMs >= p.displayPnl.observedAtMs) ? p.pnl : p.displayPnl ?? p.pnl);
  const cached = positions.filter(p => !freshPnl(p.pnl, Date.now(), ageLimit())).length;
  const sum = (key: "depositValueSol" | "currentValueSol" | "totalFeeEarnedSol" | "pnlSol") =>
    pnls.some(p => !p) ? "N/A" : (cached ? "≈ " : "") + sol(pnls.reduce((total, p) => total + (p?.[key] ?? 0), 0));
  const records = realExits(getExitHistory());
  const totals = exitTotals(records);
  return {
    mode: CONFIG.dryRun ? "DRY RUN" : "LIVE",
    active: positions.length,
    metrics: [
      ["Modal", sum("depositValueSol")], ["Nilai LP", sum("currentValueSol")],
      ["Fee LP aktif", sum("totalFeeEarnedSol")], ["Unrealized P/L", sum("pnlSol")],
      [totals.estimated || totals.unknown ? "P&L histori" : "Realized P/L", reportAmount(totals)], ["Win rate", pct(totals.winRate)],
    ] as [string, string][],
    positions: positions.map(p => ({ pair: p.tokenXSymbol + "/" + p.tokenYSymbol, time: duration(p.openedAtMs) })),
    note: totals.wins + " profit · " + totals.losses + " loss · " + totals.unknown + " P/L N/A",
    cached, estimated: totals.estimated,
  };
}

export async function handleLpMenu(chat: number, data: string, send: Send, messageId?: number): Promise<void> {
  const [view, argument, setting, currencyChoice] = data.split(":");
  const arg = view === "lp_cal" && !argument ? WITA_MONTH() : argument;
  const positions = getTrackedPositionsSnapshot();
  if (view === "lp_menu") return send("<b>ExitBot · LP Manager</b>", managerMenu());
  if (view === "lp_dash" || view === "lp_drf") {
    const summary = dashboard(positions);
    const caption = [
      "Dashboard · " + summary.mode,
      ...summary.metrics.map(([label, value]) => label + "  " + value),
      ...(summary.cached ? [summary.cached + " posisi dengan P/L yang belum diperbarui"] : []),
      ...(summary.estimated ? [summary.estimated + " close dengan estimasi P/L"] : []),
    ].join("\n");
    await sendLpImage(dashboardPng(summary), "exitbot-dashboard.png", caption,
      keyboard([button("↻ Refresh", "lp_drf"), button("Posisi", "lp_positions")], [home]),
      view === "lp_drf" ? messageId : undefined);
    return;
  }
  if (view === "lp_alerts") {
    const alerts = positions.filter(p => !freshPnl(p.pnl, Date.now(), ageLimit()) || p.activeBinId === null || !p.isInRange);
    return send(["<b>ExitBot · Alerts</b>", ...alerts.slice(0, 20).map(p =>
      `${pair(p)} · ${!freshPnl(p.pnl, Date.now(), ageLimit()) ? "P/L stale atau N/A" : rangeState(p.activeBinId, p.binRange.fromBinId, p.binRange.toBinId)}`),
      ...(alerts.length ? [] : ["Tidak ada alert posisi aktif."])].join("\n"), keyboard([home]));
  }
  if (view === "lp_positions" || view === "lp_bins") {
    const offset = Number(arg || 0);
    const valid = Number.isInteger(offset) && offset >= 0 && offset < positions.length ? offset : 0;
    const prefix = view === "lp_positions" ? "lp_pos:" : "lp_bin:";
    const rows = positions.slice(valid, valid + 8).map(p => [
      button(`${p.tokenXSymbol}/${p.tokenYSymbol} · ${shortenAddress(address(p))}`.slice(0, 56), prefix + address(p)),
    ]);
    const nav = [];
    if (valid > 0) nav.push(button("‹ Prev", view + ":" + (valid - 8)));
    if (valid + 8 < positions.length) nav.push(button("Next ›", view + ":" + (valid + 8)));
    return send(`<b>ExitBot · ${view === "lp_positions" ? "Posisi" : "Live Bins"}</b>\n${positions.length ? positions.length + " posisi aktif" : "Tidak ada posisi aktif."}`,
      keyboard(...rows, ...(nav.length ? [nav] : []), [home]));
  }

  const isCalendar = view === "lp_cal" && /^20\d{2}-(0[1-9]|1[0-2])$/.test(arg ?? "");
  const isDay = view === "lp_day" && /^20\d{2}-(0[1-9]|1[0-2])-\d{2}$/.test(arg ?? "");
  if (isCalendar || isDay) {
    const month = arg.slice(0, 7);
    const currency = selectedCurrency(chat, currencyChoice);
    if (currency === "USD" && !solUsdPrices.get()) await solUsdPrices.refresh();
    const quote = currency === "USD" ? solUsdPrices.get() : null;
    const calendar = monthlyCalendar(month, getExitHistory(), currency, quote);
    const page = /^\d{1,3}$/.test(setting ?? "") ? Number(setting) : 0;
    const menu = ["SOL", "USD"].map(unit => button(
      (unit === currency ? "✓ " : "") + unit, view + ":e:" + arg + ":" + page + ":" + unit,
    ));
    if (isCalendar) {
      const activeDays = calendar.days.filter(day => day.items.length);
      const detail = activeDays.slice(page * 8, page * 8 + 8).map(day => button(day.date.slice(-2), "lp_day:" + day.date));
      const nav = [button("‹ " + shiftMonth(month, -1), "lp_cal:e:" + shiftMonth(month, -1)),
        button(shiftMonth(month, 1) + " ›", "lp_cal:e:" + shiftMonth(month, 1))];
      const more = [
        ...(page ? [button("‹ Tanggal", "lp_cal:e:" + arg + ":" + (page - 1))] : []),
        ...(activeDays.length > (page + 1) * 8 ? [button("Tanggal ›", "lp_cal:e:" + arg + ":" + (page + 1))] : []),
      ];
      const rankAmount = (day: typeof calendar.worst) => day
        ? reportAmount({ ...day, estimated: day.estimated || calendar.estimated, unknown: day.unknown || calendar.unknown })
        : "N/A";
      const caption = [
        "Kalender " + month + " · WITA · " + calendar.currency,
        "Best " + rankAmount(calendar.best) + " · Worst " + rankAmount(calendar.worst),
        calendar.known + "/" + (calendar.known + calendar.unknown) + " close punya P&L · " + calendar.estimated + " estimasi",
        ...(calendar.unknown && calendar.known ? ["* Subtotal; win rate dan best/worst memakai data yang ada."] : []),
        ...(calendar.currency === "SOL" || calendar.days.some(day => day.fallback) ? ["m = 0,001 SOL"] : []),
        ...valuationNotes(calendar, quote),
      ].join("\n");
      await sendLpImage(calendarPng(month, calendar), "exitbot-calendar.png", caption,
        keyboard(menu, nav, ...(detail.length ? [detail.slice(0, 4), ...(detail.length > 4 ? [detail.slice(4)] : [])] : []),
          ...(more.length ? [more] : []), [home]), messageId);
      return;
    }
    const day = calendar.days.find(d => d.date === arg);
    if (!day) return;
    const nav = [];
    if (page > 0) nav.push(button("‹ Prev", "lp_day:e:" + arg + ":" + (page - 1)));
    if (day.items.length > (page + 1) * 12) nav.push(button("Next ›", "lp_day:e:" + arg + ":" + (page + 1)));
    const total = day.fallback ?? day;
    return send([
      "<b>" + arg + " · WITA</b>",
      (total.unknown && total.known ? "Subtotal " : "P&L ") + reportAmount(total) +
        " · " + total.known + "/" + day.items.length + " close berangka",
      ...day.items.slice(page * 12, (page + 1) * 12).map(r => {
        const usd = reportValue(r, currency, quote);
        const pnl = usd ?? reportValue(r);
        const unit = usd ? currency : "SOL";
        const tx = r.txSig && /^[1-9A-HJ-NP-Za-km-z]{80,90}$/.test(r.txSig)
          ? ' · <a href="https://solscan.io/tx/' + r.txSig + '">Tx</a>' : "";
        const amount = pnl && unit === "SOL" && Math.abs(pnl.value) < 1 && pnl.value !== 0
          ? adaptiveAmount(pnl.value, 9, true) + " SOL" : pnlMoney(pnl?.value ?? null, unit);
        return escapeHtml((r.tokenXSymbol + "/" + r.tokenYSymbol).slice(0, 36)) +
          " · " + (pnl?.estimated ? "≈ " : "") + amount + " · " + witaTime(Date.parse(r.timestamp)) + tx;
      }),
      ...valuationNotes({ ...day, requested: currency, solKnown: exitTotals(day.items).known }, quote),
    ].join("\n"), keyboard(menu, ...(nav.length ? [nav] : []), [button("‹ Kalender", "lp_cal:" + month), home]));
  }

  const pos = positions.find(p => address(p) === arg);
  if (!pos) return send("Posisi sudah tidak aktif.", keyboard([home]));
  const key = address(pos);
  if (view === "lp_pos") {
    const pnl = pos.displayPnl ?? pos.pnl;
    return send([
      `<b>${pair(pos)}</b>`, `<code>${key}</code>`,
      `Durasi  ${duration(pos.openedAtMs)}`, `Modal  ${sol(pnl?.depositValueSol)}`,
      `Nilai LP  ${sol(pnl?.currentValueSol)}`, `Fee  ${sol(pnl?.totalFeeEarnedSol)}`, `P/L  ${sol(pnl?.pnlSol)} · ${pct(pnl?.pnlPercent)}`,
      ...(freshPnl(pos.pnl, Date.now(), ageLimit()) ? [] : ["P/L belum diperbarui"]),
    ].join("\n"), keyboard([button("Live Bins", "lp_bin:" + key), button("Reposition", "lp_rep:" + key)], marketLinks(pos), [home]));
  }
  if (view === "lp_bin" || view === "lp_rf") {
    let active: number | null = null;
    let price: number | null = null;
    let observed = pos.bins ?? [];
    let low = pos.binRange.fromBinId;
    let high = pos.binRange.toBinId;
    let live = false;
    let bounds = "";
    try {
      const refreshed = await withRpcFallback(async conn => {
        const pool = await DLMM.create(conn, pos.poolAddress);
        const [position, bin] = await Promise.all([pool.getPosition(pos.positionPubkey), pool.getActiveBin()]);
        return { pool, position, bin };
      });
      const { pool, position, bin } = refreshed;
      active = bin.binId;
      price = Number(bin.pricePerToken);
      low = position.positionData.lowerBinId;
      high = position.positionData.upperBinId;
      observed = position.positionData.positionBinData.map(item => ({ id: item.binId, liquidity: item.positionLiquidity }));
      const scale = 10 ** (pool.tokenX.mint.decimals - pool.tokenY.mint.decimals);
      const humanPrice = (id: number) => (getPriceOfBinByBinId(id, pool.lbPair.binStep).toNumber() * scale).toPrecision(6);
      bounds = "\nHarga batas " + humanPrice(low) + " – " + humanPrice(high) + " " + pos.tokenYSymbol;
      live = true;
    } catch { /* A cached distribution can be displayed with UNKNOWN range. */ }
    const distribution = new Map(observed.map(bin => [bin.id, Number(bin.liquidity)]));
    const values = observed.length ? Array.from({ length: high - low + 1 }, (_, i) => distribution.get(low + i) ?? 0) : [];
    const image = binsPng({
      pair: pos.tokenXSymbol + "/" + pos.tokenYSymbol, status: rangeState(active, low, high),
      price: `Harga  ${Number.isFinite(price) ? price!.toPrecision(7) : "N/A"} ${pos.tokenYSymbol}`,
      active: `Active bin  ${active ?? "N/A"}`, range: `Range  ${low} … ${high}`,
      bins: values, activeIndex: active === null ? -1 : active - low,
    });
    await sendLpImage(image, "exitbot-live-bins.png", live ? "Distribusi liquidity share on-chain" + bounds : "RPC belum tersedia · grafik terakhir jika ada",
      keyboard([button("↻ Refresh", "lp_rf:" + key), button("Reposition", "lp_rep:" + key)], marketLinks(pos), [home]),
      view === "lp_rf" ? messageId : undefined);
    return;
  }

  const prefs = getReposition(key, CONFIG.slippageBps);
  if (view === "lp_custom") {
    setupInput.set(chat, key);
    return send("Kirim lima nilai: ambang % · batas SOL · slippage bps · cooldown menit · strategi asal.\n<code>7.5 0.05 100 60 SPOT</code>\nStrategi: SPOT, CURVE, BID-ASK.");
  }
  if (view === "lp_set") {
    if (setting === "toggle") prefs.enabled = !prefs.enabled;
    else if (["5", "10", "20"].includes(setting)) prefs.threshold = Number(setting);
    else return;
    saveReposition(key, prefs);
  }
  if (view === "lp_rep" || view === "lp_set") {
    const plan = repositionPlan(pos, prefs);
    const estimate = plan ? await estimateReopen(pos, prefs, plan).catch(() => null) : null;
    const xDecimals = pos.dlmmPool.tokenX.mint.decimals;
    const yDecimals = pos.dlmmPool.tokenY.mint.decimals;
    const amount = (value: bigint, decimals: number) => formatUnits(value, decimals).slice(0, 18);
    return send([
      `<b>${pair(pos)} · Reposition preview</b>`,
      `Auto-preview  ${prefs.enabled ? "ON" : "OFF"} · simulasi`, `OOR atas  ${pct(plan?.above)} / ${pct(prefs.threshold)}`,
      `Strategi asal  ${prefs.strategy ?? "N/A · pilih melalui Custom"}`,
      `Close  ${pos.binRange.fromBinId} … ${pos.binRange.toBinId}`,
      `Reopen  ${plan ? plan.fromBinId + " … " + plan.toBinId + " · " + plan.bins + " bin" : "N/A"}`,
      ...(estimate ? [
        "Hasil close indikatif  " + amount(estimate.availableX, xDecimals) + " " + escapeHtml(pos.tokenXSymbol) +
          " / " + amount(estimate.availableY, yDecimals) + " " + escapeHtml(pos.tokenYSymbol),
        ...(estimate.neededY === null ? [] : [
          "Kebutuhan Y bila memakai semua X  " + amount(estimate.neededY, yDecimals) + " " + escapeHtml(pos.tokenYSymbol),
        ]),
      ] : []),
      `Rent reopen  ${estimate ? "≈ " + sol(estimate.rentSol) : "N/A"}`,
      `Batas biaya  ${sol(prefs.maxCostSol)} · ${estimate && estimate.rentSol > prefs.maxCostSol ? "melewati batas" : "biaya total N/A"}`,
      `Slippage maksimum  ${pct(prefs.maxSlippageBps / 100)} · estimasi N/A`,
      `Cooldown  ${prefs.cooldownMinutes} menit${plan?.cooldown ? " · sisa " + Math.ceil(plan.cooldown / 60000) + " menit" : ""}`,
    ].join("\n"), keyboard(
      [button(prefs.enabled ? "Matikan" : "Aktifkan preview", "lp_set:" + key + ":toggle"), button("Custom", "lp_custom:" + key)],
      [5, 10, 20].map(v => button(v + "%", "lp_set:" + key + ":" + v)),
      [home],
    ));
  }
}
