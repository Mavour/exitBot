import type { ParsedTransactionWithMeta, TokenBalance } from "@solana/web3.js";

export const SOL_MINT = "So11111111111111111111111111111111111111112";
export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

export interface TokenProceeds {
  raw: bigint;
  balance: bigint;
  slot: number;
  signature: string;
}

export function tokenProceeds(
  transactions: { signature: string; tx: ParsedTransactionWithMeta }[],
  account: string,
  wallet: string,
  mint: string
): TokenProceeds | null {
  let total = 0n;
  let last: TokenProceeds | null = null;
  for (const { tx, signature } of transactions) {
    const index = tx.transaction.message.accountKeys.findIndex(key => key.pubkey.toBase58() === account);
    if (index < 0) continue;
    const meta = tx.meta;
    if (!meta || meta.err || !meta.preTokenBalances || !meta.postTokenBalances) return null;
    const before = meta.preTokenBalances.find(b => b.accountIndex === index);
    const after = meta.postTokenBalances.find(b => b.accountIndex === index);
    const matches = (b: TokenBalance) => b.owner === wallet && b.mint === mint && /^\d+$/.test(b.uiTokenAmount.amount);
    if (before && !matches(before) || after && !matches(after)) return null;
    if (!after) {
      if (!before && meta.preBalances[index] === 0 && meta.postBalances[index] === 0) continue;
      return null;
    }
    if (!before && meta.preBalances[index] !== 0) return null;
    const pre = BigInt(before?.uiTokenAmount.amount ?? 0);
    const post = BigInt(after.uiTokenAmount.amount);
    if (post < pre || last && pre !== last.balance) return null;
    total += post - pre;
    last = { raw: total, balance: post, slot: tx.slot, signature };
  }
  return last;
}

export function parsedInstructions(tx: ParsedTransactionWithMeta) {
  return [...tx.transaction.message.instructions, ...(tx.meta?.innerInstructions ?? []).flatMap(i => i.instructions)]
    .filter(ix => "parsed" in ix).map(ix => ix.parsed as { type: string; info: Record<string, string | number | { amount: string }> });
}

export function nativeProceeds(tx: ParsedTransactionWithMeta, reserve: string, account: string): bigint | null {
  if (tx.meta?.err !== null || !tx.meta.innerInstructions) return null;
  let sum = 0n;
  for (const { type, info } of parsedInstructions(tx)) {
    if (info.source !== reserve || info.destination !== account) continue;
    const raw = type === "transfer" ? info.amount : type === "transferChecked" && typeof info.tokenAmount === "object" ? info.tokenAmount.amount : null;
    if (typeof raw !== "string" || !/^\d+$/.test(raw)) return null;
    sum += BigInt(raw);
  }
  return sum;
}

export function formatUnits(raw: bigint, decimals: number): string {
  if (!decimals) return raw.toString();
  const digits = raw.toString().padStart(decimals + 1, "0");
  return (digits.slice(0, -decimals) + "." + digits.slice(-decimals)).replace(/\.?0+$/, "");
}

export function checkedBalance(raw: bigint, expected: bigint, actual: bigint): bigint {
  return raw > 0n && actual === expected && actual >= raw ? raw : 0n;
}
