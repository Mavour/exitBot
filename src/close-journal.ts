import { utils } from "@coral-xyz/anchor";
import type { PublicKey, TransactionSignature, VersionedTransaction } from "@solana/web3.js";
import { readState, stateFile, writeState } from "./state-file";
import type { ExitRecord } from "./exit-record";

export interface ExitStep {
  template: string;
  submitted?: { signature: TransactionSignature; lastValidBlockHeight: number; blockhash?: string; bytes?: string };
  confirmed?: boolean;
  attempts?: number;
  failures?: string[];
}

export interface PendingExit {
  wallet: string;
  record: ExitRecord;
  mints: [string, string];
  symbols: [string, string];
  decimals: [number, number];
  accounts: [string, string];
  reserves: [string, string];
  steps: ExitStep[];
  swapStarted?: boolean;
  swapSignature?: string;
  swapSubmittedAt?: number;
  complete?: boolean;
  swapQuote?: string;
  swapFailures?: string[];
  swapRetryAt?: number;
  retryAfter?: number;
  positionClosed?: boolean;
  priorCashflowsSol: number | null;
}

const file = stateFile("pending-exits");
export function pendingExits(target = file): PendingExit[] {
  return readState<PendingExit[]>(target, [], data => Array.isArray(data) &&
    data.every(x => x && typeof x.wallet === "string" && x.record?.positionAddress && Array.isArray(x.steps)));
}

export function updatePending(exit: PendingExit, remove = false, target = file): void {
  const entries = pendingExits(target).filter(e => e.record.positionAddress !== exit.record.positionAddress);
  if (!remove) entries.push(exit);
  writeState(target, entries);
}

export function transactionSignature(tx: VersionedTransaction): string {
  return utils.bytes.bs58.encode(tx.signatures[0]);
}

export function isClosedAccount(account: { owner: PublicKey; data?: Buffer } | null): boolean {
  return account === null || (account.owner.toBase58() === "11111111111111111111111111111111" && account.data?.length === 0);
}

export function signatureState(
  status: { err: unknown; confirmationStatus?: string } | null,
  finalizedHeight: number,
  lastValidHeight: number,
  finality = "confirmed"
): "confirmed" | "failed" | "unknown" | "expired" {
  if (!status) return finalizedHeight > lastValidHeight ? "expired" : "unknown";
  if (status.confirmationStatus !== "finalized" &&
      !(finality === "confirmed" && status.confirmationStatus === "confirmed")) return "unknown";
  if (status.err !== null && status.confirmationStatus !== "finalized") return "unknown";
  return status.err === null ? "confirmed" : "failed";
}
