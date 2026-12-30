import { ExitRecord } from "./exit-record";
import { pnlEvidence } from "./pnl-evidence";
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

const accountingRank = (r: ExitRecord) => {
  const evidence = pnlEvidence(r);
  if (evidence) return evidence.estimated ? (r.accounting === "estimate" ? 3 : 2) : 4;
  return r.accounting === "unknown" ? 1 : 0;
};

export function realExits(history: ExitRecord[], now = Date.now()): ExitRecord[] {
  const groups = new Map<string, string>();
  function root(id: string): string {
    const parent = groups.get(id);
    if (!parent) return id;
    const result = root(parent);
    groups.set(id, result);
    return result;
  }
  const rows = history.filter(r => !r.dryRun && Number.isFinite(Date.parse(r.timestamp)) && Date.parse(r.timestamp) <= now);
  for (const r of rows) {
    const [head, ...ids] = closeIds(r);
    for (const id of ids) {
      const other = root(id);
      const first = root(head);
      if (other !== first) groups.set(other, first);
    }
  }
  const best = new Map<string, ExitRecord>();
  for (const r of rows) {
    const key = root(closeIds(r)[0]);
    const previous = best.get(key);
    if (!previous || accountingRank(r) > accountingRank(previous) ||
        accountingRank(r) === accountingRank(previous) && Date.parse(r.timestamp) > Date.parse(previous.timestamp)) best.set(key, r);
  }
  return [...best.values()].sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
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
    const rank = accountingRank(record) - accountingRank(previous);
    const completed = previous.reconciling && record.reconciling === false;
    const attributed = previous.reconciling && record.txSig && !previous.txSig;
    if (rank > 0 || rank === 0 && (completed || attributed)) {
      history[index] = { ...record, receiptSent: previous.receiptSent || record.receiptSent };
    } else if (record.receiptSent && !previous.receiptSent) {
      history[index] = { ...previous, receiptSent: true };
    } else return false;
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
