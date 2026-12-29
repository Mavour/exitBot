import { utils } from "@coral-xyz/anchor";
import { IDL, LBCLMM_PROGRAM_IDS } from "@meteora-ag/dlmm";
import type { ParsedTransactionWithMeta } from "@solana/web3.js";
import { SOL_MINT } from "./exit-proceeds";

type Tx = ParsedTransactionWithMeta;
const instructions = new Map(IDL.instructions.map(ix => [Buffer.from(ix.discriminator).toString("hex"), ix]));

export function positionActions(tx: Tx, position: string) {
  return tx.transaction.message.instructions.flatMap((ix, index) => {
    if ("parsed" in ix || ix.programId.toBase58() !== LBCLMM_PROGRAM_IDS["mainnet-beta"]) return [];
    const discriminator = Buffer.from(utils.bytes.bs58.decode(ix.data)).subarray(0, 8).toString("hex");
    const data = instructions.get(discriminator);
    if (!data) return [];
    const account = (name: string) => ix.accounts[data.accounts.findIndex(a => a.name === name)]?.toBase58();
    return account("position") === position ? [{ name: data.name, account, index }] : [];
  });
}

export function transferAmount(tx: Tx, index: number, from: string, to: string): bigint | null {
  const inner = tx.meta?.innerInstructions?.find(set => set.index === index);
  if (!inner) return null;
  let amount = 0n;
  for (const ix of inner.instructions) {
    if (!("parsed" in ix)) continue;
    const { type, info } = ix.parsed;
    if (info?.source !== from || info.destination !== to) continue;
    const raw = type === "transfer" ? info.amount : type === "transferChecked" ? info.tokenAmount?.amount : null;
    if (typeof raw !== "string" || !/^\d+$/.test(raw)) return null;
    amount += BigInt(raw);
  }
  return amount;
}

export function positionRentRefund(tx: Tx, position: string, wallet: string): number | null {
  if (!positionActions(tx, position).some(a => a.name.startsWith("close_position") && a.account("rent_receiver") === wallet)) return null;
  const i = tx.transaction.message.accountKeys.findIndex(k => k.pubkey.toBase58() === position);
  return i < 0 || tx.meta?.err !== null || tx.meta.postBalances[i] !== 0 ? null : tx.meta.preBalances[i];
}

export function exitNativeFees(rows: Tx[], position: string, mints: string[], reserves: string[], accounts: string[]): number | null {
  let amount = 0n;
  for (const tx of rows) {
    if (tx.meta?.err !== null) return null;
    for (const action of positionActions(tx, position).filter(a => a.name.startsWith("claim_fee"))) {
      for (let i = 0; i < mints.length; i++) {
        const received = transferAmount(tx, action.index, reserves[i], accounts[i]);
        if (received === null || (mints[i] !== SOL_MINT && received > 0n)) return null;
        amount += received;
      }
    }
  }
  return Number(amount);
}

// The exact cost path supports a single SOL-only funding transaction. Reopens,
// pre-close withdrawals and token-funded positions need a separately valued basis.
export function singleSolFunding(tx: Tx, position: string, wallet: string, mints: string[], reserves: string[], accounts: string[]) {
  if (tx.meta?.err !== null || tx.transaction.message.accountKeys[0]?.pubkey.toBase58() !== wallet) return null;
  const idx = tx.transaction.message.accountKeys.findIndex(key => key.pubkey.toBase58() === position);
  if (idx < 0 || tx.meta.preBalances[idx] !== 0 || tx.meta.postBalances[idx] <= 0) return null;
  const actions = positionActions(tx, position);
  if (!actions.some(a => a.name.startsWith("initialize_position") && a.account("owner") === wallet) ||
      actions.some(a => !a.name.startsWith("initialize_position") && !a.name.startsWith("add_liquidity"))) return null;
  let sol = 0n;
  for (const action of actions.filter(a => a.name.startsWith("add_liquidity"))) {
    if (action.account("sender") !== wallet) return null;
    for (let i = 0; i < mints.length; i++) {
      const amount = transferAmount(tx, action.index, accounts[i], reserves[i]);
      if (amount === null || (mints[i] !== SOL_MINT && amount > 0n)) return null;
      sol += amount;
    }
  }
  return sol > 0n ? { lamports: Number(sol), networkFee: tx.meta.fee } : null;
}
