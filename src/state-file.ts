import * as fs from "fs";
import * as path from "path";

export const stateFile = (name: string) => path.resolve(__dirname, "..", "logs", name + ".json");

export function readState<T>(file: string, empty: T, valid: (data: unknown) => boolean): T {
  let raw: string;
  try { raw = fs.readFileSync(file, "utf8"); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return empty;
    throw err;
  }
  const data: unknown = JSON.parse(raw);
  if (!valid(data)) throw new Error("Invalid state file: " + file);
  return data as T;
}

export function writeState(file: string, value: unknown, backup = false): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (backup && fs.existsSync(file)) {
    try { fs.copyFileSync(file, file + ".pre-lp-manager.bak", fs.constants.COPYFILE_EXCL); }
    catch (err) { if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err; }
  }
  const temp = file + "." + process.pid + ".tmp";
  const fd = fs.openSync(temp, "w", 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(value, null, 2));
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  fs.renameSync(temp, file);
}
