import {
  ComputeBudgetProgram, Keypair, LAMPORTS_PER_SOL, ParsedTransactionWithMeta, PublicKey,
  Transaction, TransactionMessage, VersionedTransaction,
} from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { BN } from "@coral-xyz/anchor";
import DLMM from "@meteora-ag/dlmm";
import { CONFIG } from "./config";
import { ActivePosition } from "./position-fetcher";
import { autoSwapAfterExit } from "./jupiter-swap";
import { withRpcFallback } from "./rpc-manager";
import { isClosedAccount, PendingExit, pendingExits, signatureState, transactionSignature, updatePending } from "./close-journal";
import { checkedBalance, formatUnits, nativeProceeds, parsedInstructions, SOL_MINT, tokenProceeds, TokenProceeds, USDC_MINT } from "./exit-proceeds";
import type { ExitRecord } from "./exit-history";
import { freshPnl, pnlMaxAgeMs } from "./pnl-freshness";
import { exitNativeFees, positionRentRefund } from "./exit-accounting";
import { reconcileSolCashflows } from "./sol-cashflows";
import { snapshotEstimate } from "./pnl-evidence";
import { createManualCloseSnapshot } from "./manual-close-cache";
import { redactSecrets } from "./redact";

export const closeFinality = CONFIG.commitment === "finalized" ? "finalized" : "confirmed";

export async function readTransaction(signature: string): Promise<ParsedTransactionWithMeta | null> {
  return withRpcFallback(conn => conn.getParsedTransaction(signature, {
    commitment: closeFinality, maxSupportedTransactionVersion: 0,
  }));
}

export function accountClosedIn(tx: ParsedTransactionWithMeta, address: string): boolean {
  const index = tx.transaction.message.accountKeys.findIndex(k => k.pubkey.toBase58() === address);
  return index >= 0 && tx.meta?.err === null &&
    tx.meta.preBalances[index] > 0 && tx.meta.postBalances[index] === 0;
}

export async function isPositionClosed(address: string, minContextSlot?: number): Promise<boolean> {
  return isClosedAccount(await withRpcFallback(conn =>
    conn.getAccountInfo(new PublicKey(address), { commitment: closeFinality, minContextSlot })));
}

export async function startExit(position: ActivePosition, wallet: Keypair, record: ExitRecord): Promise<PendingExit | null> {
  if (CONFIG.dryRun) return null;
  const existing = pendingExits().find(e => e.record.positionAddress === record.positionAddress);
  if (existing) return existing;
  if (await isPositionClosed(record.positionAddress)) return null;

  const address = wallet.publicKey;
  const { pool, transactions } = await withRpcFallback(async conn => {
    const pool = await DLMM.create(conn, position.poolAddress, { cluster: "mainnet-beta" });
    const transactions = await pool.removeLiquidity({
      user: address, position: position.positionPubkey, fromBinId: position.binRange.fromBinId,
      toBinId: position.binRange.toBinId, bps: new BN(10000), shouldClaimAndClose: true,
    });
    return { pool, transactions };
  });
  if (!transactions.length) throw new Error("Meteora returned no close transactions");
  if (!freshPnl(position.pnl, Date.now(), pnlMaxAgeMs(CONFIG.pollIntervalMs))) throw new Error("P/L expired while preparing close");
  record.pnlEstimate = snapshotEstimate(createManualCloseSnapshot(position), record.timestamp);
  const step = (tx: Transaction) => {
    const instructions = tx.instructions.some(ix => ix.programId.equals(ComputeBudgetProgram.programId))
      ? tx.instructions
      : [
        ComputeBudgetProgram.setComputeUnitLimit({ units: CONFIG.computeUnitLimit }),
        ComputeBudgetProgram.setComputeUnitPrice({ microLamports: CONFIG.priorityFeeMicrolamports }),
        ...tx.instructions,
      ];
    return {
      template: Buffer.from(new VersionedTransaction(new TransactionMessage({
        payerKey: address, recentBlockhash: PublicKey.default.toBase58(), instructions,
      }).compileToV0Message()).serialize()).toString("base64"),
    };
  };
  const tokens = [pool.tokenX, pool.tokenY] as const;
  const account = (token: typeof pool.tokenX) =>
    getAssociatedTokenAddressSync(token.mint.address, address, false, token.owner).toBase58();
  const exit: PendingExit = {
    wallet: address.toBase58(), record,
    symbols: [position.tokenXSymbol, position.tokenYSymbol],
    mints: [tokens[0].mint.address.toBase58(), tokens[1].mint.address.toBase58()],
    decimals: [tokens[0].mint.decimals, tokens[1].mint.decimals],
    accounts: [account(tokens[0]), account(tokens[1])],
    reserves: [tokens[0].reserve.toBase58(), tokens[1].reserve.toBase58()],
    steps: transactions.map(step),
    priorCashflowsSol: position.pnl?.priorCashflowsSol ?? null,
  };
  updatePending(exit);
  return exit;
}

