import assert from "node:assert/strict";
import test from "node:test";

process.env.RPC_URL = process.env.RPC_URL || "https://api.mainnet-beta.solana.com";
process.env.WALLET_PRIVATE_KEY = process.env.WALLET_PRIVATE_KEY || "test-private-key";

async function loadExitExecutor() {
  return import("../src/exit-attribution");
}

async function loadTelegram() {
  return import("../src/telegram-format");
}

async function loadRangeBar() {
  return import("../src/range-bar");
}

test("detects DLMM already-closed errors", async () => {
  const { isAlreadyClosedPositionError } = await loadExitExecutor();
  const cases = [
    "AnchorError caused by account: position. Error Code: AccountOwnedByWrongProgram.",
    "custom program error: 0xbbf",
    "Error Number: 3007. Error Message: The given account is owned by a different program than expected.",
    "Program log: Left:\n11111111111111111111111111111111",
  ];

  for (const message of cases) {
    assert.equal(isAlreadyClosedPositionError(new Error(message)), true, message);
  }
});

test("does not classify unrelated transaction failures as already closed", async () => {
  const { isAlreadyClosedPositionError } = await loadExitExecutor();
  const cases = [
    "429 Too Many Requests",
    "Blockhash not found",
    "insufficient funds for fee",
    "Transaction simulation failed: Error processing Instruction 1",
  ];

  for (const message of cases) {
    assert.equal(isAlreadyClosedPositionError(new Error(message)), false, message);
  }
});

test("attributes closed positions by submitted bot signatures", async () => {
  const { classifyClosedAttribution } = await loadExitExecutor();
  assert.equal(classifyClosedAttribution([]), "MANUAL_EXTERNAL");
  assert.equal(
    classifyClosedAttribution(["5TXsig"]),
    "BOT_UNCONFIRMED_BUT_CLOSED"
  );
});

test("escapes Telegram HTML dynamic text", async () => {
  const { escapeHtml } = await loadTelegram();
  assert.equal(
    escapeHtml('Simulation failed <tag attr="x"> & retry'),
    'Simulation failed &lt;tag attr="x"&gt; &amp; retry'
  );
});

test("MACD histogram is green on an uptrend", async () => {
  const { calculateMACD } = await import("../src/indicators");
  const closes: number[] = [];
  for (let i = 1; i <= 120; i++) closes.push(100 + i * i);
  const macd = calculateMACD(closes, 12, 26, 9);
  assert.ok(macd.histogram > 0, `expected green histogram, got ${macd.histogram}`);
  assert.ok(macd.macdLine > macd.signalLine);
});

test("MACD histogram is red on a downtrend", async () => {
  const { calculateMACD } = await import("../src/indicators");
  const closes: number[] = [];
  for (let i = 1; i <= 120; i++) closes.push(20000 - i * i);
  const macd = calculateMACD(closes, 12, 26, 9);
  assert.ok(macd.histogram < 0, `expected red histogram, got ${macd.histogram}`);
  assert.ok(macd.macdLine < macd.signalLine);
});

function makeCandles(closes: number[]) {
  return closes.map((close, i) => ({
    timestamp: 1_700_000_000_000 + i * 60_000,
    open: close,
    high: close,
    low: close,
    close,
    volume: 1,
  }));
}

test("checkExitConditions keeps RSI/BB when MACD history is short", async () => {
  const { checkExitConditions } = await import("../src/indicators");
  // 31 candles: enough for RSI(2) + BB(20), not enough for MACD(12,26,9)
  const closes: number[] = [];
  for (let i = 0; i < 31; i++) {
    closes.push(0.00004 + (i % 2 === 0 ? 0.000001 : -0.0000004));
  }
  const snapshot = checkExitConditions(makeCandles(closes), "GMGN");

  assert.ok(snapshot.rsi > 0, `expected usable RSI, got ${snapshot.rsi}`);
  assert.ok(snapshot.bb.upper > 0, `expected usable BB, got ${snapshot.bb.upper}`);
  assert.equal(snapshot.shouldExitMacd, false);
  assert.equal(snapshot.macd.histogram, 0);
  assert.ok(snapshot.price > 0);
});

test("checkExitConditions returns fallback only when RSI cannot be computed", async () => {
  const { checkExitConditions } = await import("../src/indicators");
  const snapshot = checkExitConditions(makeCandles([0.00003, 0.00002]), "GMGN");
  assert.equal(snapshot.rsi, 0);
  assert.equal(snapshot.bb.upper, 0);
  assert.equal(snapshot.shouldExit, false);
  assert.equal(snapshot.shouldExitMacd, false);
});

test("MACD requires enough data points", async () => {
  const { calculateMACD } = await import("../src/indicators");
  const closes = [100, 101, 102, 103, 104, 105];
  assert.throws(() => calculateMACD(closes, 12, 26, 9));
});

test("renderRangeBar places dot at correct in-range positions", async () => {
  const { renderRangeBar } = await loadRangeBar();
  assert.equal(renderRangeBar(10, 10, 20), "●" + "─".repeat(19)); // ratio 0
  assert.equal(renderRangeBar(15, 10, 20), "─".repeat(10) + "●" + "─".repeat(9)); // ratio 0.5
  assert.equal(renderRangeBar(20, 10, 20), "─".repeat(19) + "●"); // ratio 1
});

test("renderRangeBar shows OOR markers outside range", async () => {
  const { renderRangeBar } = await loadRangeBar();
  assert.equal(renderRangeBar(5, 10, 20), "◀●" + "─".repeat(18)); // ratio negative
  assert.equal(renderRangeBar(25, 10, 20), "─".repeat(18) + "●▶"); // ratio > 1
});

test("shortenAddress truncates long addresses and keeps short ones", async () => {
  const { shortenAddress } = await loadTelegram();
  assert.equal(
    shortenAddress("BjDeuiLL4oR5NQJj6hzRkH9nzJmku1VWvbJq74rZBnv1"),
    "BjDeuiLL...Bnv1"
  );
  assert.equal(shortenAddress("Short12"), "Short12");
  assert.equal(shortenAddress("12345678901234"), "12345678901234");
});

test("renderRangeBar returns neutral bar on missing data", async () => {
  const { renderRangeBar } = await loadRangeBar();
  assert.equal(renderRangeBar(null, 10, 20), "─".repeat(20));
  assert.equal(renderRangeBar(10, 10, 10), "─".repeat(20));
});
