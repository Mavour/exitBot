import dotenv from "dotenv";
dotenv.config();

import { CONFIG } from "./config";
import { wallet } from "./wallet";
import { startMonitor } from "./monitor";
import { initTelegram, setupBotCommands } from "./telegram";
import { log, logError } from "./logger";

import { getTrackedPositions } from "./tracked-state";
import { getExitHistory } from "./exit-history";
import { getMonitorHealth } from "./api-health";
import { createSolUsdPriceFeed } from "./status-price";
import { buildExitBotSnapshot, readStatusApiOptions, startStatusApi } from "./status-api";

async function startDashboardApi(): Promise<void> {
  const options = readStatusApiOptions();
  if (!options.enabled) return;
  const prices = createSolUsdPriceFeed();
  try {
    const server = await startStatusApi(options, () => buildExitBotSnapshot({
      config: CONFIG,
      tracked: getTrackedPositions(),
      history: getExitHistory(),
      health: getMonitorHealth(),
      price: prices.get(),
      dayTimeZone: options.dayTimeZone,
    }));
    prices.start();
    server.on("error", (err) => logError("Status API server error", err));
    const stop = () => { prices.stop(); server.close(); };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    log("INFO", "Read-only status API listening", { host: options.host, port: options.port });
  } catch (err) {
    prices.stop();
    logError("Status API failed to start; bot monitor continues", err);
  }
}

function printBanner(): void {
  const pubkey = wallet.publicKey.toBase58();
  const truncated = pubkey.slice(0, 8) + "..." + pubkey.slice(-4);
  const mode = CONFIG.dryRun ? "[DRY RUN]" : "[LIVE]";

  console.log("╔════════════════════════════════════╗");
  console.log("║     DLMM EXIT AGENT v2.0.0        ║");
  console.log(`║  Wallet: ${truncated.padEnd(21)}║`);
  console.log(`║  Mode: ${mode.padEnd(24)}║`);
  console.log("╚════════════════════════════════════╝");
}

async function main(): Promise<void> {
  printBanner();

  log("INFO", "Agent starting", {
    mode: CONFIG.dryRun ? "DRY RUN" : "LIVE",
    pollIntervalMs: CONFIG.pollIntervalMs,
    rsiPeriod: CONFIG.rsiPeriod,
    rsiThreshold: CONFIG.rsiThreshold,
    bbPeriod: CONFIG.bbPeriod,
    bbStdDev: CONFIG.bbStdDev,
  });

  await startDashboardApi();
  initTelegram();
  await setupBotCommands();
  await startMonitor();
}

// Handle uncaught exceptions gracefully
process.on("uncaughtException", (err) => {
  logError("Uncaught exception", err);
});

process.on("unhandledRejection", (reason) => {
  logError("Unhandled rejection", reason);
});

main().catch((err) => {
  logError("Fatal error in main", err);
  process.exit(1);
});