export async function reconcileSteps(
  exit: PendingExit, wallet: Keypair, persist = updatePending, rpc = withRpcFallback
): Promise<void> {
  for (const step of exit.steps) {
    if (step.confirmed) continue;
    if (step.submitted) {
      const submitted = step.submitted;
      const status = (await rpc(conn =>
        conn.getSignatureStatus(submitted.signature, { searchTransactionHistory: true }))).value;
      const height = status ? 0 : await rpc(conn => conn.getBlockHeight("finalized"));
      const state = signatureState(status, height, submitted.lastValidBlockHeight, closeFinality);

      if (state === "unknown") {
        if (!status && submitted.bytes && !CONFIG.dryRun) {
          const signed = VersionedTransaction.deserialize(Buffer.from(submitted.bytes, "base64"));
          if (transactionSignature(signed) !== submitted.signature) throw new Error("Close journal signature mismatch");
          await rpc(conn => conn.sendTransaction(signed, { skipPreflight: false, maxRetries: 2 })).catch(() => undefined);
        }
        throw new Error("Pending confirmation: " + submitted.signature);
      }
      if (state === "confirmed") {
        step.confirmed = true;
        persist(exit);
        continue;
      }
      if (state === "failed") (step.failures ??= []).push(submitted.signature);
      delete step.submitted;
      persist(exit);
    }

    if (isClosedAccount(await rpc(conn => conn.getAccountInfo(new PublicKey(exit.record.positionAddress), closeFinality)))) return;
    if (CONFIG.dryRun) throw new Error("DRY RUN: pending close requires an unsigned step");
    if ((step.attempts ?? 0) >= 3) throw new Error("Close step reached three attempts; review the position and signatures");

    const hash = await rpc(conn => conn.getLatestBlockhash(closeFinality));
    const tx = VersionedTransaction.deserialize(Buffer.from(step.template, "base64"));
    tx.message.recentBlockhash = hash.blockhash;
    tx.sign([wallet]);
    const signature = transactionSignature(tx);
    step.attempts = (step.attempts ?? 0) + 1;
    step.submitted = { signature, ...hash, bytes: Buffer.from(tx.serialize()).toString("base64") };
    persist(exit);
    await rpc(conn => conn.sendTransaction(tx, { skipPreflight: false, maxRetries: 2 }));
    const status = (await rpc(conn => conn.getSignatureStatus(signature, { searchTransactionHistory: true }))).value;
    const state = signatureState(status, 0, hash.lastValidBlockHeight, closeFinality);
    if (state === "failed") throw new Error(`Close transaction failed: ${signature}`);
    if (state !== "confirmed") throw new Error("Pending confirmation: " + signature);
    step.confirmed = true;
    persist(exit);
  }
}

async function verifySwapBalance(exit: PendingExit, index: number, proceeds: TokenProceeds): Promise<void> {
  const account = new PublicKey(exit.accounts[index]);
  await withRpcFallback(async conn => {
    const balance = await conn.getTokenAccountBalance(account, closeFinality);
    const latest = await conn.getSignaturesForAddress(account, { limit: 1, minContextSlot: proceeds.slot }, closeFinality);
    const last = latest[0];
    const recognized = last?.signature === proceeds.signature || !!(last?.err && exit.swapFailures?.includes(last.signature));
    if (balance.context.slot < proceeds.slot || !recognized ||
        !checkedBalance(proceeds.raw, proceeds.balance, BigInt(balance.value.amount))) {
      throw new Error("Exit token account changed or RPC attribution is incomplete; swap skipped");
    }
  });
}

