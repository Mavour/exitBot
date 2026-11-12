import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, Server } from "node:http";
import type { ExitRecord } from "./exit-history";
import type { TrackedPosition } from "./tracked-state";
import type { MonitorHealth } from "./api-health";
import type { SolUsdPrice } from "./status-price";

interface StatusConfig {
  dryRun: boolean;
  pollIntervalMs: number;
  hardStopLossEnabled: boolean;
  hardStopLossPnlPercent: number;
  slippageBps: number;
  rsiPeriod: number;
  rsiThreshold: number;
  bbExitBand: string;
  macdEnabled: boolean;
  indicatorExitMinPnlPercent: number;
  trailingArmPercent: number;
  trailingDropPercent: number;
}

export interface StatusApiOptions {
  enabled: boolean;
  host: string;
  port: number;
  apiKey: string;
  dayTimeZone: string;
}

export function readStatusApiOptions(env: NodeJS.ProcessEnv = process.env): StatusApiOptions {
  const enabled = env.STATUS_API_ENABLED || "true";
  if (!["true", "false", "1", "0"].includes(enabled)) throw new Error("Invalid STATUS_API_ENABLED");
  const host = env.STATUS_API_HOST || "127.0.0.1";
  const port = Number(env.STATUS_API_PORT || 9000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid STATUS_API_PORT");
  const apiKey = env.STATUS_API_KEY || "";
  if ((enabled === "true" || enabled === "1") && !["127.0.0.1", "::1", "localhost"].includes(host) && !apiKey.trim()) {
    throw new Error("STATUS_API_KEY is required for a non-loopback STATUS_API_HOST");
  }
  const dayTimeZone = env.STATUS_API_DAY_TIMEZONE || "UTC";
  new Intl.DateTimeFormat("en-CA", { timeZone: dayTimeZone }).format();
  return { enabled: enabled === "true" || enabled === "1", host, port, apiKey, dayTimeZone };
}

function finite(value: number): number | null {
  return Number.isFinite(value) ? value : null;
}

function reason(record: Pick<ExitRecord, "exitSource" | "triggerType" | "closeAttribution">) {
  if (record.exitSource === "MANUAL" || record.closeAttribution === "MANUAL_EXTERNAL" || record.triggerType === "MANUAL") return "manual";
  if (record.triggerType === "HARD_STOP_LOSS") return "stop_loss";
  if (["RSI_BB", "RSI_MACD", "TRAILING_PROFIT"].includes(record.triggerType || "")) return "take_profit";
  return "manual"; // Contract fallback for legacy records; reasonKnown=false below.
}

export function buildExitBotSnapshot(input: {
  config: StatusConfig;
  tracked: TrackedPosition[];
  history: ExitRecord[];
  health: MonitorHealth;
  price: SolUsdPrice | null;
  dayTimeZone?: string;
  now?: number;
}) {
  const { config, tracked, health } = input;
  const now = input.now ?? Date.now();
  const ts = new Date(now).toISOString();
  const dayTimeZone = input.dayTimeZone || "UTC";
  const formatter = new Intl.DateTimeFormat("en-CA", { timeZone: dayTimeZone });
  const day = (date: Date) => formatter.format(date);
  const today = day(new Date(now));
  const alerts: { id: string; level: "info" | "warn" | "critical"; message: string; ts: string }[] = [];
  const alert = (id: string, level: "info" | "warn" | "critical", message: string, at = ts) => alerts.push({ id, level, message, ts: at });
  const staleMs = Math.max(120_000, config.pollIntervalMs * 12);
  const updatedAt = health.lastCycleAt || health.lastPositionsAt || health.startedAt;
  let status: "ok" | "warn" | "error" | "offline" = "ok";
  if (!health.lastCycleAt || !health.lastPositionsAt) {
    status = "warn";
    alert("monitor-starting", "warn", "Menunggu siklus monitor dan data posisi pertama", health.startedAt);
  }
  if (health.positionFetchFailed || health.partialPositions) {
    status = "warn";
    alert("positions-unavailable", "warn", "Data posisi gagal diperbarui atau belum lengkap");
  }
  if (now - Date.parse(updatedAt) > staleMs ||
      (health.lastPositionsAt && now - Date.parse(health.lastPositionsAt) > staleMs)) {
    status = "error";
    alert("monitor-stale", "critical", "Data monitor basi; periksa proses ExitBot", updatedAt);
  }
  if (config.dryRun) {
    if (status === "ok") status = "warn";
    alert("dry-run", "info", "DRY RUN: exit hanya simulasi, bukan transaksi nyata", health.startedAt);
  }
  if (health.stopping) status = "offline";

  const price = input.price && Number.isFinite(input.price.price) && input.price.price > 0 &&
    Number.isFinite(Date.parse(input.price.updatedAt)) &&
    now - Date.parse(input.price.updatedAt) >= 0 && now - Date.parse(input.price.updatedAt) <= 120_000 ? input.price : null;
  const usd = (sol: number | null) => sol === null ? null : sol === 0 ? 0 : price ? Math.round(sol * price.price * 100) / 100 : null;
  const seen = new Set<string>();
  const records = input.history.filter((r) => {
    const at = Date.parse(r.timestamp);
    const id = `${r.positionAddress}:${r.timestamp}`;
    if (r.dryRun || !Number.isFinite(at) || at > now || seen.has(id)) return false;
    seen.add(id);
    return true;
  }).sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
  const knownPnl = (r: ExitRecord) => r.estimated || r.exitSource === "MANUAL" ||
    r.closeAttribution === "MANUAL_EXTERNAL" ? null : finite(r.pnlSol);
  const daily = records.filter((r) => day(new Date(r.timestamp)) === today);
  const dailyPnl = daily.map(knownPnl);
  const pnlSol = dailyPnl.some((p) => p === null) ? null : dailyPnl.reduce<number>((sum, p) => sum + (p ?? 0), 0);
  const recentExecutions = records.slice(0, 10).map((r) => ({
    id: `exit-${r.positionAddress}-${r.timestamp}`,
    ts: r.timestamp,
    pair: `${r.tokenXSymbol}/${r.tokenYSymbol}`,
    reason: reason(r),
    reasonKnown: !!r.triggerType || r.exitSource === "MANUAL" || r.closeAttribution === "MANUAL_EXTERNAL",
    triggerType: r.triggerType || (r.exitSource === "MANUAL" ? "MANUAL" : "UNKNOWN"),
    pnlSol: knownPnl(r),
    pnlUsd: usd(knownPnl(r)),
    pnlEstimated: true,
    txSig: r.txSig || "",
    closeAttribution: r.closeAttribution || null,
  }));
  if (!price && records.some((r) => knownPnl(r) !== null && knownPnl(r) !== 0)) {
    if (status === "ok") status = "warn";
    alert("usd-unavailable", "warn", "Harga SOL/USD belum tersedia; nilai USD tidak ditampilkan");
  } else if (price && records.length) {
    alert("usd-estimated", "info", "PnL USD adalah estimasi ekuivalen SOL pada kurs saat ini");
  }
  const active = tracked.filter((p) => p.state !== "EXITED");
  if (active.some((p) => p.position.pnl === null)) {
    if (status === "ok") status = "warn";
    alert("pnl-unavailable", "warn", "Sebagian posisi belum memiliki data PnL");
  }
  const pending = active.filter((p) => p.state === "EXIT_TRIGGERED" || p.state === "EXITING").map((p) => ({
    pair: `${p.position.tokenXSymbol}/${p.position.tokenYSymbol}`,
    reason: p.exitTriggerType || p.state,
    etaSec: null,
    state: p.state,
  }));
  const stopLossPct = config.hardStopLossEnabled ? Math.abs(config.hardStopLossPnlPercent) : 0;
  return {
    agentId: "exitbot" as const,
    status,
    updatedAt,
    headline: (health.stopping ? "ExitBot berhenti" : config.dryRun ? `Simulasi: memantau ${active.length} posisi` : `Memantau ${active.length} posisi${pending.length ? `, ${pending.length} exit diproses` : ""}`).slice(0, 80),
    metrics: {
      mode: config.dryRun || health.stopping ? "paused" as const : "armed" as const,
      dryRun: config.dryRun,
      monitoredPositions: active.length,
      closedToday: daily.length,
      closedProfitToday: dailyPnl.filter((p) => p !== null && p > 0).length,
      closedLossToday: dailyPnl.filter((p) => p !== null && p < 0).length,
      closedBreakEvenToday: dailyPnl.filter((p) => p === 0).length,
      closedPnlUnknownToday: dailyPnl.filter((p) => p === null).length,
      realizedPnlTodayUsd: usd(pnlSol),
      realizedPnlTodaySol: pnlSol,
      pnlUsdBasis: "current_sol_usd_estimate",
      solUsdPrice: price,
      dayTimeZone,
      rules: {
        stopLossPct,
        takeProfitPct: 0,
        maxSlippageBps: config.slippageBps,
        closeAfterOutOfRangeMin: 0,
        summary: `SL ${stopLossPct}%; RSI(${config.rsiPeriod}) >= ${config.rsiThreshold} + ${config.macdEnabled ? "BB/MACD" : "BB"}; trailing ${config.trailingArmPercent}% / ${config.trailingDropPercent}%`,
        fixedTakeProfitEnabled: false,
        outOfRangeExitEnabled: false,
        hardStopLossEnabled: config.hardStopLossEnabled,
        bbExitBand: config.bbExitBand,
        rsiPeriod: config.rsiPeriod,
        rsiThreshold: config.rsiThreshold,
        macdEnabled: config.macdEnabled,
        indicatorExitMinPnlPercent: config.indicatorExitMinPnlPercent,
        trailingArmPercent: config.trailingArmPercent,
        trailingDropPercent: config.trailingDropPercent,
      },
      pending,
      recentExecutions,
      positions: active.map((p) => ({
        id: p.position.positionPubkey.toBase58(),
        pair: `${p.position.tokenXSymbol}/${p.position.tokenYSymbol}`,
        state: p.state,
        inRange: p.position.isInRange,
        pnlSol: p.position.pnl ? finite(p.position.pnl.pnlSol) : null,
        pnlPercent: p.position.pnl ? finite(p.position.pnl.pnlPercent) : null,
      })),
      monitor: { ...health },
    },
    alerts,
    // Agent Dorm derives position_closed from recentExecutions; don't emit duplicates.
    events: [],
  };
}

export type ExitBotSnapshot = ReturnType<typeof buildExitBotSnapshot>;

export async function startStatusApi(
  options: StatusApiOptions,
  getSnapshot: () => ExitBotSnapshot
): Promise<Server> {
  if (!["127.0.0.1", "::1", "localhost"].includes(options.host) && !options.apiKey.trim()) {
    throw new Error("STATUS_API_KEY is required for a non-loopback STATUS_API_HOST");
  }
  const expected = createHash("sha256").update(`Bearer ${options.apiKey}`).digest();
  const server = createServer({ maxHeaderSize: 8192 }, (req, res) => {
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    const send = (code: number, data: unknown) => { res.writeHead(code); res.end(JSON.stringify(data)); };
    const authorization = createHash("sha256").update(req.headers.authorization || "").digest();
    if (options.apiKey && !timingSafeEqual(authorization, expected)) {
      res.setHeader("WWW-Authenticate", "Bearer");
      send(401, { error: "Unauthorized" });
      return;
    }
    if (req.method !== "GET") {
      res.setHeader("Allow", "GET");
      send(405, { error: "Read-only API; use GET" });
      return;
    }
    const route = (req.url || "").split("?")[0];
    if (route !== "/status" && route !== "/health") {
      send(404, { error: "Not found" });
      return;
    }
    try {
      const snapshot = getSnapshot();
      if (route === "/status") send(200, snapshot);
      else send(snapshot.status === "ok" ? 200 : 503, {
        ok: snapshot.status === "ok", agentId: "exitbot", status: snapshot.status, updatedAt: snapshot.updatedAt,
      });
    } catch {
      send(503, { error: "Status unavailable" });
    }
  });
  server.requestTimeout = 5000;
  server.headersTimeout = 5000;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  return server;
}
