import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "dotenv";
import DLMM from "@meteora-ag/dlmm";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { Connection, LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import type { ParsedTransactionWithMeta } from "@solana/web3.js";
import { exitNativeFees, positionRentRefund, singleSolFunding } from "../src/exit-accounting";
import { formatUnits, nativeProceeds, SOL_MINT, tokenProceeds } from "../src/exit-proceeds";
import type { ExitRecord } from "../src/exit-record";
import { realExits } from "../src/exit-history";
import { witaDay } from "../src/lp-report";

const [production, month, walletAddress, maxRows = "12"] = process.argv.slice(2);
const limit = Number(maxRows);
if (!production || !/^20\d{2}-(0[1-9]|1[0-2])$/.test(month ?? "") || !walletAddress ||
    !Number.isInteger(limit) || limit < 1 || limit > 250) {
  console.error("Usage: node --import tsx scripts/audit-legacy-exits.ts <production-dir> <YYYY-MM> <wallet-public-key> [positions: 1-250]");
  process.exit(1);
}
const wallet = new PublicKey(walletAddress);
const config = parse(readFileSync(join(production, ".env")));
const conn = new Connection(config.RPC_URL, {
  commitment: "finalized",
  fetch: (url, options) => fetch(url, { ...options, signal: AbortSignal.timeout(15_000) }),
});
const rows = JSON.parse(readFileSync(join(production, "logs", "exit-history.json"), "utf8")) as ExitRecord[];
const candidates = realExits(rows).filter(record => !record.accounting &&
  witaDay(Date.parse(record.timestamp)).startsWith(month + "-"));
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
  const transactions = await conn.getParsedTransactions(ok.map(entry => entry.signature), {
    commitment: "finalized", maxSupportedTransactionVersion: 0,
  });
  const index = transactions.findIndex(tx => tx && closesPosition(tx, position));
  if (index < 0) return { status: "close_not_found" };
  const close = transactions[index]!;
  const base = { signature: ok[index].signature, slot: close.slot };
  if (!close.blockTime || !witaDay(close.blockTime * 1000).startsWith(month + "-")) {
    return { ...base, status: "close_date_unverified" };
  }
  const closedAt = new Date(close.blockTime * 1000).toISOString();
  if (signatures.length !== 2 || ok.length !== 2 || transactions.some(tx => !tx?.meta) || index !== 0) {
    return { ...base, closedAt, status: "needs_full_position_cashflows" };
  }
  const opened = transactions[1]!;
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
  const other = tokenProceeds([{ tx: close, signature: base.signature }], accounts[tokenIndex], walletAddress, mints[tokenIndex]);
  const native = nativeProceeds(close, reserves[solIndex], accounts[solIndex]);
  if (!other || native === null) return { ...base, closedAt, status: "incomplete_proceeds_metadata" };
  if (other.raw > 0n) {
    return { ...base, closedAt, status: "needs_token_or_swap_reconciliation", tokenMint: mints[tokenIndex],
      tokenAmount: formatUnits(other.raw, tokens[tokenIndex].mint.decimals) };
  }
  const basis = singleSolFunding(opened, record.positionAddress, walletAddress, mints, reserves, accounts);
  if (!basis) return { ...base, closedAt, status: "funding_not_proven" };

  const rent = positionRentRefund(close, record.positionAddress, walletAddress);
  const walletDelta = close.meta!.postBalances[0] - close.meta!.preBalances[0];
  const preTokens = close.meta!.preTokenBalances ?? [];
  const postTokens = close.meta!.postTokenBalances ?? [];
  const hasOtherTokenFlow = [...preTokens, ...postTokens].some(token => token.owner === walletAddress && !mints.includes(token.mint) &&
    preTokens.find(pre => pre.accountIndex === token.accountIndex)?.uiTokenAmount.amount !==
    postTokens.find(post => post.accountIndex === token.accountIndex)?.uiTokenAmount.amount);
  const openingIndex = opened.transaction.message.accountKeys.findIndex(key => key.pubkey.equals(position));
  const openingCost = opened.meta!.preBalances[0] - opened.meta!.postBalances[0] - opened.meta!.fee -
    opened.meta!.postBalances[openingIndex];
  if (hasOtherTokenFlow || openingCost !== basis.lamports || rent === null ||
      !Number.isSafeInteger(walletDelta) || BigInt(walletDelta + close.meta!.fee - rent) !== native) {
    return { ...base, closedAt, status: "other_cost_or_cashflow_unresolved" };
  }

  const networkFee = basis.networkFee + close.meta!.fee;
  const pnlLamports = native - BigInt(basis.lamports) - BigInt(networkFee);
  const fees = exitNativeFees([close], record.positionAddress, mints, reserves, accounts);
  return {
    ...base, closedAt, status: "reconciled_sol",
    depositValueSol: basis.lamports / LAMPORTS_PER_SOL,
    exitValueSol: Number(native) / LAMPORTS_PER_SOL,
    networkFeeSol: networkFee / LAMPORTS_PER_SOL,
    rentRefundSol: rent / LAMPORTS_PER_SOL,
    lpFeeSol: fees === null ? null : fees / LAMPORTS_PER_SOL,
    pnlSol: Number(pnlLamports) / LAMPORTS_PER_SOL,
    pnlPercent: Number(pnlLamports) / basis.lamports * 100,
  };
}

async function main() {
  const counts: Record<string, number> = {};
  let closeFound = 0;
  for (const record of candidates.slice(0, limit)) {
    const result = await audit(record).catch(() => ({ status: "rpc_or_metadata_error" }));
    counts[result.status] = (counts[result.status] ?? 0) + 1;
    if ("signature" in result) closeFound++;
    console.log(JSON.stringify({ position: record.positionAddress, ...result }));
  }
  console.log(JSON.stringify({
    month, totalLegacyCloses: candidates.length, checked: Math.min(candidates.length, limit),
    closeFound, counts,
  }, null, 2));
}

void main();
