import assert from "node:assert/strict";
import test from "node:test";
import { buildExitBotSnapshot, readStatusApiOptions, startStatusApi } from "../src/status-api";
import { createSolUsdPriceFeed } from "../src/status-price";
import { getMonitorHealth, markMonitorCycle, markPositionRefresh } from "../src/api-health";
import type { ExitRecord } from "../src/exit-history";
import type { TrackedPosition } from "../src/tracked-state";

const now = Date.parse("2026-11-12T00:30:00.000Z");
const config = {
  dryRun: false, pollIntervalMs: 10000, hardStopLossEnabled: true,
  hardStopLossPnlPercent: -10, slippageBps: 100, rsiPeriod: 2,
  rsiThreshold: 90, bbExitBand: "upper", macdEnabled: true,
  indicatorExitMinPnlPercent: 0.1, trailingArmPercent: 5, trailingDropPercent: 1.5,
  walletPrivateKey: "must-never-appear", rpcUrl: "https://rpc.invalid/?api-key=secret",
};
const health = {
  startedAt: new Date(now - 60000).toISOString(),
  lastCycleAt: new Date(now - 1000).toISOString(),
  lastPositionsAt: new Date(now - 2000).toISOString(),
  positionFetchFailed: false, partialPositions: false, stopping: false,
};
const price = { price: 150, updatedAt: new Date(now - 5000).toISOString() };
const input = { config, tracked: [] as TrackedPosition[], history: [] as ExitRecord[], health, price, now };
const record = (overrides: Partial<ExitRecord> = {}): ExitRecord => ({
  timestamp: "2026-11-12T00:20:00.000Z", exitSource: "BOT", triggerType: "RSI_BB",
  positionAddress: "position-1", poolAddress: "pool-1", tokenXSymbol: "SOL", tokenYSymbol: "USDC",
  receivedX: "1", receivedY: "2", pnlPercent: 5, pnlSol: 0.1, accounting: "reconciled",
  totalFeeEarnedSol: 0.01, depositValueSol: 2, dryRun: false,
  swapSuccess: true, swapReason: null, txSig: "confirmed-test-signature", ...overrides,
});

test("snapshot excludes dry runs, de-duplicates, sorts, and never exposes secrets", () => {
  const history = [record(), record(), record({ positionAddress: "sim", dryRun: true }),
    record({ positionAddress: "loss", txSig: "loss-confirmed-signature", timestamp: "2026-11-12T00:25:00.000Z", pnlSol: -0.04, triggerType: "HARD_STOP_LOSS" })];
  const s = buildExitBotSnapshot({ ...input, history });
  assert.equal(s.status, "ok");
  assert.equal(s.metrics.closedToday, 2);
  assert.equal(s.metrics.closedProfitToday, 1);
  assert.equal(s.metrics.closedLossToday, 1);
  assert.equal(s.metrics.realizedPnlTodayUsd, 9);
  assert.equal(s.metrics.recentExecutions[0].reason, "stop_loss");
  assert.equal(s.metrics.recentExecutions[0].txSig, "loss-confirmed-signature");
  assert.equal(s.metrics.rules.takeProfitPct, 0);
  assert.equal(s.metrics.rules.outOfRangeExitEnabled, false);
  assert.equal(s.events.length, 0, "don't duplicate Dorm-derived close events");
  assert.ok(!JSON.stringify(s).includes("must-never-appear"));
  assert.ok(!JSON.stringify(s).includes("rpc.invalid"));
  assert.deepEqual(s.metrics.recentExecutions.map(r => r.id), buildExitBotSnapshot({ ...input, history, now: now + 1000 }).metrics.recentExecutions.map(r => r.id));
});

test("daily counts respect the configured time zone and reject invalid/future records", () => {
  const history = [record({ timestamp: "2026-11-11T18:00:00.000Z" }), record({ positionAddress: "bad", timestamp: "invalid" }),
    record({ positionAddress: "future", timestamp: "2026-11-13T00:00:00.000Z" })];
  assert.equal(buildExitBotSnapshot({ ...input, history }).metrics.closedToday, 0);
  assert.equal(buildExitBotSnapshot({ ...input, history, dayTimeZone: "Asia/Makassar" }).metrics.closedToday, 1);
});

test("unknown/estimated PnL and stale prices stay null, never fabricated zero profit", () => {
  const s = buildExitBotSnapshot({ ...input, history: [record({ estimated: true })] });
  assert.equal(s.metrics.closedToday, 1);
  assert.equal(s.metrics.closedProfitToday, 0);
  assert.equal(s.metrics.closedPnlUnknownToday, 1);
  assert.equal(s.metrics.realizedPnlTodayUsd, null);
  assert.equal(s.metrics.recentExecutions[0].pnlUsd, null);
  for (const p of [null, { ...price, updatedAt: new Date(now - 121000).toISOString() }]) {
    const unavailable = buildExitBotSnapshot({ ...input, history: [record()], price: p });
    assert.equal(unavailable.status, "warn");
    assert.equal(unavailable.metrics.realizedPnlTodayUsd, null);
    assert.ok(unavailable.alerts.some(a => a.id === "usd-unavailable"));
  }
});

