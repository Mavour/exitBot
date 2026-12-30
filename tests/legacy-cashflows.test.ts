import assert from "node:assert/strict";
import test from "node:test";
import { utils } from "@coral-xyz/anchor";
import { IDL, LBCLMM_PROGRAM_IDS } from "@meteora-ag/dlmm";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import type { ParsedTransactionWithMeta } from "@solana/web3.js";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SOL_MINT } from "../src/exit-proceeds";
import { reconcileSolCashflows } from "../src/sol-cashflows";
import { pendingExits, updatePending } from "../src/close-journal";
import type { PendingExit } from "../src/close-journal";
import { realizedPnl, saveExitRecord } from "../src/exit-history";
import { pnlEvidence } from "../src/pnl-evidence";

process.env.RPC_URL = "http://127.0.0.1:8899";
process.env.WALLET_PRIVATE_KEY = "test-only";
process.env.DRY_RUN = "true";

const signer = Keypair.generate();
const wallet = signer.publicKey;
const [position, tokenAta, solAta, solReserve, tokenReserve, mint] = Array.from(
  { length: 6 }, () => Keypair.generate().publicKey,
);
const native = [solAta, solReserve];
const programId = new PublicKey(LBCLMM_PROGRAM_IDS["mainnet-beta"]);
const keys = [wallet, position, tokenAta, solAta];
const ix = (name: string) => {
  const definition = IDL.instructions.find(instruction => instruction.name === name)!;
  return {
    programId, data: utils.bytes.bs58.encode(Uint8Array.from(definition.discriminator)),
    accounts: definition.accounts.map(account => account.name === "position" ? position : wallet),
  };
};
const transfer = (source: PublicKey, destination: PublicKey, amount: number) => ({
  parsed: { type: "transfer", info: { source: source.toBase58(), destination: destination.toBase58(), amount: String(amount) } },
});