async function swapProceeds(
  exit: PendingExit, index: number, proceeds: TokenProceeds, wallet: Keypair, persist: typeof updatePending,
): Promise<void> {
  const swap = () => autoSwapAfterExit({
    receivedTokenMint: exit.mints[index], receivedTokenSymbol: exit.symbols[index],
    rawAmount: proceeds.raw, tokenDecimals: exit.decimals[index], wallet, dryRun: false,
    verifyAndRecord: async signature => {
      if (CONFIG.dryRun) throw new Error("DRY RUN: swap blocked");
      await verifySwapBalance(exit, index, proceeds);
      exit.swapSignature = signature;
      exit.swapSubmittedAt = Date.now();
      persist(exit);
    },
  });
  const retry = exit.swapRetryAt !== undefined;
  if (retry && exit.swapSignature) {
    const signature = exit.swapSignature;
    const status = (await withRpcFallback(conn => conn.getSignatureStatus(signature, { searchTransactionHistory: true }))).value;
    if (signatureState(status, 0, 0, "finalized") !== "failed") {
      delete exit.swapRetryAt;
      persist(exit);
      return;
    }
    (exit.swapFailures ??= []).push(signature);
    delete exit.swapSignature;
  }
  delete exit.swapRetryAt;
  exit.swapStarted = true;
  persist(exit);
  await verifySwapBalance(exit, index, proceeds);
  const result = await swap();
  if (!retry && !result.success && (result.retryable || result.txSignature)) {
    exit.swapRetryAt = Date.now() + 30_000;
    exit.retryAfter = exit.swapRetryAt;
  }
  exit.record.swapSuccess = result.success;
  exit.record.swapReason = result.reason ?? null;
  exit.swapQuote = result.quotedOutRaw;
  persist(exit);
}

function swapOutput(tx: ParsedTransactionWithMeta, wallet: string): bigint | null {
  if (tx.meta?.err !== null || !tx.meta.innerInstructions) return null;
  const instructions = parsedInstructions(tx);
  const accounts = instructions.filter(i => i.type === "closeAccount" && i.info.destination === wallet &&
    i.info.owner === wallet).map(i => i.info.account);
  const native = accounts.filter(account => instructions.some(i => i.type.startsWith("initializeAccount") &&
    i.info.account === account && i.info.mint === SOL_MINT && i.info.owner === wallet) ||
    tx.meta?.preTokenBalances?.some(b => b.mint === SOL_MINT && b.owner === wallet &&
      tx.transaction.message.accountKeys[b.accountIndex]?.pubkey.toBase58() === account));
  if (native.length !== 1) return null;
  let sum = 0n;
  for (const { type, info } of instructions) {
    if (info.destination !== native[0] || info.source === wallet) continue;
    const raw = type === "transfer" ? info.amount : type === "transferChecked" && typeof info.tokenAmount === "object" ? info.tokenAmount.amount : null;
    if (typeof raw === "string" && /^\d+$/.test(raw)) sum += BigInt(raw);
  }
  return sum > 0n ? sum : null;
}

