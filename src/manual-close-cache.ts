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
  trailingBasis?: {
    depositSol: number;
    withdrawalSol: number;
    shares: Record<string, string>;
    changedAtMs?: number;
    graceAtMs?: number;
  };
}

const file = stateFile("active-position-snapshots");
const readSnapshots = (source: string) => readState<ManualCloseSnapshot[]>(source, [], data =>
  Array.isArray(data) && data.every(s => s && typeof s.positionAddress === "string"));

function trailingObservation(position: ActivePosition): ManualCloseSnapshot["trailingBasis"] {
  const pnl = position.pnl;
  if (!validPnl(pnl) || !position.bins?.length) return undefined;
  return {
    depositSol: pnl.depositValueSol,
    withdrawalSol: pnl.withdrawalValueSol,
    shares: Object.fromEntries(position.bins.filter(bin => BigInt(bin.liquidity) > 0n)
      .map(bin => [bin.id, bin.liquidity])),
  };
}

function liquidityChanges(previous: Record<string, string>, current: Record<string, string>) {
  let added = false;
  let removed = false;
  for (const id of new Set([...Object.keys(previous), ...Object.keys(current)])) {
    const delta = BigInt(current[id] ?? 0) - BigInt(previous[id] ?? 0);
    added ||= delta > 0n;
    removed ||= delta < 0n;
  }
  return { added, removed };
}

export function trailingPeak(position: ActivePosition, snapshot?: ManualCloseSnapshot) {
  if (!position.pnl || !snapshot || snapshot.peakPnlSol === undefined || snapshot.peakPnlPercent === undefined) return null;
  if ((position.pnl.observedAtMs ?? 0) < Date.parse(snapshot.lastValidAt ?? snapshot.timestamp)) return null;
  const basis = snapshot.trailingBasis;
  const sample = trailingObservation(position);
  if (sample && !basis && position.pnl.source !== "meteora_portfolio") return null;
  if (basis) {
    if (!sample || Math.abs(sample.depositSol - basis.depositSol) > 1e-9) return null;
    const { added, removed } = liquidityChanges(basis.shares, sample.shares);
    if (added || removed || position.pnl.source !== "meteora_portfolio" &&
        Math.abs(sample.withdrawalSol - basis.withdrawalSol) > 1e-9) return null;
  }
  return {
    pnlSol: snapshot.peakPnlSol,
    pnlPercent: snapshot.peakPnlPercent,
    timestamp: snapshot.peakPnlAt,
    currentPercent: basis?.changedAtMs ? position.pnl.pnlSol / basis.depositSol * 100 : position.pnl.pnlPercent,
  };
}

export function createManualCloseSnapshot(position: ActivePosition, existing?: ManualCloseSnapshot): ManualCloseSnapshot {
  const pnl = validPnl(position.pnl) ? position.pnl : null;
  const observedAt = pnl?.observedAtMs;
  const validAt = observedAt && observedAt <= Date.now() ? new Date(observedAt).toISOString() : undefined;
  if (existing && (!validAt || Date.parse(validAt) < Date.parse(existing.lastValidAt ?? existing.timestamp))) return existing;
  const sample = trailingObservation(position);
  let basis = existing?.trailingBasis;
  let peakSol = existing?.peakPnlSol;
  let peakPercent = existing?.peakPnlPercent;
  let peakAt = existing?.peakPnlAt;
  let ready = true;
  if (validAt && sample && position.pnl?.source !== "meteora_portfolio") {
    if (!basis) {
      if (existing && (sample.depositSol !== existing.depositValueSol || sample.withdrawalSol > 0)) {
        peakSol = peakPercent = peakAt = undefined;
      }
      basis = sample;
    } else {
      const { added, removed } = liquidityChanges(basis.shares, sample.shares);
      const depositDelta = sample.depositSol - basis.depositSol;
      const withdrawalDelta = sample.withdrawalSol - basis.withdrawalSol;
      // Shares corroborate cashflows. Meteora's SOL totals value the transfers.
      ready = depositDelta >= -1e-9 && withdrawalDelta >= -1e-9 &&
        added === (depositDelta > 1e-9) && removed === (withdrawalDelta > 1e-9);
      if (ready && (added || removed)) {
        const changedAtMs = Date.now();
        const graceAtMs = sample.depositSol > basis.depositSol * 1.05 || removed ? changedAtMs : basis.graceAtMs;
        basis = { ...sample, changedAtMs, graceAtMs };
        if (peakSol !== undefined) peakPercent = peakSol / basis.depositSol * 100;
      }
    }
  } else if (basis) {
    ready = !!existing && !!trailingPeak(position, existing);
  }
  if (ready && validAt && pnl) {
    const percent = basis?.changedAtMs ? pnl.pnlSol / basis.depositSol * 100 : pnl.pnlPercent;
    if (peakPercent === undefined || percent > peakPercent) {
      peakSol = pnl.pnlSol;
      peakPercent = percent;
      peakAt = validAt;
    }
  }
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
    peakPnlSol: peakSol,
    peakPnlPercent: peakPercent,
    peakPnlAt: peakAt,
    trailingBasis: basis,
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

export function saveActivePositionSnapshots(positions: ActivePosition[], target = file): Map<string, ManualCloseSnapshot> {
  try {
    const byPosition = new Map(readSnapshots(target).map(snapshot => [snapshot.positionAddress, snapshot]));
    for (const position of positions) {
      const address = position.positionPubkey.toBase58();
      byPosition.set(address, createManualCloseSnapshot(position, byPosition.get(address)));
    }
    if (positions.length) writeState(target, Array.from(byPosition.values()), true);
    return byPosition;
  } catch (err) {
    log("ERROR", "Failed to save active position snapshots", { error: String(err) });
    return new Map();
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
