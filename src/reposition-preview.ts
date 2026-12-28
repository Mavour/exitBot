import { autoFillYByStrategy, getPriceOfBinByBinId, StrategyType } from "@meteora-ag/dlmm";
import { BN } from "@coral-xyz/anchor";
import type { ActivePosition } from "./position-fetcher";
import { readState, stateFile, writeState } from "./state-file";

export type Shape = "SPOT" | "CURVE" | "BID-ASK";
export interface RepositionSettings {
  enabled: boolean;
  threshold: number;
  maxCostSol: number;
  maxSlippageBps: number;
  cooldownMinutes: number;
  strategy: Shape | null;
  lastPreviewAt?: number;
}

const file = stateFile("reposition-preview");
const settings = () => readState<Record<string, RepositionSettings>>(file, {}, data =>
  data !== null && typeof data === "object" && !Array.isArray(data));

export function getReposition(address: string, slippageBps: number): RepositionSettings {
  return settings()[address] ?? {
    enabled: false, threshold: 10, maxCostSol: 0.05, maxSlippageBps: slippageBps,
    cooldownMinutes: 60, strategy: null,
  };
}

export function saveReposition(address: string, prefs: RepositionSettings): void {
  writeState(file, { ...settings(), [address]: prefs });
}

export function parseReposition(input: string, previous: RepositionSettings): RepositionSettings | null {
  const [threshold, cost, slippage, cooldown, strategy, extra] = input.trim().toUpperCase().split(/\s+/);
  if (extra || !strategy || !["SPOT", "CURVE", "BID-ASK"].includes(strategy)) return null;
  const [t, c, s, m] = [threshold, cost, slippage, cooldown].map(Number);
  if (![t, c, s, m].every(Number.isFinite) || t <= 0 || t > 1000 || c <= 0 || c > 10 ||
      !Number.isInteger(s) || s < 0 || s > 10000 || !Number.isInteger(m) || m < 1 || m > 10080) return null;
  return { ...previous, threshold: t, maxCostSol: c, maxSlippageBps: s, cooldownMinutes: m, strategy: strategy as Shape };
}

export function repositionPlan(position: ActivePosition, prefs: RepositionSettings, now = Date.now()) {
  const { activeBinId: active, binRange, dlmmPool, binObservedAtMs } = position;
  const { fromBinId: low, toBinId: high } = binRange;
  if (active === null || !binObservedAtMs || now < binObservedAtMs || now - binObservedAtMs > 120_000) return null;
  const ratio = getPriceOfBinByBinId(active - high, dlmmPool.lbPair.binStep).toNumber();
  if (!Number.isFinite(ratio)) return null;
  const above = Math.max(0, (ratio - 1) * 100);
  const lower = active - Math.floor((high - low) / 2);
  return {
    above, thresholdMet: above >= prefs.threshold,
    fromBinId: lower, toBinId: lower + high - low, bins: high - low + 1,
    cooldown: Math.max(0, (prefs.lastPreviewAt ?? 0) + prefs.cooldownMinutes * 60_000 - now),
  };
}

export async function estimateReopen(position: ActivePosition, prefs: RepositionSettings, plan: NonNullable<ReturnType<typeof repositionPlan>>) {
  if (!prefs.strategy) return null;
  const shape = { SPOT: StrategyType.Spot, CURVE: StrategyType.Curve, "BID-ASK": StrategyType.BidAsk };
  const quote = await position.dlmmPool.quoteCreatePosition({ strategy: {
    minBinId: plan.fromBinId, maxBinId: plan.toBinId, strategyType: shape[prefs.strategy],
  } });
  const x = new BN(position.totalXAmount).add(new BN(position.unclaimedFeesX));
  const y = new BN(position.totalYAmount).add(new BN(position.unclaimedFeesY));
  const bin = await position.dlmmPool.getActiveBin();
  const current = position.activeBinId;
  const neededY = current === bin.binId && !x.isZero() && plan.bins > 1 ? autoFillYByStrategy(
    current, position.dlmmPool.lbPair.binStep, x, bin.xAmount, bin.yAmount,
    plan.fromBinId, plan.toBinId, shape[prefs.strategy],
  ) : null;
  return {
    availableX: BigInt(x.toString()),
    availableY: BigInt(y.toString()),
    neededY: neededY ? BigInt(neededY.toString()) : null,
    rentSol: quote.positionCost + quote.positionReallocCost + quote.bitmapExtensionCost + quote.binArrayCost,
    transactions: quote.transactionCount,
  };
}
