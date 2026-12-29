import { ExitRecord } from "./exit-history";
import type { ActivePosition } from "./position-fetcher";
import { snapshotEstimate } from "./pnl-evidence";
import { validPnl } from "./pnl-freshness";
import { readState, stateFile, writeState } from "./state-file";
import { log } from "./logger";

export interface ManualCloseSnapshot {
  timestamp: string;
  lastValidAt?: string;
  openedAtMs?: number;
  provenance?: string;
  positionAddress: string;
  poolAddress: string;
  tokenXSymbol: string;
  tokenYSymbol: string;
  pnlPercent: number | null;
  pnlSol: number | null;
  peakPnlSol?: number;
  peakPnlPercent?: number;
  peakPnlAt?: string;
  totalFeeEarnedSol: number | null;
  depositValueSol: number | null;
}

const file = stateFile("active-position-snapshots");
const readSnapshots = (source: string) => readState<ManualCloseSnapshot[]>(source, [], data =>
  Array.isArray(data) && data.every(s => s && typeof s.positionAddress === "string"));

export function createManualCloseSnapshot(position: ActivePosition, existing?: ManualCloseSnapshot): ManualCloseSnapshot {
  const pnl = validPnl(position.pnl) ? position.pnl : null;
  const observedAt = pnl?.observedAtMs;
  const validAt = observedAt && observedAt <= Date.now() ? new Date(observedAt).toISOString() : undefined;
  if (existing && (!validAt || Date.parse(validAt) <= Date.parse(existing.lastValidAt ?? existing.timestamp))) return existing;
  const newPeak = pnl && (existing?.peakPnlPercent === undefined || pnl.pnlPercent > existing.peakPnlPercent);
  return {
    timestamp: validAt ?? new Date().toISOString(),
    lastValidAt: validAt,
    provenance: validAt ? pnl?.source : undefined,
    openedAtMs: position.openedAtMs ?? existing?.openedAtMs,
    positionAddress: position.positionPubkey.toBase58(),
    poolAddress: position.poolAddress.toBase58(),
    tokenXSymbol: position.tokenXSymbol,
    tokenYSymbol: position.tokenYSymbol,
    pnlPercent: validAt ? pnl?.pnlPercent ?? null : null,
    pnlSol: validAt ? pnl?.pnlSol ?? null : null,
    peakPnlSol: newPeak && validAt ? pnl.pnlSol : existing?.peakPnlSol,
    peakPnlPercent: newPeak && validAt ? pnl.pnlPercent : existing?.peakPnlPercent,
    peakPnlAt: newPeak && validAt ? validAt : existing?.peakPnlAt,
    totalFeeEarnedSol: validAt ? pnl?.totalFeeEarnedSol ?? null : null,
    depositValueSol: validAt ? pnl?.depositValueSol ?? null : null,
  };
}

export function getManualCloseSnapshots(): ManualCloseSnapshot[] {
  try { return readSnapshots(file); }
  catch (err) {
    log("ERROR", "Active position snapshots unavailable", { error: String(err) });
    return [];
  }
}

export function saveActivePositionSnapshots(positions: ActivePosition[], target = file): void {
  if (!positions.length) return;
  try {
    const byPosition = new Map(readSnapshots(target).map(snapshot => [snapshot.positionAddress, snapshot]));
    for (const position of positions) {
      const address = position.positionPubkey.toBase58();
      byPosition.set(address, createManualCloseSnapshot(position, byPosition.get(address)));
    }
    writeState(target, Array.from(byPosition.values()), true);
  } catch (err) {
    log("ERROR", "Failed to save active position snapshots", { error: String(err) });
  }
}

export function snapshotToManualExitRecord(snapshot: ManualCloseSnapshot): ExitRecord {
  const timestamp = new Date().toISOString();
  return {
    timestamp,
    pnlEstimate: snapshotEstimate(snapshot, timestamp),
    exitSource: "MANUAL",
    closeAttribution: "MANUAL_EXTERNAL",
    triggerType: "MANUAL",
    positionAddress: snapshot.positionAddress,
    poolAddress: snapshot.poolAddress,
    tokenXSymbol: snapshot.tokenXSymbol,
    tokenYSymbol: snapshot.tokenYSymbol,
    receivedX: "N/A",
    receivedY: "N/A",
    pnlPercent: null,
    pnlSol: null,
    peakPnlSol: snapshot.peakPnlSol,
    peakPnlPercent: snapshot.peakPnlPercent,
    peakPnlAt: snapshot.peakPnlAt,
    estimatedFeeSol: snapshot.totalFeeEarnedSol,
    totalFeeEarnedSol: null,
    depositValueSol: snapshot.depositValueSol,
    openedAtMs: snapshot.openedAtMs,
    dryRun: false,
    swapSuccess: null,
    swapReason: "Manual close detected on-chain",
    accounting: "unknown",
  };
}
