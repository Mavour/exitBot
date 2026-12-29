import { constants, copyFileSync, readFileSync } from "node:fs";
import { writeState } from "../src/state-file";
import type { ExitRecord } from "../src/exit-record";

export function replaceHistory(path: string, original: string, rows: ExitRecord[]): string {
  if (readFileSync(path, "utf8") !== original) throw new Error("History changed during migration; history untouched");
  const backup = path + ".before-migration-" + new Date().toISOString().replace(/[:.]/g, "-") + "." + process.pid + ".bak";
  copyFileSync(path, backup, constants.COPYFILE_EXCL);
  writeState(path, rows);
  return backup;
}