test("monitor startup, stale cycles, fetch failure, partial data, dry-run and shutdown are visible", () => {
  const starting = buildExitBotSnapshot({ ...input, health: { ...health, lastCycleAt: null, lastPositionsAt: null } });
  assert.equal(starting.status, "warn");
  const stale = buildExitBotSnapshot({ ...input, now: now + 130000 });
  assert.equal(stale.status, "error");
  assert.equal(stale.updatedAt, health.lastCycleAt, "HTTP reads must not refresh the monitor timestamp");
  assert.equal(buildExitBotSnapshot({ ...input, health: { ...health, positionFetchFailed: true } }).status, "warn");
  assert.equal(buildExitBotSnapshot({ ...input, health: { ...health, partialPositions: true } }).status, "warn");
  assert.equal(buildExitBotSnapshot({ ...input, health: { ...health, stopping: true } }).status, "offline");
  const dry = buildExitBotSnapshot({ ...input, config: { ...config, dryRun: true } });
  assert.equal(dry.status, "warn");
  assert.equal(dry.metrics.mode, "paused");
  markPositionRefresh(true);
  const good = getMonitorHealth().lastPositionsAt;
  markPositionRefresh(false);
  assert.equal(getMonitorHealth().lastPositionsAt, good);
  assert.equal(getMonitorHealth().positionFetchFailed, true);
  markMonitorCycle();
  assert.ok(getMonitorHealth().lastCycleAt);
});

test("real pending exits are exported without inventing an ETA", () => {
  const position = { positionPubkey: { toBase58: () => "position" }, tokenXSymbol: "SOL", tokenYSymbol: "USDC", isInRange: true, pnl: null };
  const tracked = [{ state: "EXITING", exitTriggerType: "TRAILING_PROFIT", position }, { state: "EXITED", position }] as unknown as TrackedPosition[];
  const s = buildExitBotSnapshot({ ...input, tracked });
  assert.equal(s.metrics.monitoredPositions, 1);
  assert.equal(s.metrics.pending[0].etaSec, null);
  assert.equal(s.metrics.pending[0].reason, "TRAILING_PROFIT");
});

test("HTTP enforces Bearer auth, read-only routes, and sanitized failures", async (t) => {
  let failed = false;
  const server = await startStatusApi({ enabled: true, host: "127.0.0.1", port: 0, apiKey: "test-key", dayTimeZone: "UTC" }, () => {
    if (failed) throw new Error("private-key-must-not-leak");
    return buildExitBotSnapshot(input);
  });
  t.after(() => new Promise<void>((resolve, reject) => { server.closeAllConnections(); server.close(err => err ? reject(err) : resolve()); }));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const url = `http://127.0.0.1:${addr.port}`;
  const headers = { Authorization: "Bearer test-key" };
  assert.equal((await fetch(url + "/status")).status, 401);
  assert.equal((await fetch(url + "/status", { headers: { Authorization: "Bearer wrong" } })).status, 401);
  const res = await fetch(url + "/status", { headers });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal((await res.json() as { agentId: string }).agentId, "exitbot");
  assert.equal((await fetch(url + "/health", { headers })).status, 200);
  assert.equal((await fetch(url + "/close", { method: "POST", headers })).status, 405);
  assert.equal((await fetch(url + "/unknown", { headers })).status, 404);
  failed = true;
  const error = await fetch(url + "/status", { headers });
  assert.equal(error.status, 503);
  assert.ok(!(await error.text()).includes("private-key"));
});

test("unsafe public binding and invalid configuration are rejected", () => {
  assert.throws(() => readStatusApiOptions({ STATUS_API_HOST: "0.0.0.0" }), /STATUS_API_KEY/);
  assert.throws(() => readStatusApiOptions({ STATUS_API_PORT: "9000.5" }), /STATUS_API_PORT/);
  assert.throws(() => readStatusApiOptions({ STATUS_API_ENABLED: "sometimes" }), /STATUS_API_ENABLED/);
  assert.throws(() => readStatusApiOptions({ STATUS_API_DAY_TIMEZONE: "Invalid/Zone" }));
  assert.equal(readStatusApiOptions({}).host, "127.0.0.1");
});

test("SOL quote uses the correct base mint and rejects stale/failed prices", async () => {
  let clock = now;
  let fail = false;
  const sol = "So11111111111111111111111111111111111111112";
  const fetcher: typeof fetch = async () => {
    if (fail) throw new Error("offline");
    return new Response(JSON.stringify([
      { chainId: "solana", baseToken: { address: "wrong" }, priceUsd: "999", liquidity: { usd: 999999 } },
      { chainId: "ethereum", baseToken: { address: sol }, priceUsd: "888", liquidity: { usd: 999999 } },
      { chainId: "solana", baseToken: { address: sol }, priceUsd: "150", liquidity: { usd: 100000 } },
      { chainId: "solana", baseToken: { address: sol }, priceUsd: "140", liquidity: { usd: 100 } },
    ]));
  };
  const feed = createSolUsdPriceFeed(fetcher, () => clock);
  assert.equal(feed.get(), null);
  await feed.refresh();
  assert.equal(feed.get()?.price, 150);
  fail = true;
  clock += 1000;
  await feed.refresh();
  assert.equal(feed.get()?.price, 150);
  clock += 121000;
  assert.equal(feed.get(), null);
  feed.stop();
});
