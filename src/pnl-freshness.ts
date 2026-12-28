export interface PNLData {
  depositValueSol: number;
  currentValueSol: number;
  totalFeeEarnedSol: number;
  withdrawalValueSol: number;
  pnlSol: number;
  pnlPercent: number;
  source?: "meteora_position_api" | "meteora_position_formula" | "meteora_portfolio";
  observedAtMs?: number;
  priorCashflowsSol?: number;
}

export function validPnl(pnl: PNLData | null): pnl is PNLData {
  return !!pnl && pnl.depositValueSol > 0 && [
    pnl.depositValueSol, pnl.currentValueSol, pnl.totalFeeEarnedSol, pnl.withdrawalValueSol,
  ].every(value => Number.isFinite(value) && value >= 0) &&
    Number.isFinite(pnl.pnlSol) && Number.isFinite(pnl.pnlPercent);
}

export function freshPnl(pnl: PNLData | null, now: number, maxAgeMs: number): boolean {
  if (!validPnl(pnl) || !pnl.observedAtMs) return false;
  const age = now - pnl.observedAtMs;
  return age >= 0 && age <= maxAgeMs;
}

export const pnlMaxAgeMs = (pollIntervalMs: number) => Math.max(30_000, pollIntervalMs * 2);
