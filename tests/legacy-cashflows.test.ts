import assert from "node:assert/strict";
import test from "node:test";
import { utils } from "@coral-xyz/anchor";
import { IDL, LBCLMM_PROGRAM_IDS } from "@meteora-ag/dlmm";
import { Keypair, PublicKey } from "@solana/web3.js";
import type { ParsedTransactionWithMeta } from "@solana/web3.js";
import { SOL_MINT } from "../src/exit-proceeds";
import { reconcileSolCashflows } from "../scripts/legacy-cashflows";

const [wallet, position, tokenAta, solAta, solReserve, tokenReserve, mint] = Array.from(
  { length: 7 }, () => Keypair.generate().publicKey,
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
