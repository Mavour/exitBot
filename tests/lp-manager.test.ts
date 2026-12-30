import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Resvg } from "@resvg/resvg-js";
import { Keypair, PublicKey, SystemProgram, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import type { Connection, ParsedTransactionWithMeta } from "@solana/web3.js";
import { checkedBalance, formatUnits, nativeProceeds, tokenProceeds } from "../src/exit-proceeds";
import { pendingExits, signatureState, transactionSignature, updatePending } from "../src/close-journal";
import type { PendingExit } from "../src/close-journal";
import { realExits, realizedPnl, saveExitRecord } from "../src/exit-history";
import type { ExitRecord } from "../src/exit-history";
import { createManualCloseSnapshot, saveActivePositionSnapshots, trailingPeak } from "../src/manual-close-cache";
import { ExitLocks } from "../src/exit-locks";
import { redactSecrets } from "../src/redact";
import { freshPnl } from "../src/pnl-freshness";
import type { ActivePosition } from "../src/position-fetcher";
import { monthlyCalendar, shiftMonth, witaDay } from "../src/lp-report";
import { binsPng, calendarPng, dashboardPng, receiptPng } from "../src/lp-render";
import { parseReposition, repositionPlan } from "../src/reposition-preview";

process.env.RPC_URL = "http://127.0.0.1:8899";
process.env.RPC_URL_FALLBACK_1 = "http://127.0.0.1:8898/?api-key=test-query-secret";
process.env.RPC_URL_FALLBACK_2 = "http://127.0.0.1:8897/v2/test-path-secret";
process.env.WALLET_PRIVATE_KEY = "test-only";
process.env.DRY_RUN = "false";

const now = Date.parse("2026-12-28T16:02:00Z");
function record(overrides: Partial<ExitRecord> = {}): ExitRecord {
  return {
    positionAddress: "pos", poolAddress: "pool", tokenXSymbol: "SOL", tokenYSymbol: "TEST",
    timestamp: new Date(now).toISOString(), receivedX: "1", receivedY: "20", pnlSol: 0.08, pnlPercent: 8,
    totalFeeEarnedSol: 0.02, depositValueSol: 1, accounting: "reconciled",
    dryRun: false, txSig: "sig-one", swapSuccess: true, swapReason: null, ...overrides,
  };
}

test("RPC fallback visits every endpoint once and redacts query, path and header credentials", async t => {
  const { withRpcFallback } = await import("../src/rpc-manager");
  const warn = t.mock.method(console, "warn", () => {});
  const ports: string[] = [];
  await assert.rejects(withRpcFallback(async conn => {
    ports.push(new URL(conn.rpcEndpoint).port);
    throw new Error("429 rate limit");
  }), /429/);
  assert.deepEqual(ports, ["8899", "8898", "8897"]);
  assert.equal(warn.mock.callCount(), 2);
  const output = warn.mock.calls.flatMap(call => call.arguments).join(" ") +
    redactSecrets(process.env.RPC_URL_FALLBACK_1 + " " + process.env.RPC_URL_FALLBACK_2 +
      " echoed test-query-secret/test-path-secret x-api-key: test-header-secret");
  assert.doesNotMatch(output, /test-(query|path|header)-secret/);
});

test("exit work reserves both wallet and position without blocking the monitor", async () => {
  const locks = new ExitLocks();
  let finish!: () => void;
  const wait = new Promise<void>(resolve => { finish = resolve; });
  const recover = locks.tryRun("first", "wallet", () => wait);
  assert.ok(recover);
  assert.equal(locks.tryRun("first", "otherWallet", async () => assert.fail()), null);
  assert.equal(locks.tryRun("hsl", "wallet", async () => assert.fail()), null);
  const otherWallet = locks.tryRun("hsl", "otherWallet", async () => {});
  assert.ok(otherWallet);
  await otherWallet;
  finish();
  await recover;
  await assert.rejects(locks.tryRun("hsl", "wallet", async () => { throw new Error("RPC down"); })!, /RPC down/);
  assert.ok(locks.tryRun("hsl", "wallet", async () => {}));
});

function tokenTx(before: string | null, after: string | null, owner = "wallet", slot = 1) {
  const balance = (amount: string) => ({ accountIndex: 0, owner, mint: "mint", uiTokenAmount: { amount } });
  return {
    slot, meta: { err: null, preTokenBalances: before === null ? [] : [balance(before)],
      postTokenBalances: after === null ? [] : [balance(after)],
      preBalances: [before === null ? 0 : 1], postBalances: [after === null ? 0 : 1] },
    transaction: { message: { accountKeys: [{ pubkey: { toBase58: () => "ata" } }] } },
  } as unknown as ParsedTransactionWithMeta;
}

test("100 spot plus 20 in close metadata authorizes at most 20", () => {
  const proceeds = tokenProceeds([{ signature: "close", tx: tokenTx("100", "120") }], "ata", "wallet", "mint");
  assert.deepEqual(proceeds, { raw: 20n, balance: 120n, slot: 1, signature: "close" });
  assert.equal(checkedBalance(20n, 120n, 120n), 20n);
  assert.equal(checkedBalance(20n, 120n, 100n), 0n, "a changed balance is not an exit lot");
  assert.equal(checkedBalance(20n, 120n, 200n), 0n);
  assert.equal(formatUnits(20n, 0), "20");
  assert.equal(formatUnits(0n, 9), "0");
});

test("partial and foreign metadata cannot justify a swap", () => {
  for (const tx of [tokenTx("100", null), tokenTx("100", "120", "other-wallet")]) {
    assert.equal(tokenProceeds([{ signature: "close", tx }], "ata", "wallet", "mint"), null);
  }
  const read = [{ signature: "first", tx: tokenTx("100", "110") }, { signature: "last", tx: tokenTx("115", "125", "wallet", 2) }];
  assert.equal(tokenProceeds(read, "ata", "wallet", "mint"), null, "intervening token flow");
  assert.equal(tokenProceeds([{ signature: "new", tx: tokenTx(null, "20") }], "ata", "wallet", "mint")?.raw, 20n);
});

test("native proceeds use reserve transfers and exclude wallet/rent deltas", () => {
  const tx = { meta: { err: null, innerInstructions: [{ instructions: [
    { parsed: { type: "transfer", info: { source: "reserve", destination: "native", amount: "20" } } },
    { parsed: { type: "closeAccount", info: { account: "position", destination: "wallet", lamports: 100 } } },
    { parsed: { type: "transfer", info: { source: "other", destination: "native", amount: "1000" } } },
  ] }] }, transaction: { message: { instructions: [] } } } as unknown as ParsedTransactionWithMeta;
  assert.equal(nativeProceeds(tx, "reserve", "native"), 20n);
  assert.equal(nativeProceeds({ ...tx, meta: { ...tx.meta!, innerInstructions: null } }, "reserve", "native"), null);
});

test("signature state treats failed, absent, and unresolved close results separately", () => {
  assert.equal(signatureState({ confirmationStatus: "finalized", err: "failed" }, 10, 50), "failed");
  assert.equal(signatureState({ confirmationStatus: "confirmed", err: "failed" }, 10, 50), "unknown");
  assert.equal(signatureState({ confirmationStatus: "confirmed", err: null }, 10, 50), "confirmed");
  assert.equal(signatureState(null, 50, 50), "unknown");
  assert.equal(signatureState(null, 51, 50), "expired");
});

test("persisted partial close only rebroadcasts the identical signature after restart", async t => {
  const { reconcileSteps } = await import("../src/exit-executor");
  const dir = mkdtempSync(join(tmpdir(), "exitbot-journal-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "journal.json");
  const wallet = Keypair.generate();
  const position = Keypair.generate().publicKey;
  const tx = new VersionedTransaction(new TransactionMessage({
    payerKey: wallet.publicKey, recentBlockhash: PublicKey.default.toBase58(),
    instructions: [SystemProgram.transfer({ fromPubkey: wallet.publicKey, toPubkey: position, lamports: 1 })],
  }).compileToV0Message());
  const template = Buffer.from(tx.serialize()).toString("base64");
  const exit: PendingExit = {
    wallet: wallet.publicKey.toBase58(), record: record({ positionAddress: position.toBase58() }),
    mints: ["x", "y"], symbols: ["X", "Y"], accounts: ["a", "b"], reserves: ["c", "d"],
    decimals: [0, 0], priorCashflowsSol: null, steps: [{ template }, { template }],
  };
  const sends: string[] = [];
  let status: { confirmationStatus: "finalized"; err: null } | null = null;
  const mock = {
    getAccountInfo: async () => ({ owner: position, data: Buffer.from([1]) }),
    getLatestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 200 }),
    sendTransaction: async (signed: VersionedTransaction) => {
      const signature = transactionSignature(signed);
      assert.ok(pendingExits(file)[0].steps.some(step => step.submitted?.signature === signature));
      sends.push(signature);
      return signature;
    },
    getSignatureStatus: async () => ({ value: sends.length === 1 ? { confirmationStatus: "confirmed", err: null } : status }),
    getBlockHeight: async () => 100,
  };
  const rpc = <T>(fn: (conn: Connection) => Promise<T>) => fn(mock as unknown as Connection);
  const persist = (state: PendingExit) => updatePending(state, false, file);
  await assert.rejects(reconcileSteps(exit, wallet, persist, rpc), /pending confirmation/i);
  assert.equal(sends.length, 2);
  const restored = pendingExits(file)[0];
  assert.equal(restored.steps[0].confirmed, true);
  assert.equal(restored.steps[1].confirmed, undefined);
  await assert.rejects(reconcileSteps(restored, wallet, persist, rpc), /pending confirmation/i);
  assert.deepEqual(sends, [sends[0], sends[1], sends[1]]);
  status = { confirmationStatus: "finalized", err: null };
  await reconcileSteps(pendingExits(file)[0], wallet, persist, rpc);
  assert.ok(pendingExits(file)[0].steps.every(step => step.confirmed));
  assert.equal(sends.length, 3);
});

test("DRY_RUN reconciles journal state without sending an unsigned step", async () => {
  const { reconcileSteps } = await import("../src/exit-executor");
  const { CONFIG } = await import("../src/config");
  const saved = CONFIG.dryRun;
  CONFIG.dryRun = true;
  try {
    const kp = Keypair.generate();
    const entry = { record: record({ positionAddress: kp.publicKey.toBase58() }), steps: [{ template: "" }] } as PendingExit;
    const conn = { getAccountInfo: async () => ({ owner: kp.publicKey, data: Buffer.from([1]) }) } as unknown as Connection;
    await assert.rejects(reconcileSteps(entry, kp, () => assert.fail("journal changed"), fn => fn(conn)), /DRY RUN/);
  } finally { CONFIG.dryRun = saved; }
});

test("Jupiter quote uses the exit lot in dry run and fails closed when quote fetch fails", async t => {
  const { autoSwapAfterExit } = await import("../src/jupiter-swap");
  const original = globalThis.fetch;
  const quotes: string[] = [];
  const mint = Keypair.generate().publicKey.toBase58();
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async input => {
    const url = new URL(String(input));
    if (url.pathname.includes("price")) return new Response(JSON.stringify({ data: { [mint]: { price: 2 } } }));
    if (url.pathname.endsWith("quote")) {
      quotes.push(url.searchParams.get("amount")!);
      return new Response(JSON.stringify({
        inputMint: mint, outputMint: url.searchParams.get("outputMint"),
        inAmount: "20", outAmount: "1000000", swapMode: "ExactIn",
        slippageBps: Number(url.searchParams.get("slippageBps")),
      }));
    }
    throw new Error("Unexpected request " + url.pathname);
  };
  const args = {
    receivedTokenMint: mint, receivedTokenSymbol: "TEST", rawAmount: 20n, wallet: Keypair.generate(),
    dryRun: true, tokenDecimals: 0, verifyAndRecord: async () => assert.fail("Unexpected submission"),
  };
  const simulated = await autoSwapAfterExit(args);
  assert.equal(simulated.success, true);
  assert.deepEqual(quotes, ["20"]);
  assert.equal(simulated.txSignature, undefined);
  globalThis.fetch = async () => new Response(null, { status: 503 });
  const failed = await autoSwapAfterExit(args);
  assert.equal(failed.success, false);
  assert.equal(failed.txSignature, undefined);
  assert.equal(failed.retryable, true);
});

test("null P/L preserves timestamp, provenance, and peak in the on-disk snapshot", t => {
  const dir = mkdtempSync(join(tmpdir(), "exitbot-snapshot-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "snapshot.json");
  const key = Keypair.generate().publicKey;
  const data = {
    positionPubkey: key, poolAddress: key, tokenXSymbol: "X", tokenYSymbol: "Y",
    pnl: { observedAtMs: now, source: "meteora_position_api", depositValueSol: 2,
      currentValueSol: 2.2, totalFeeEarnedSol: 0.01, withdrawalValueSol: 0, pnlSol: 0.2, pnlPercent: 10 },
  } as ActivePosition;
  const good = createManualCloseSnapshot(data);
  assert.equal(good.provenance, "meteora_position_api");
  saveActivePositionSnapshots([data], file);
  const original = readFileSync(file, "utf8");
  saveActivePositionSnapshots([{ ...data, pnl: null }], file);
  assert.equal(readFileSync(file, "utf8"), original);
  assert.equal(readFileSync(file + ".pre-lp-manager.bak", "utf8"), original);
  const newer = createManualCloseSnapshot({ ...data, pnl: { ...data.pnl!, observedAtMs: now + 1000, pnlPercent: 1 } }, good);
  assert.equal(newer.peakPnlPercent, 10);
  assert.equal(newer.lastValidAt, new Date(now + 1000).toISOString());
});

test("trailing peak rebases across restart only when shares corroborate position cashflows", t => {
  const dir = mkdtempSync(join(tmpdir(), "exitbot-trailing-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "snapshots.json");
  const key = Keypair.generate().publicKey;
  const address = key.toBase58();
  const sample = (offset: number, shares: string, deposited: number, withdrawn: number, profit: number) => ({
    positionPubkey: key, poolAddress: key, tokenXSymbol: "X", tokenYSymbol: "Y",
    bins: [{ id: 0, liquidity: shares }],
    pnl: { observedAtMs: now + offset, source: "meteora_position_api", depositValueSol: deposited,
      currentValueSol: deposited - withdrawn + profit, withdrawalValueSol: withdrawn, totalFeeEarnedSol: 0,
      pnlSol: profit, pnlPercent: profit / deposited * 100 },
  }) as ActivePosition;
  const persist = (position: ActivePosition) => saveActivePositionSnapshots([position], file).get(address);

  persist(sample(0, "100", 1, 0, .10));
  const apiFirst = sample(1000, "100", 2, 0, .09);
  assert.equal(trailingPeak(apiFirst, persist(apiFirst)), null);
  const added = sample(2000, "200", 2, 0, .09);
  const addedSnapshot = persist(added)!;
  assert.equal(addedSnapshot.peakPnlSol, .10);
  assert.equal(addedSnapshot.peakPnlPercent, 5);
  const chainFirst = sample(3000, "150", 2, 0, -.41);
  assert.equal(trailingPeak(chainFirst, persist(chainFirst)), null);
  const removed = sample(4000, "150", 2, .5, .09);
  const removedSnapshot = persist(removed)!;
  assert.equal(removedSnapshot.peakPnlPercent, 5);
  assert.equal(removedSnapshot.trailingBasis?.withdrawalSol, .5);
  assert.ok(removedSnapshot.trailingBasis?.changedAtMs);
  const restarted = saveActivePositionSnapshots([], file).get(address);
  assert.deepEqual(trailingPeak(removed, restarted), {
    pnlSol: .1, pnlPercent: 5, timestamp: new Date(now).toISOString(), currentPercent: 4.5,
  });
});

test("execution P/L rejects stale, future, null, and non-finite samples", () => {
  const pnl = {
    observedAtMs: now - 1000, depositValueSol: 2, currentValueSol: 1, totalFeeEarnedSol: 0,
    withdrawalValueSol: 0, pnlPercent: -50, pnlSol: -1,
  };
  assert.equal(freshPnl(pnl, now, 30_000), true);
  assert.equal(freshPnl(pnl, now + 30_001, 30_000), false);
  assert.equal(freshPnl({ ...pnl, observedAtMs: now + 1 }, now, 30_000), false);
  assert.equal(freshPnl({ ...pnl, pnlPercent: Infinity }, now, 30_000), false);
  assert.equal(freshPnl(null, now, 30_000), false);
});

test("partial P/L rows with a missing balance cannot fabricate a stop loss", async () => {
  const { parsePositionRowPNL } = await import("../src/position-fetcher");
  const row = {
    allTimeDeposits: { total: { sol: 2 } }, allTimeFees: { total: { sol: 0 } },
    allTimeWithdrawals: { total: { sol: 0 } }, pnlSol: 0.1, pnlSolPctChange: 5, observedAtMs: now,
  };
  assert.equal(parsePositionRowPNL(row), null);
  assert.equal(parsePositionRowPNL({ ...row, unrealizedPnl: { balancesSol: 2.1 } })?.pnlPercent, 5);
});

test("history preserves corrupt files and backup and permits real close after simulation", t => {
  const dir = mkdtempSync(join(tmpdir(), "exitbot-history-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "history.json");
  const simulated = record({ dryRun: true });
  assert.equal(saveExitRecord(simulated, file), true);
  const before = readFileSync(file, "utf8");
  assert.equal(saveExitRecord(record(), file), true);
  assert.equal(readFileSync(file + ".pre-lp-manager.bak", "utf8"), before);
  assert.equal(saveExitRecord(record({ timestamp: new Date(now + 1000).toISOString() }), file), false);
  assert.equal(saveExitRecord(record({ positionAddress: "alias" }), file), false);
  assert.equal(realExits(JSON.parse(readFileSync(file, "utf8"))).length, 1);
  writeFileSync(file, "[{invalid");
  assert.throws(() => saveExitRecord(record(), file), SyntaxError);
  assert.equal(readFileSync(file, "utf8"), "[{invalid");
  assert.equal(realizedPnl(record({ accounting: undefined })), null);
});

test("month/day rollover uses WITA, including unknown closes and dry runs", () => {
  const timestamp = "2026-11-30T16:01:00Z";
  assert.equal(witaDay(Date.parse(timestamp)), "2026-12-01");
  assert.equal(shiftMonth("2026-12", 1), "2027-01");
  const history = [
    record({ timestamp }), record({ timestamp, dryRun: true }),
    record({ positionAddress: "pos2", txSig: "two", accounting: "unknown", timestamp: "2026-12-01T16:01:00Z" }),
  ];
  assert.equal(monthlyCalendar("2026-11", history).days.flatMap(d => d.items).length, 0);
  const month = monthlyCalendar("2026-12", history);
  assert.equal(month.days[0].total, 0.08);
  assert.equal(month.days[1].unknown, 1);
  assert.equal(month.green, 1);
});

test("reposition preserves bin width and applies price-relative threshold and cooldown", () => {
  const parsed = parseReposition("5 0.12 100 30 curve", {
    enabled: false, threshold: 10, maxCostSol: 0.01, maxSlippageBps: 90,
    cooldownMinutes: 15, strategy: null, lastPreviewAt: now - 60_000,
  })!;
  assert.equal(parsed.enabled, false);
  assert.equal(parsed.strategy, "CURVE");
  const position = {
    activeBinId: 30, binRange: { fromBinId: 0, toBinId: 10 }, binObservedAtMs: now,
    dlmmPool: { lbPair: { binStep: 50 } },
  } as ActivePosition;
  const plan = repositionPlan(position, parsed, now)!;
  assert.equal(plan.bins, 11);
  assert.equal(plan.toBinId - plan.fromBinId, 10);
  assert.equal(plan.thresholdMet, true);
  assert.equal(plan.cooldown, 29 * 60_000);
  assert.equal(repositionPlan(position, parsed, now + 121_000), null);
});

test("mobile PNGs render valid sharp frames, including partial inputs", () => {
  const examples = [
    dashboardPng({ mode: "DRY RUN", active: 0, metrics: [["Modal", "N/A"]], positions: [], note: "P/L N/A" }),
    receiptPng(record({ tokenXSymbol: "<sample>", chart: [5, 40, 120, 40, 2] })),
    calendarPng("2026-12", monthlyCalendar("2026-12", [record()])),
    binsPng({ pair: "SOL/TEST", status: "UNKNOWN", price: "N/A", range: "-3 … 5", active: "N/A", bins: [], activeIndex: -1 }),
  ];
  for (const image of examples) {
    assert.equal(image.subarray(1, 4).toString(), "PNG");
    assert.equal(image.readUInt32BE(16), 900);
    assert.ok(image.readUInt32BE(20) >= 640);
    assert.ok(image.length > 4000 && image.length < 1_000_000);
  }
});

test("samurai cards render without a DEMO badge and use result-state colors", () => {
  const profit = record({ closeAttribution: "BOT_CONFIRMED", pnlSol: 0.082, pnlPercent: 8.2 });
  const sample = (png: Buffer, points: [number, number][]) => {
    const h = png.readUInt32BE(20);
    const image = new Resvg(
      `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="900" height="${h}"><image width="900" height="${h}" xlink:href="data:image/png;base64,${png.toString("base64")}"/></svg>`,
      { font: { loadSystemFonts: false } },
    ).render();
    const pixels = image.pixels;
    return points.map(([x, y]) => [...pixels.subarray((y * 900 + x) * 4, (y * 900 + x) * 4 + 3)]);
  };

  const [simulation] = sample(receiptPng({ ...profit, dryRun: true }), [[748, 51]]);
  const [real] = sample(receiptPng(profit), [[748, 51]]);
  assert.ok(simulation.every(channel => channel < 55), "simulation has no DEMO badge");
  assert.ok(real.every(channel => channel < 55), "confirmed close has no DEMO badge");

  const month = "2026-12";
  const calendar = monthlyCalendar(month, [
    { ...profit, timestamp: month + "-01T01:00:00Z" },
    { ...profit, positionAddress: "loss", txSig: "sig-loss", timestamp: month + "-02T01:00:00Z", pnlSol: -0.1 },
    { ...profit, positionAddress: "unknown", txSig: "sig-unknown", timestamp: month + "-03T01:00:00Z", accounting: "unknown" },
    { ...profit, positionAddress: "partial-known", txSig: "sig-partial-known", timestamp: month + "-04T01:00:00Z", pnlSol: .000487311 },
    { ...profit, positionAddress: "partial-unknown", txSig: "sig-partial-unknown", timestamp: month + "-04T03:00:00Z", accounting: "unknown" },
  ]);
  assert.equal(calendar.days[3].total, .000487311);
  assert.equal(calendar.days[3].unknown, 1);
  const [calendarBadge, profitCell, lossCell, noDataCell, partialCell] = sample(calendarPng(month, calendar), [[748, 51], [210, 506], [325, 506], [440, 506], [550, 490]]);
  assert.ok(calendarBadge.every(channel => channel < 55));
  assert.deepEqual(profitCell, [25, 55, 37]);
  assert.deepEqual(lossCell, [73, 36, 32]);
  assert.deepEqual(noDataCell, [36, 35, 35]);
  assert.deepEqual(partialCell, [36, 35, 35]);
});
