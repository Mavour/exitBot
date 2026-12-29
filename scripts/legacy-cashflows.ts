import { LBCLMM_PROGRAM_IDS, MEMO_PROGRAM_ID } from "@meteora-ag/dlmm";
import { ASSOCIATED_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { ComputeBudgetProgram, SystemProgram } from "@solana/web3.js";
import type { ParsedTransactionWithMeta } from "@solana/web3.js";
import { positionActions, transferAmount } from "../src/exit-accounting";
import { SOL_MINT } from "../src/exit-proceeds";

type Tx = ParsedTransactionWithMeta;
const dlmm = LBCLMM_PROGRAM_IDS["mainnet-beta"];
const supportingPrograms = new Set([
  SystemProgram.programId, ComputeBudgetProgram.programId, TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID, MEMO_PROGRAM_ID,
].map(key => key.toBase58()));

export function reconcileSolCashflows(
  transactions: Tx[], position: string, wallet: string,
  mints: string[], reserves: string[], accounts: string[],
) {
  const sol = mints.indexOf(SOL_MINT);
  if (sol < 0) return { status: "needs_non_sol_valuation" } as const;
  const nonSol = 1 - sol;
  let deposits = 0n;
  let proceeds = 0n;
  let closeProceeds = 0n;
  let lpFees = 0n;
  let networkFee = 0n;
  let accountFunding = 0n;
  let initialized = false;
  const unresolved = { status: "other_cost_or_cashflow_unresolved" } as const;

  for (const tx of transactions) {
    const meta = tx.meta;
    if (!meta || tx.transaction.message.accountKeys[0]?.pubkey.toBase58() !== wallet) return unresolved;
    const actions = positionActions(tx, position);
    const direct = tx.transaction.message.instructions.map(ix => ix.programId.toBase58());
    if (!actions.length || direct.filter(program => program === dlmm).length !== actions.length ||
        direct.some(program => program !== dlmm && !supportingPrograms.has(program))) {
      return { status: "unrecognized_position_instructions" } as const;
    }
    const positionIndex = tx.transaction.message.accountKeys.findIndex(key => key.pubkey.toBase58() === position);
    if (positionIndex < 0) return unresolved;
    if (meta.err !== null) {
      const feeOnly = meta.preBalances.length === meta.postBalances.length &&
        meta.preBalances.every((pre, i) => pre - meta.postBalances[i] === (i === 0 ? meta.fee : 0));
      if (!feeOnly) return { status: "failed_transaction_fee_unverified" } as const;
      networkFee += BigInt(meta.fee);
      continue;
    }
    if (!meta.preTokenBalances || !meta.postTokenBalances) return unresolved;
    if (!initialized) {
      initialized = meta.preBalances[positionIndex] === 0 && meta.postBalances[positionIndex] > 0 &&
        actions.some(action => action.name.startsWith("initialize_position") && action.account("owner") === wallet);
      if (!initialized) return { status: "funding_not_proven" } as const;
    } else if (actions.some(action => action.name.startsWith("initialize_position"))) return unresolved;

    let input = 0n;
    let output = 0n;
    for (const action of actions) {
      const add = action.name.startsWith("add_liquidity");
      const claim = action.name.startsWith("claim_fee");
      const remove = action.name.startsWith("remove_liquidity");
      if (!add && !claim && !remove) {
        if (action.name.startsWith("initialize_position") || action.name.startsWith("close_position")) continue;
        return { status: "unrecognized_position_instructions" } as const;
      }
      if (action.account("sender") !== wallet) return unresolved;
      const signedAmount = (i: number) => add
        ? transferAmount(tx, action.index, accounts[i], reserves[i])
        : transferAmount(tx, action.index, reserves[i], accounts[i]);
      const amount = signedAmount(sol);
      const other = signedAmount(nonSol);
      if (amount === null || other === null) return { status: "incomplete_proceeds_metadata" } as const;
      if (other > 0n) return {
        status: "needs_token_or_swap_reconciliation", tokenRaw: other.toString(), tokenDirection: add ? "in" : "out",
      } as const;
      if (add) input += amount;
      else output += amount;
      if (claim) lpFees += amount;
    }

    const ownerAccounts = new Map([...meta.preTokenBalances, ...meta.postTokenBalances]
      .filter(token => token.owner === wallet).map(token => [token.accountIndex, token.mint]));
    if (ownerAccounts.has(0) || ownerAccounts.has(positionIndex)) return unresolved;
    const deltaFor = (i: number) => BigInt(meta.postBalances[i]) - BigInt(meta.preBalances[i]);
    let ownedDelta = deltaFor(0) + deltaFor(positionIndex);
    let splFunding = 0n;
    for (const [i, mint] of ownerAccounts) {
      const pre = meta.preTokenBalances.find(token => token.accountIndex === i);
      const post = meta.postTokenBalances.find(token => token.accountIndex === i);
      if (pre && (pre.owner !== wallet || pre.mint !== mint) ||
          post && (post.owner !== wallet || post.mint !== mint)) return unresolved;
      if (mint !== SOL_MINT) {
        if ((pre?.uiTokenAmount.amount ?? "0") !== (post?.uiTokenAmount.amount ?? "0")) return unresolved;
        splFunding += deltaFor(i);
      }
      ownedDelta += deltaFor(i);
    }
    const unexplained = ownedDelta + BigInt(meta.fee) - (output - input);
    if (unexplained !== 0n) return { ...unresolved, unexplainedLamports: unexplained.toString() };
    deposits += input;
    proceeds += output;
    closeProceeds = output;
    networkFee += BigInt(meta.fee);
    accountFunding += splFunding;
  }

  if (!initialized || deposits <= 0n) return { status: "funding_not_proven" } as const;
  return { status: "reconciled_sol", deposits, proceeds, closeProceeds, lpFees, networkFee, accountFunding } as const;
}