export async function resumeExit(
  exit: PendingExit, wallet: Keypair, onClosed: (record: ExitRecord) => void, persist = updatePending,
): Promise<ExitRecord> {
  if (exit.wallet !== wallet.publicKey.toBase58()) throw new Error("Pending exit belongs to a different wallet");
  if (exit.complete) return exit.record;
  if (!exit.positionClosed) {
    await reconcileSteps(exit, wallet, persist);
    if (!await isPositionClosed(exit.record.positionAddress)) throw new Error("Position still open on-chain after close steps");
    exit.positionClosed = true;
    persist(exit);
  }

  const record = exit.record;
  onClosed(record);
  const signatures = exit.steps.flatMap(s => s.confirmed && s.submitted ? [s.submitted.signature] : []);
  const read = await Promise.all(signatures.map(async signature => ({ signature, tx: await readTransaction(signature) })));
  if (read.some(row => !row.tx?.meta || row.tx.meta.err !== null)) {
    throw new Error("Confirmed transaction metadata is unavailable; waiting for reconciliation");
  }
  const transactions = read as { signature: string; tx: ParsedTransactionWithMeta }[];
  const close = transactions.find(({ tx }) => accountClosedIn(tx, exit.record.positionAddress));
  if (close && !await isPositionClosed(exit.record.positionAddress, close.tx.slot)) {
    throw new Error("Position still open on-chain after close steps");
  }

  record.signatures = signatures;
  record.txSig = close?.signature;
  if (!close) {
    record.exitSource = "MANUAL";
    record.closeAttribution = "MANUAL_EXTERNAL";
    record.swapReason = "Position closed externally after a partial or unsubmitted exit; swap skipped";
    exit.complete = true;
    persist(exit);
    return record;
  }

  record.closeAttribution = "BOT_CONFIRMED";
  const rent = positionRentRefund(close.tx, record.positionAddress, exit.wallet);
  record.rentNetSol = rent === null ? null : rent / LAMPORTS_PER_SOL;
  const fee = exitNativeFees(transactions.map(row => row.tx), record.positionAddress, exit.mints, exit.reserves, exit.accounts);
  record.totalFeeEarnedSol = fee === null ? null : fee / LAMPORTS_PER_SOL;
  record.closeTimeOnChain = !!close.tx.blockTime;
  record.timestamp = close.tx.blockTime ? new Date(close.tx.blockTime * 1000).toISOString() : record.timestamp;
  onClosed(record);
  const proceeds = exit.mints.map((mint, i) => mint === SOL_MINT
    ? null
    : tokenProceeds(transactions, exit.accounts[i], exit.wallet, mint));
  const amounts = exit.mints.map((mint, i) => {
    if (mint !== SOL_MINT) return proceeds[i]?.raw ?? null;
    const flows = transactions.map(({ tx }) => nativeProceeds(tx, exit.reserves[i], exit.accounts[i]));
    return flows.some(flow => flow === null) ? null : flows.reduce<bigint>((sum, flow) => sum + (flow ?? 0n), 0n);
  });
  [record.receivedX, record.receivedY] = amounts.map((raw, i) => raw === null ? "N/A" : formatUnits(raw, exit.decimals[i]));
  const swapIndex = exit.mints[0] === SOL_MINT ? 1 : 0;
  if (exit.swapRetryAt !== undefined && Date.now() < exit.swapRetryAt) return record;
  if (!CONFIG.dryRun && (!exit.swapStarted || exit.swapRetryAt !== undefined) &&
      exit.mints[swapIndex] !== USDC_MINT && exit.mints[swapIndex] !== SOL_MINT) {
    const eligible = proceeds[swapIndex];
    if (exit.swapRetryAt !== undefined && !eligible?.raw) throw new Error("Waiting for attributable swap proceeds");
    if (!eligible) record.swapReason = "Cannot attribute tokens to this close; swap skipped";
    else if (eligible.raw > 0n) {
      try { await swapProceeds(exit, swapIndex, eligible, wallet, persist); }
      catch (err) {
        if (exit.swapRetryAt !== undefined) throw err;
        record.swapReason = redactSecrets(String(err));
      }
    }
  }
  if (exit.swapRetryAt !== undefined) return record;
  if (exit.swapStarted && record.swapSuccess === null && !record.swapReason) {
    record.swapReason = "Swap interrupted; automatic retry skipped";
  }

  const failures = exit.steps.flatMap(s => s.failures ?? []);
  const costs = await Promise.all([...failures, ...(exit.swapFailures ?? []), ...(exit.swapSignature ? [exit.swapSignature] : [])].map(readTransaction));
  const networkFee = [...transactions.map(row => row.tx), ...costs].reduce<number | null>((sum, tx) =>
    sum === null || !tx?.meta ? null : sum + tx.meta.fee, 0);
  record.networkFeeSol = networkFee === null ? null : networkFee / LAMPORTS_PER_SOL;

  const swapTx = exit.swapSignature ? costs.at(-1) : null;
  if (costs.some(tx => !tx?.meta)) {
    throw new Error("Waiting for transaction cost or swap metadata");
  }
  if (swapTx?.meta && swapTx.meta.err === null) {
    record.swapSuccess = true;
    record.swapReason = "Swap confirmed on-chain";
  } else if (swapTx?.meta) {
    record.swapSuccess = false;
    record.swapReason = "Swap failed on-chain";
  }
  const output = swapTx ? swapOutput(swapTx, exit.wallet) : null;
  const expected = /^\d+$/.test(exit.swapQuote ?? "") ? BigInt(exit.swapQuote!) : 0n;
  if (output !== null && expected > 0n) record.slippageBps = Number(expected - output) / Number(expected) * 10_000;
  const amountsExhausted = amounts.every((amount, i) => {
    if (amount === null) return false;
    if (exit.mints[i] === SOL_MINT || amount === 0n) return true;
    if (i !== swapIndex || output === null || !swapTx) return false;
    const index = swapTx.transaction.message.accountKeys.findIndex(k => k.pubkey.toBase58() === exit.accounts[i]);
    const pre = swapTx.meta?.preTokenBalances?.find(b => b.accountIndex === index && b.owner === exit.wallet);
    const post = swapTx.meta?.postTokenBalances?.find(b => b.accountIndex === index && b.owner === exit.wallet);
    return !!(pre && post && BigInt(pre.uiTokenAmount.amount) - BigInt(post.uiTokenAmount.amount) === amount);
  });
  const accountedMints = new Set(exit.mints);
  const extraRewards = transactions.some(({ tx }) => tx.meta?.postTokenBalances?.some(after =>
    after.owner === exit.wallet && !accountedMints.has(after.mint) &&
    BigInt(after.uiTokenAmount.amount) > BigInt(tx.meta?.preTokenBalances?.find(before =>
      before.accountIndex === after.accountIndex)?.uiTokenAmount.amount ?? "0")));
  const swapFeeCovered = !swapTx || swapTx.meta?.err != null || (output !== null && swapTx.meta !== null &&
    BigInt(swapTx.meta.postBalances[0] - swapTx.meta.preBalances[0] + swapTx.meta.fee) === output &&
    swapTx.transaction.message.accountKeys[0]?.pubkey.toBase58() === exit.wallet);
  if (amountsExhausted && !extraRewards) {
    const native = amounts.reduce<bigint>((sum, amount, i) => sum + (exit.mints[i] === SOL_MINT ? (amount ?? 0n) : 0n), 0n);
    record.exitValueSol = Number(native + (output ?? 0n)) / LAMPORTS_PER_SOL;
    const funding = await reconcileFunding(exit, [...signatures, ...failures]);
    if (funding && record.networkFeeSol !== null && swapFeeCovered) {
      record.depositValueSol = Number(funding.deposits) / LAMPORTS_PER_SOL;
      record.networkFeeSol += Number(funding.networkFee) / LAMPORTS_PER_SOL;
      record.pnlSol = record.exitValueSol + Number(funding.proceeds) / LAMPORTS_PER_SOL - record.depositValueSol - record.networkFeeSol;
      record.pnlPercent = record.pnlSol / record.depositValueSol * 100;
      record.accounting = "reconciled";
    } else if (record.depositValueSol && record.networkFeeSol !== null && Number.isFinite(exit.priorCashflowsSol)) {
      record.pnlSol = record.exitValueSol + exit.priorCashflowsSol! - record.depositValueSol - record.networkFeeSol;
      record.pnlPercent = record.pnlSol / record.depositValueSol * 100;
      // Meteora's cost basis/cash flows are API valuations, even when the exit amounts are on-chain.
      record.accounting = "estimate";
    }
  }
  exit.complete = true;
  persist(exit);
  return record;
}



async function reconcileFunding(exit: PendingExit, closeSignatures: string[]) {
  const records = await withRpcFallback(conn => conn.getSignaturesForAddress(
    new PublicKey(exit.record.positionAddress), { limit: 30 }, closeFinality));
  if (records.length === 30) return null;
  if (closeSignatures.some(signature => !records.some(row => row.signature === signature))) {
    throw new Error("Waiting for position signature history");
  }
  const prior = records.filter(row => !closeSignatures.includes(row.signature)).reverse();
  if (!prior.length) throw new Error("Waiting for position funding history");
  const transactions = await withRpcFallback(conn => conn.getParsedTransactions(prior.map(row => row.signature), {
    commitment: closeFinality, maxSupportedTransactionVersion: 0,
  }));
  if (transactions.some(tx => !tx?.meta)) throw new Error("Waiting for position funding metadata");
  const result = reconcileSolCashflows(transactions as ParsedTransactionWithMeta[], exit.record.positionAddress,
    exit.wallet, exit.mints, exit.reserves, exit.accounts);
  return result.status === "reconciled_sol" ? result : null;
}
