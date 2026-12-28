import { ExitRecord } from "./exit-record";
import { log } from "./logger";
import { readState, stateFile, writeState } from "./state-file";
export type { ExitRecord } from "./exit-record";

const HISTORY_FILE = stateFile("exit-history");
const readHistory = (file: string) => readState<ExitRecord[]>(file, [], (data) =>
  Array.isArray(data) && data.every(r => r && typeof r.positionAddress === "string" && typeof r.timestamp === "string"));

export function closeIds(r: ExitRecord): string[] {
  return [
    "position:" + r.positionAddress,
    ...(r.closeId ? ["close:" + r.closeId] : []),
    ...[r.txSig, ...(r.signatures ?? [])].filter(Boolean).map(s => "tx:" + s),
  ];
}

const accountingRank = (r: ExitRecord) =>
  r.accounting === "reconciled" ? 3 : r.accounting === "estimate" ? 2 : r.accounting === "unknown" ? 1 : 0;

export function realExits(history: ExitRecord[], now = Date.now()): ExitRecord[] {
  const seen = new Set<string>();
  return history.filter(r => !r.dryRun && Number.isFinite(Date.parse(r.timestamp)) && Date.parse(r.timestamp) <= now)
    .sort((a, b) => accountingRank(b) - accountingRank(a) || Date.parse(b.timestamp) - Date.parse(a.timestamp))
    .filter(r => {
      const ids = closeIds(r);
      const duplicate = ids.some(id => seen.has(id));
      ids.forEach(id => seen.add(id));
      return !duplicate;
    }).sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
}

export function realizedPnl(record: ExitRecord): number | null {
  return record.accounting === "reconciled" && !record.estimated && Number.isFinite(record.pnlSol) ? record.pnlSol : null;
}

export function saveExitRecord(record: ExitRecord, file = HISTORY_FILE): boolean {
  const history = readHistory(file);
  const ids = closeIds(record);
  const index = history.findIndex(r => r.dryRun === record.dryRun && closeIds(r).some(id => ids.includes(id)));
  if (index >= 0) {
    const previous = history[index];
    if (!record.receiptSent && accountingRank(previous) >= accountingRank(record)) return false;
    history[index] = { ...record, receiptSent: previous.receiptSent || record.receiptSent };
  } else history.push(record);
  writeState(file, history, true);
  return true;
}

export function getExitHistory(): ExitRecord[] {
  try { return readHistory(HISTORY_FILE); }
  catch (err) {
    log("ERROR", "Exit history unavailable", { error: String(err) });
    return [];
  }
}

export function hasExitRecord(positionAddress: string): boolean {
  return getExitHistory().some(r => !r.dryRun && r.positionAddress === positionAddress);
}
