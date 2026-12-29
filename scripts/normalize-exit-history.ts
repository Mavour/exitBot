import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExitRecord } from "../src/exit-record";
import type { ManualCloseSnapshot } from "../src/manual-close-cache";
import { normalizeHistory } from "../src/pnl-evidence";
import { readState } from "../src/state-file";
import { replaceHistory } from "./replace-history";

const [production, mode, ...extra] = process.argv.slice(2);
if (!production || mode && mode !== "--apply" || extra.length) {
  console.error("Usage: node --import tsx scripts/normalize-exit-history.ts <production-dir> [--apply]");
  process.exit(1);
}

try {
  const history = join(production, "logs", "exit-history.json");
  const original = readFileSync(history, "utf8");
  const rows = JSON.parse(original) as ExitRecord[];
  if (!Array.isArray(rows) || rows.some(row => !row || typeof row.positionAddress !== "string" || typeof row.timestamp !== "string")) {
    throw new Error("History format invalid; history untouched");
  }
  const snapshots = readState<ManualCloseSnapshot[]>(join(production, "logs", "active-position-snapshots.json"),
    [], data => Array.isArray(data) && data.every(s => s && typeof s.positionAddress === "string"));
  const normalized = normalizeHistory(rows, snapshots);
  console.log(JSON.stringify({
    preview: mode !== "--apply", totalRows: rows.length,
    annotated: normalized.filter((record, i) => record !== rows[i]).length,
    backup: mode === "--apply" && normalized.some((record, i) => record !== rows[i])
      ? replaceHistory(history, original, normalized) : null,
  }, null, 2));
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
}