test("closed position exposes its durable estimate before metadata, then reconciles after restart", async t => {
  const { resumeExit } = await import("../src/exit-executor");
  const dir = mkdtempSync(join(tmpdir(), "exitbot-reconcile-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const journal = join(dir, "pending.json");
  const history = join(dir, "history.json");
  const persist = (exit: PendingExit) => updatePending(exit, false, journal);
  const address = position.toBase58();
  const timestamp = new Date(Date.now() - 10_000).toISOString();
  persist({
    wallet: wallet.toBase58(), mints: [SOL_MINT, mint.toBase58()], symbols: ["SOL", "X"],
    decimals: [9, 6], accounts: [solAta.toBase58(), tokenAta.toBase58()],
    reserves: [solReserve.toBase58(), tokenReserve.toBase58()], priorCashflowsSol: .1,
    steps: [{ template: "", confirmed: true, submitted: { signature: "close", lastValidBlockHeight: 100 } }],
    record: {
      closeId: address, positionAddress: address, poolAddress: "pool", timestamp, exitSource: "BOT",
      tokenXSymbol: "SOL", tokenYSymbol: "X", receivedX: "N/A", receivedY: "N/A",
      pnlSol: null, pnlPercent: null, totalFeeEarnedSol: null, depositValueSol: 1, dryRun: false,
      swapSuccess: null, swapReason: null, accounting: "unknown",
      pnlEstimate: { sol: .08, source: "pre_close_snapshot", at: timestamp },
    },
  });

  let closeAvailable = false;
  let priorAvailable = false;
  const opened = tx(["initialize_position", "add_liquidity"],
    [2_000_000_000, 0, 0, 0], [947_995_000, 50_000_000, 2_000_000, 0],
    [transfer(solAta, solReserve, 1_000_000_000)]);
  const partial = tx(["remove_liquidity"],
    [947_995_000, 50_000_000, 2_000_000, 0], [1_047_990_000, 50_000_000, 2_000_000, 0],
    [transfer(solReserve, solAta, 100_000_000)]);
  const closed = tx(["remove_liquidity", "close_position"],
    [1_047_990_000, 50_000_000, 2_000_000, 0], [2_117_985_000, 0, 2_000_000, 0],
    [transfer(solReserve, solAta, 1_020_000_000)]);
  closed.slot = 20;
  closed.blockTime = Math.floor(Date.now() / 1000);
  t.mock.method(Connection.prototype, "getAccountInfo", async () => null);
  t.mock.method(Connection.prototype, "getParsedTransaction", async () => closeAvailable ? closed : null);
  t.mock.method(Connection.prototype, "getSignaturesForAddress", async () =>
    ["close", "partial", "open"].map(signature => ({ signature, err: null })));
  t.mock.method(Connection.prototype, "getParsedTransactions", async () => priorAvailable ? [opened, partial] : [null, partial]);
  const send = t.mock.method(Connection.prototype, "sendTransaction", async () => assert.fail("No send during reconciliation"));
  const recovered = () => pendingExits(journal)[0];
  const publish = (record: PendingExit["record"]) => saveExitRecord({ ...record, reconciling: true }, history);

  await assert.rejects(resumeExit(recovered(), signer, publish, persist), /metadata is unavailable/);
  assert.equal(recovered().positionClosed, true);
  const estimate = recovered().record;
  assert.deepEqual(pnlEvidence(estimate), { value: .08, estimated: true });
  assert.equal(realizedPnl(estimate), null);
  closeAvailable = true;
  await assert.rejects(resumeExit(recovered(), signer, publish, persist), /funding metadata/);
  priorAvailable = true;
  const actual = await resumeExit(recovered(), signer, publish, persist);
  assert.equal(actual.accounting, "reconciled");
  assert.ok(Math.abs(actual.pnlSol! - .119985) < 1e-12);
  assert.equal(saveExitRecord({ ...actual, reconciling: false }, history), true);
  assert.equal(saveExitRecord({ ...estimate, receiptSent: true }, history), true);
  const rows = JSON.parse(readFileSync(history, "utf8"));
  assert.equal(rows.length, 1);
  assert.equal(realizedPnl(rows[0]), actual.pnlSol);
  assert.equal(saveExitRecord({ ...actual, reconciling: false }, history), false);
  assert.equal(recovered().complete, true);
  assert.equal(send.mock.callCount(), 0);
});

test("swap retry returns while deferred and persists its single remaining attempt", async t => {
  const { CONFIG } = await import("../src/config");
  const { resumeExit } = await import("../src/exit-executor");
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 503 }));
  const dryRun = CONFIG.dryRun;
  CONFIG.dryRun = false;
  t.after(() => { CONFIG.dryRun = dryRun; });
  const dir = mkdtempSync(join(tmpdir(), "exitbot-swap-retry-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const journal = join(dir, "pending.json");
  const persist = (exit: PendingExit) => updatePending(exit, false, journal);
  const recover = () => pendingExits(journal)[0];
  const closed = tx(["remove_liquidity", "close_position"],
    [1_047_990_000, 50_000_000, 2_000_000, 0], [2_117_985_000, 0, 2_000_000, 0],
    [transfer(solReserve, solAta, 1_020_000_000), transfer(tokenReserve, tokenAta, 20)]);
  closed.slot = 20;
  const received = closed.meta!.postTokenBalances![0];
  closed.meta!.postTokenBalances = [{ ...received, uiTokenAmount: { ...received.uiTokenAmount, amount: "20" } }];
  t.mock.method(Connection.prototype, "getAccountInfo", async () => null);
  t.mock.method(Connection.prototype, "getParsedTransaction", async () => closed);
  t.mock.method(Connection.prototype, "getSignaturesForAddress", async () => [{ signature: "close", err: null }]);
  const balance = t.mock.method(Connection.prototype, "getTokenAccountBalance", async () =>
    ({ context: { slot: 20 }, value: { amount: "20" } }));
  const send = t.mock.method(Connection.prototype, "sendTransaction", async () => assert.fail("Unexpected send"));
  persist({
    wallet: wallet.toBase58(), mints: [SOL_MINT, mint.toBase58()], symbols: ["SOL", "X"], decimals: [9, 6],
    accounts: [solAta.toBase58(), tokenAta.toBase58()], reserves: [solReserve.toBase58(), tokenReserve.toBase58()],
    priorCashflowsSol: null, positionClosed: true,
    steps: [{ template: "", confirmed: true, submitted: { signature: "close", lastValidBlockHeight: 100 } }],
    record: {
      positionAddress: position.toBase58(), poolAddress: "pool", timestamp: new Date().toISOString(),
      tokenXSymbol: "SOL", tokenYSymbol: "X", receivedX: "N/A", receivedY: "N/A",
      pnlSol: null, pnlPercent: null, totalFeeEarnedSol: null, depositValueSol: null,
      dryRun: false, swapSuccess: null, swapReason: null, accounting: "unknown",
    },
  });

  const resume = (exit = recover()) => resumeExit(exit, signer, () => {}, persist);
  await resume();
  const waiting = recover();
  assert.ok(waiting.swapRetryAt! > Date.now());
  assert.equal(waiting.complete, undefined);
  await resume();
  assert.equal(balance.mock.callCount(), 1);
  persist({ ...waiting, swapRetryAt: Date.now() - 1 });
  await resume();
  assert.equal(balance.mock.callCount(), 2);
  assert.equal(recover().swapRetryAt, undefined);
  assert.equal(recover().complete, true);
  await resume();
  assert.equal(balance.mock.callCount(), 2);
  assert.equal(send.mock.callCount(), 0);
});
const tx = (names: string[], pre: number[], post: number[], moves: ReturnType<typeof transfer>[]) => {
  const token = { owner: wallet.toBase58(), mint: mint.toBase58(), accountIndex: 2, uiTokenAmount: { amount: "0" } };
  return {
    transaction: { message: { accountKeys: keys.map(pubkey => ({ pubkey })), instructions: names.map(ix) } },
    meta: { err: null, fee: 5000, preBalances: pre, postBalances: post,
      preTokenBalances: pre[2] ? [token] : [], postTokenBalances: post[2] ? [token] : [],
      innerInstructions: [{ index: names.indexOf(names.includes("add_liquidity") ? "add_liquidity" : "remove_liquidity"), instructions: moves }] },
  } as unknown as ParsedTransactionWithMeta;
};

test("legacy SOL audit reconciles partial withdrawal, ATA funding, rent and actual network fees", () => {
  const opened = tx(["initialize_position", "add_liquidity"],
    [2_000_000_000, 0, 0, 0], [947_995_000, 50_000_000, 2_000_000, 0],
    [transfer(native[0], native[1], 1_000_000_000)]);
  const partial = tx(["remove_liquidity"],
    [947_995_000, 50_000_000, 2_000_000, 0], [1_047_990_000, 50_000_000, 2_000_000, 0],
    [transfer(native[1], native[0], 100_000_000)]);
  const closed = tx(["remove_liquidity", "close_position"],
    [1_047_990_000, 50_000_000, 2_000_000, 0], [2_117_985_000, 0, 2_000_000, 0],
    [transfer(native[1], native[0], 1_020_000_000)]);
  const audit = (transactions: ParsedTransactionWithMeta[]) => reconcileSolCashflows(
    transactions, position.toBase58(), wallet.toBase58(), [SOL_MINT, mint.toBase58()],
    [solReserve.toBase58(), tokenReserve.toBase58()], [solAta.toBase58(), tokenAta.toBase58()],
  );
  assert.deepEqual(audit([opened, partial, closed]), {
    status: "reconciled_sol", deposits: 1_000_000_000n, proceeds: 1_120_000_000n,
    closeProceeds: 1_020_000_000n, lpFees: 0n, networkFee: 15_000n, accountFunding: 2_000_000n,
  });
  const failed = tx(["remove_liquidity"],
    [947_995_000, 50_000_000, 2_000_000, 0], [947_990_000, 50_000_000, 2_000_000, 0], []);
  failed.meta!.err = { InstructionError: [0, "Custom"] };
  assert.equal(audit([opened, failed, partial, closed]).networkFee, 20_000n);
  failed.meta!.postBalances[2] += 1;
  assert.deepEqual(audit([opened, failed, partial, closed]), {
    status: "failed_transaction_fee_unverified",
  });
  closed.meta!.postBalances[0] -= 10_000;
  assert.deepEqual(audit([opened, partial, closed]), {
    status: "other_cost_or_cashflow_unresolved", unexplainedLamports: "-10000",
  });
  const tokenClose = tx(["remove_liquidity", "close_position"],
    [1_047_990_000, 50_000_000, 2_000_000, 0], [2_117_985_000, 0, 2_000_000, 0],
    [transfer(native[1], native[0], 1_020_000_000), transfer(tokenReserve, tokenAta, 20)]);
  assert.deepEqual(audit([opened, partial, tokenClose]), {
    status: "needs_token_or_swap_reconciliation", tokenRaw: "20", tokenDirection: "out",
  });
});
