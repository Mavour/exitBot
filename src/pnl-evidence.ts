import type { ExitRecord } from "./exit-record";
import type { ManualCloseSnapshot } from "./manual-close-cache";

export const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

export function pnlEvidence(record: ExitRecord): { value: number; estimated: boolean } | null {
  if (record.dryRun) return null;
  if (record.accounting === "reconciled" && !record.estimated && finite(record.pnlSol)) {
    return { value: record.pnlSol, estimated: false };
  }
  // The legacy writer filled missing P&L, deposit, and percent with zeros together.
  const hasZeroEvidence = finite(record.depositValueSol) && record.depositValueSol > 0 && record.pnlPercent === 0;
  const recorded = finite(record.pnlSol) && (record.pnlSol !== 0 || hasZeroEvidence) ? record.pnlSol : null;
  if (record.accounting === "estimate" && recorded !== null) return { value: recorded, estimated: true };
  if (finite(record.pnlEstimate?.sol)) return { value: record.pnlEstimate.sol, estimated: true };
  if (record.accounting === undefined && recorded !== null) return { value: recorded, estimated: true };
  return null;
}

export function snapshotEstimate(snapshot: ManualCloseSnapshot, closedAt: string): ExitRecord["pnlEstimate"] {
  const at = snapshot.lastValidAt ?? snapshot.timestamp;
  if (!finite(snapshot.pnlSol) || !finite(snapshot.depositValueSol) || snapshot.depositValueSol <= 0 ||
      !finite(Date.parse(at)) || !finite(Date.parse(closedAt)) || Date.parse(at) > Date.parse(closedAt)) return undefined;
  return { sol: snapshot.pnlSol, source: "pre_close_snapshot", at };
}

export function normalizePnl(record: ExitRecord, snapshot?: ManualCloseSnapshot): ExitRecord {
  if (record.dryRun || record.accounting === "reconciled" || finite(record.pnlEstimate?.sol) ||
      record.accounting === "estimate" && pnlEvidence(record)) return record;
  const existing = pnlEvidence(record);
  const estimate = existing ? { sol: existing.value, source: "legacy_history" as const } :
    snapshot && snapshot.positionAddress === record.positionAddress && snapshot.poolAddress === record.poolAddress
      ? snapshotEstimate(snapshot, record.timestamp) : undefined;
  return estimate ? { ...record, pnlEstimate: estimate } : record;
}

export function normalizeHistory(rows: ExitRecord[], snapshots: ManualCloseSnapshot[]): ExitRecord[] {
  const byPosition = new Map<string, ManualCloseSnapshot[]>();
  for (const snapshot of snapshots) {
    const snapshotsForPosition = byPosition.get(snapshot.positionAddress) ?? [];
    snapshotsForPosition.push(snapshot);
    byPosition.set(snapshot.positionAddress, snapshotsForPosition);
  }
  return rows.map(record => {
    const latest = byPosition.get(record.positionAddress)?.filter(snapshot =>
      snapshot.poolAddress === record.poolAddress && snapshotEstimate(snapshot, record.timestamp))
      .sort((a, b) => Date.parse(b.lastValidAt ?? b.timestamp) - Date.parse(a.lastValidAt ?? a.timestamp))[0];
    return normalizePnl(record, latest);
  });
}
