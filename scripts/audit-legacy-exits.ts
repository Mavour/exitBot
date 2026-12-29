import { constants, copyFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "dotenv";
import DLMM from "@meteora-ag/dlmm";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { Connection, LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import type { ParsedTransactionWithMeta } from "@solana/web3.js";
import { positionRentRefund } from "../src/exit-accounting";
import { formatUnits, SOL_MINT } from "../src/exit-proceeds";
import { reconcileSolCashflows } from "./legacy-cashflows";
import type { ExitRecord } from "../src/exit-record";
import { realExits, saveExitRecord } from "../src/exit-history";
import { witaDay } from "../src/lp-report";

const [production, month, walletAddress, selection = "12", target, ...flags] = process.argv.slice(2);
const single = selection === "--position";
const apply = flags.length === 1 && flags[0] === "--apply";
const limit = single ? 1 : Number(selection);
if (!production || !/^20\d{2}-(0[1-9]|1[0-2])$/.test(month ?? "") || !walletAddress ||
    !Number.isInteger(limit) || limit < 1 || limit > 250 ||
    (single ? !target || (flags.length > 0 && !apply) : target !== undefined)) {
  console.error("Usage: node --import tsx scripts/audit-legacy-exits.ts <production-dir> <YYYY-MM> <wallet-public-key> [positions: 1-250 | --position <address> [--apply]]");
  process.exit(1);
}
const wallet = new PublicKey(walletAddress);
const config = parse(readFileSync(join(production, ".env")));
const conn = new Connection(config.RPC_URL, {
  commitment: "finalized",
  fetch: (url, options) => fetch(url, { ...options, signal: AbortSignal.timeout(15_000) }),
});
const historyFile = join(production, "logs", "exit-history.json");
const originalHistory = readFileSync(historyFile, "utf8");
const rows = JSON.parse(originalHistory) as ExitRecord[];
const candidates = realExits(rows).filter(record => !record.accounting &&
  witaDay(Date.parse(record.timestamp)).startsWith(month + "-") && (!single || record.positionAddress === target));
const pools = new Map<string, DLMM>();

function closesPosition(tx: ParsedTransactionWithMeta, pos: PublicKey): boolean {
  const index = tx.transaction.message.accountKeys.findIndex(key => key.pubkey.equals(pos));
  return index >= 0 && tx.meta?.err === null && tx.meta.preBalances[index] > 0 && tx.meta.postBalances[index] === 0;
}

async function audit(record: ExitRecord) {
  const position = new PublicKey(record.positionAddress);
  const signatures = await conn.getSignaturesForAddress(position, { limit: 25 }, "finalized");
  if (!signatures.length) return { status: "no_position_signatures" };
  if (signatures.length >= 25) return { status: "long_position_history" };
  const ok = signatures.filter(entry => entry.err === null);
  if (!ok.length) return { status: "no_successful_position_transaction" };
  const transactions = await conn.getParsedTransactions(signatures.map(entry => entry.signature), {
    commitment: "finalized", maxSupportedTransactionVersion: 0,
  });
  const index = transactions.findIndex(tx => tx && closesPosition(tx, position));
  if (index < 0) return { status: "close_not_found" };
  const close = transactions[index]!;
  const base = { signature: signatures[index].signature, slot: close.slot };
  if (!close.blockTime || !witaDay(close.blockTime * 1000).startsWith(month + "-")) {
    return { ...base, status: "close_date_unverified" };
  }
  const closedAt = new Date(close.blockTime * 1000).toISOString();
  if (transactions.some((tx, i) => !tx?.meta || (tx.meta.err === null) !== (signatures[i].err === null))) {
    return { ...base, closedAt, status: "missing_transaction_metadata" };
  }
  if (transactions.slice(0, index).some(tx => tx?.meta?.err === null)) {
    return { ...base, closedAt, status: "activity_after_close" };
  }
  if (ok.length < 2) return { ...base, closedAt, status: "funding_transaction_missing" };
  if (!close.transaction.message.accountKeys[0]?.pubkey.equals(wallet)) {
    return { ...base, closedAt, status: "close_fee_payer_mismatch" };
  }

  let pool = pools.get(record.poolAddress);
  if (!pool) {
    try {
      pool = await DLMM.create(conn, new PublicKey(record.poolAddress), { cluster: "mainnet-beta" });
      pools.set(record.poolAddress, pool);
    } catch { return { ...base, closedAt, status: "pool_metadata_unavailable" }; }
  }
  const tokens = [pool.tokenX, pool.tokenY];
  const mints = tokens.map(token => token.mint.address.toBase58());
  const reserves = tokens.map(token => token.reserve.toBase58());
  const accounts = tokens.map(token => getAssociatedTokenAddressSync(token.mint.address, wallet, false, token.owner).toBase58());
  const solIndex = mints.indexOf(SOL_MINT);
  if (solIndex < 0) return { ...base, closedAt, status: "needs_non_sol_valuation" };
  const tokenIndex = 1 - solIndex;
  const history = (transactions as ParsedTransactionWithMeta[]).slice(index).reverse();
  const result = reconcileSolCashflows(history, record.positionAddress, walletAddress, mints, reserves, accounts);
  if (result.status === "needs_token_or_swap_reconciliation") {
    return { ...base, closedAt, status: result.status, tokenDirection: result.tokenDirection,
      tokenMint: mints[tokenIndex], tokenAmount: formatUnits(BigInt(result.tokenRaw), tokens[tokenIndex].mint.decimals) };
  }
  if (result.status !== "reconciled_sol") return { ...base, closedAt, ...result };

  const rent = positionRentRefund(close, record.positionAddress, walletAddress);
  const pnlLamports = result.proceeds - result.deposits - result.networkFee;
  return {
    ...base, closedAt, status: result.status,
    depositValueSol: Number(result.deposits) / LAMPORTS_PER_SOL,
    exitValueSol: Number(result.closeProceeds) / LAMPORTS_PER_SOL,
    priorProceedsSol: Number(result.proceeds - result.closeProceeds) / LAMPORTS_PER_SOL,
    networkFeeSol: Number(result.networkFee) / LAMPORTS_PER_SOL,
    rentRefundSol: rent === null ? null : rent / LAMPORTS_PER_SOL,
    splAccountFundingSol: Number(result.accountFunding) / LAMPORTS_PER_SOL,
    lpFeeSol: Number(result.lpFees) / LAMPORTS_PER_SOL,
    pnlSol: Number(pnlLamports) / LAMPORTS_PER_SOL,
    pnlPercent: Number(pnlLamports) / Number(result.deposits) * 100,
  };
}

function importOne(record: ExitRecord, result: Awaited<ReturnType<typeof audit>>) {
  if (result.status !== "reconciled_sol" || !("pnlSol" in result)) {
    throw new Error("Position did not pass on-chain reconciliation; history untouched");
  }
  if (rows.some(row => !row.dryRun && row.positionAddress !== record.positionAddress &&
      (row.txSig === result.signature || row.signatures?.includes(result.signature)))) {
    throw new Error("Close signature belongs to a different history entry; history untouched");
  }
  if (readFileSync(historyFile, "utf8") !== originalHistory) {
    throw new Error("History changed during reconciliation; history untouched");
  }
  const backup = historyFile + ".before-legacy-import-" + new Date().toISOString().replace(/[:.]/g, "-") + ".bak";
  copyFileSync(historyFile, backup, constants.COPYFILE_EXCL);
  const saved = saveExitRecord({
    ...record,
    timestamp: result.closedAt,
    txSig: result.signature,
    pnlSol: result.pnlSol,
    pnlPercent: result.pnlPercent,
    depositValueSol: result.depositValueSol,
    exitValueSol: result.exitValueSol,
    networkFeeSol: result.networkFeeSol,
    rentNetSol: result.rentRefundSol,
    totalFeeEarnedSol: result.lpFeeSol,
    accounting: "reconciled",
    estimated: false,
    receiptSent: true,
  }, historyFile);
  if (!saved) throw new Error("History entry was already reconciled");
  console.log(JSON.stringify({ imported: record.positionAddress, backup }));
}

async function main() {
  if (single && candidates.length !== 1) throw new Error("Expected one unreconciled history entry for that position and month");
  const counts: Record<string, number> = {};
  let closeFound = 0;
  for (const record of candidates.slice(0, limit)) {
    const result = await audit(record).catch(() => ({ status: "rpc_or_metadata_error" } as const));
    counts[result.status] = (counts[result.status] ?? 0) + 1;
    if ("signature" in result) closeFound++;
    console.log(JSON.stringify({ position: record.positionAddress, ...result }));
    if (apply) importOne(record, result);
    if (!single) await new Promise(resolve => setTimeout(resolve, 350));
  }
  console.log(JSON.stringify({
    month, totalLegacyCloses: candidates.length, checked: Math.min(candidates.length, limit),
    closeFound, counts,
  }, null, 2));
}

void main().catch(err => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
