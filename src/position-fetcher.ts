import {
  PublicKey,
} from "@solana/web3.js";
import DLMM from "@meteora-ag/dlmm";
import { log, logError } from "./logger";
import { withRpcFallback } from "./rpc-manager";

import { PNLData, freshPnl, pnlMaxAgeMs, validPnl } from "./pnl-freshness";
export type { PNLData } from "./pnl-freshness";

export interface ActivePosition {
  poolAddress: PublicKey;
  positionPubkey: PublicKey;
  dlmmPool: DLMM;
  baseTokenMint: string;
  quoteTokenMint: string;
  tokenMint: string;
  tokenXSymbol: string;
  tokenYSymbol: string;
  isOORRight: boolean;
  isOORLeft: boolean;
  isInRange: boolean;
  totalXAmount: string;
  totalYAmount: string;
  unclaimedFeesX: string;
  unclaimedFeesY: string;
  binRange: { fromBinId: number; toBinId: number };
  activeBinId: number | null;
  pnl: PNLData | null;
  openedAtMs?: number;
  activePrice?: number;
  binObservedAtMs?: number;
  bins?: { id: number; liquidity: string }[];
  displayPnl?: PNLData | null;
}

import { CONFIG } from "./config";
import { markPositionRefresh } from "./api-health";

const SOL_MINT = "So11111111111111111111111111111111111111112";
const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

let tokenSymbolCache: Record<string, string> | null = null;

async function getTokenSymbol(mint: string): Promise<string> {
  if (mint === SOL_MINT) return "SOL";
  if (mint === USDC_MINT) return "USDC";

  if (!tokenSymbolCache) {
    try {
      const res = await fetch("https://token.jup.ag/all", {
        signal: AbortSignal.timeout(10000),
      });
      const data = (await res.json()) as Array<{ address: string; symbol: string }>;
      tokenSymbolCache = {};
      for (const t of data) {
        tokenSymbolCache[t.address] = t.symbol;
      }
    } catch {
      return mint.slice(0, 6) + "...";
    }
  }

  return tokenSymbolCache[mint] || mint.slice(0, 6) + "...";
}

async function resolveTokenSymbol(
  mint: string,
  apiSymbol: unknown
): Promise<string> {
  if (typeof apiSymbol === "string") {
    const trimmed = apiSymbol.trim();
    const looksLikeMint = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(trimmed);
    if (trimmed && !looksLikeMint) return trimmed;
  }
  return getTokenSymbol(mint);
}

function parsePortfolioPoolPNL(
  poolData: Record<string, unknown>, observedAtMs: number
): PNLData | null {
  try {
    const pnlSolStr = (poolData as any).pnlSol;
    const pnlPctStr = (poolData as any).pnlSolPctChange;
    const feeStr = (poolData as any).unclaimedFeesSol;
    const depositStr = (poolData as any).totalDepositSol;
    const balanceStr = (poolData as any).balancesSol;

    if ([pnlSolStr, pnlPctStr, feeStr, depositStr, balanceStr].some(v => firstFiniteNumber(v) === null)) return null;

    const pnlSol = Number(pnlSolStr);
    const pnlPercent = pnlPctStr != null ? Number(pnlPctStr) : 0;
    const totalFeeEarnedSol = feeStr != null ? Number(feeStr) : 0;
    const depositValueSol = depositStr != null ? Number(depositStr) : 0;
    const currentValueSol = balanceStr != null ? Number(balanceStr) : 0;

    const pnl = { depositValueSol, currentValueSol, totalFeeEarnedSol, withdrawalValueSol: 0, pnlSol, pnlPercent, source: "meteora_portfolio" as const, observedAtMs };
    return validPnl(pnl) ? pnl : null;
  } catch {
    return null;
  }
}

function firstFiniteNumber(...values: unknown[]): number | null {
  for (const value of values) {
    const parsed = typeof value === "number" || typeof value === "string" && value.trim() ? Number(value) : NaN;
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function readPath(data: any, path: string): unknown {
  return path.split(".").reduce((current, key) => current?.[key], data);
}

async function fetchPositionPnlRows(
  poolAddress: string,
  walletAddress: string,
  addresses: string[],
  maxAgeMs: number
): Promise<Map<string, Record<string, any>>> {
  const url = `https://dlmm.datapi.meteora.ag/positions/${poolAddress}/pnl?user=${walletAddress}&status=open&pageSize=100&page=1`;
  const byPosition = new Map<string, Record<string, any>>();
  for (let attempt = 0; attempt < 2; attempt++) {
    const requestedAt = Date.now();
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(10000), headers: { "Cache-Control": "no-cache" } });
      if (!res.ok) {
        log("WARN", "Meteora position PNL API returned non-OK", { poolAddress, status: res.status });
        continue;
      }
      const data = await res.json() as any;
      const rows = data?.positions ?? data?.data;
      if (!Array.isArray(rows)) continue;
      const queriedAt = requestedAt - Math.max(0, Number(res.headers.get("age") ?? 0)) * 1000;
      for (const row of rows) {
        if (!row || typeof row !== "object") continue;
        const address = row.positionAddress ?? row.address ?? row.position;
        if (!addresses.includes(address)) continue;
        const updated = row.pnlUpdatedAt ?? row.updatedAt;
        const suppliedAt = typeof updated === "number" ? (updated < 1e12 ? updated * 1000 : updated) : Date.parse(updated);
        const observedAtMs = updated == null ? queriedAt : suppliedAt <= Date.now() ? Math.min(queriedAt, suppliedAt) : NaN;
        const item = { ...row, observedAtMs };
        const prior = byPosition.get(address);
        if (!prior || validPnl(parsePositionRowPNL(item)) && observedAtMs >= (prior.observedAtMs || 0)) byPosition.set(address, item);
      }
      if (addresses.every(address => freshPnl(parsePositionRowPNL(byPosition.get(address)), Date.now(), maxAgeMs))) break;
    } catch (err) {
      log("WARN", "Failed to fetch Meteora position PNL rows", { poolAddress, error: String(err) });
    }
  }
  return byPosition;
}

export function parsePositionRowPNL(row: Record<string, any> | undefined): PNLData | null {
  if (!row) return null;

  const balance = firstFiniteNumber(readPath(row, "unrealizedPnl.balancesSol"));
  const withdrawals = firstFiniteNumber(readPath(row, "allTimeWithdrawals.total.sol"));
  const claimed = firstFiniteNumber(readPath(row, "allTimeFees.total.sol"));
  const deposit = firstFiniteNumber(readPath(row, "allTimeDeposits.total.sol"));
  if (balance === null || withdrawals === null || claimed === null || deposit === null || deposit <= 0) return null;
  const feeFields = ["unclaimedFeeTokenX", "unclaimedFeeTokenY", "unclaimedRewardTokenX", "unclaimedRewardTokenY"];
  const fees = feeFields.map(key => firstFiniteNumber(readPath(row, "unrealizedPnl." + key + ".amountSol")));
  const unclaimed = fees.reduce<number>((sum, fee) => sum + (fee ?? 0), 0);
  const apiPnlSol = firstFiniteNumber(row.pnlSol);
  if (apiPnlSol === null && fees.slice(0, 2).some(fee => fee === null)) return null;
  const pnlSol = apiPnlSol ?? balance + withdrawals + claimed + unclaimed - deposit;
  const pnl = {
    depositValueSol: deposit, currentValueSol: balance, totalFeeEarnedSol: claimed + unclaimed,
    withdrawalValueSol: withdrawals, priorCashflowsSol: withdrawals + claimed,
    pnlSol, pnlPercent: firstFiniteNumber(row.pnlSolPctChange, row.pnlPctChange, row.pnlPct) ?? pnlSol / deposit * 100,
    source: apiPnlSol !== null ? "meteora_position_api" as const : "meteora_position_formula" as const,
    observedAtMs: Number(row.observedAtMs),
  };
  return validPnl(pnl) ? pnl : null;
}

function parsePositionOpenedAtMs(row: Record<string, any> | undefined): number | undefined {
  const createdAt = firstFiniteNumber(row?.createdAt);
  if (createdAt === null) return undefined;
  return createdAt > 1_000_000_000_000 ? createdAt : createdAt * 1000;
}

function selectPNL({
  positionAddress,
  positionRowPNL,
  portfolioPNL,
  poolPositionCount,
}: {
  positionAddress: string;
  positionRowPNL: PNLData | null;
  portfolioPNL: PNLData | null;
  poolPositionCount: number;
}): PNLData | null {
  if (positionRowPNL && portfolioPNL) {
    const solDiff = Math.abs(positionRowPNL.pnlSol - portfolioPNL.pnlSol);
    const pctDiff = Math.abs(positionRowPNL.pnlPercent - portfolioPNL.pnlPercent);
    if (solDiff > 0.0005 || pctDiff > 0.25) {
      log("WARN", "Meteora position PNL differs from portfolio PNL; using position PNL", {
        positionAddress,
        positionSource: positionRowPNL.source,
        positionPnlSol: positionRowPNL.pnlSol,
        positionPnlPercent: positionRowPNL.pnlPercent,
        portfolioPnlSol: portfolioPNL.pnlSol,
        portfolioPnlPercent: portfolioPNL.pnlPercent,
        solDiff,
        pctDiff,
      });
    }
  }

  const now = Date.now();
  const maxAge = pnlMaxAgeMs(CONFIG.pollIntervalMs);
  if (freshPnl(positionRowPNL, now, maxAge)) return positionRowPNL;
  if (poolPositionCount === 1 && freshPnl(portfolioPNL, now, maxAge)) return portfolioPNL;

  if (portfolioPNL) {
    log("WARN", "Position PNL unavailable; not using aggregated portfolio PNL for multi-position pool", {
      positionAddress,
      poolPositionCount,
      portfolioPnlSol: portfolioPNL.pnlSol,
      portfolioPnlPercent: portfolioPNL.pnlPercent,
    });
  }

  return null;
}

export async function fetchAllActivePositions(
  wallet: PublicKey
): Promise<ActivePosition[]> {
  const walletAddress = wallet.toBase58();
  const url = `https://dlmm.datapi.meteora.ag/portfolio/open?user=${walletAddress}`;

  log("INFO", "Fetching positions from Meteora Data API", { url });

  const requestedAt = Date.now();
  let response: Response;
  try {
    response = await fetch(url, {
      headers: { "Cache-Control": "no-cache" }, signal: AbortSignal.timeout(15000),
    });
  } catch (err) {
    markPositionRefresh(false);
    logError("Failed to fetch positions from Meteora Data API", err);
    throw new Error("Meteora portfolio data unavailable");
  }

  if (!response.ok) {
    markPositionRefresh(false);
    log("ERROR", `Meteora Data API returned ${response.status}`);
    throw new Error("Meteora portfolio data unavailable");
  }

  let data: any;
  try {
    data = await response.json();
  } catch (err) {
    markPositionRefresh(false);
    logError("Failed to parse Meteora Data API response", err);
    throw new Error("Meteora portfolio data unavailable");
  }

  if (!Array.isArray(data?.pools)) {
    markPositionRefresh(false);
    throw new Error("Meteora portfolio data unavailable");
  }
  if (data.pools.length === 0) {
    markPositionRefresh(true);
    log("INFO", "No open positions found in wallet");
    return [];
  }

  log("INFO", `Found ${data.totalPositions} positions across ${data.pools.length} pools`);

  const positions: ActivePosition[] = [];
  let partial = false;

  for (const pool of data.pools) {
    if (!pool.listPositions || pool.listPositions.length === 0) continue;

    const poolPubkey = new PublicKey(pool.poolAddress);

    let poolContext: {
      dlmmPool: DLMM;
      positionsByUser: Awaited<ReturnType<DLMM["getPositionsByUserAndLbPair"]>>;
      activeBin: Awaited<ReturnType<DLMM["getActiveBin"]>> | null;
    };
    try {
      poolContext = await withRpcFallback(async (conn) => {
        const dlmmPool = await DLMM.create(conn, poolPubkey, {
          cluster: "mainnet-beta",
        });
        const positionsByUser = await dlmmPool.getPositionsByUserAndLbPair(wallet);
        let activeBin: Awaited<ReturnType<DLMM["getActiveBin"]>> | null = null;

        try {
          activeBin = await dlmmPool.getActiveBin();
        } catch (err) {
          log("WARN", `Failed to get active bin for pool ${pool.poolAddress.slice(0, 8)}: ${err instanceof Error ? err.message : String(err)}`);
        }

        return { dlmmPool, positionsByUser, activeBin };
      });
    } catch (err) {
      partial = true;
      logError(`Failed to fetch positions for pool ${pool.poolAddress}`, err);
      continue;
    }

    const { dlmmPool, positionsByUser, activeBin } = poolContext;
    const binObservedAtMs = Date.now();
    let activeBinId: number | null = null;
    if (activeBin !== null) {
      activeBinId = activeBin.binId;
    }

    const positionPnlRows = await fetchPositionPnlRows(pool.poolAddress, walletAddress, pool.listPositions, pnlMaxAgeMs(CONFIG.pollIntervalMs));
    const baseSymbol = await resolveTokenSymbol(pool.tokenXMint, pool.tokenX);
    const quoteSymbol = await resolveTokenSymbol(pool.tokenYMint, pool.tokenY);
    const poolPrice = Number(pool.poolPrice);
    const poolPositionCount = Math.max(pool.listPositions.length, positionsByUser.userPositions.length);

    for (const posAddrStr of pool.listPositions) {
      const posPubkey = new PublicKey(posAddrStr);

      const posData = positionsByUser.userPositions.find(
        (up) => up.publicKey.toBase58() === posAddrStr
      );

      if (!posData) {
        partial = true;
        log("WARN", `Position ${posAddrStr} not found on-chain, skipping`);
        continue;
      }

      const posInfo = posData.positionData;

      if (posInfo.totalXAmount === "0" && posInfo.totalYAmount === "0") {
        log("INFO", `Skipping empty position ${posAddrStr}`);
        continue;
      }

      // OOR detection — SDK bin comparison is primary (most reliable)
      const lowerBinId = posInfo.lowerBinId;
      const upperBinId = posInfo.upperBinId;
      const binOOR = activeBinId !== null
        ? (activeBinId < lowerBinId || activeBinId > upperBinId)
        : null;

      const apiOOR = pool.outOfRange === true ||
        (Array.isArray(pool.positionsOutOfRange) && pool.positionsOutOfRange.includes(posAddrStr));

      const isOutOfRange = binOOR === true || (binOOR === null && apiOOR);

      let isOORRight = false;
      let isOORLeft = false;
      let isInRange = true;

      if (isOutOfRange) {
        isInRange = false;
        if (activeBinId !== null && activeBinId > upperBinId) {
          isOORRight = true;
        } else if (activeBinId !== null && activeBinId < lowerBinId) {
          isOORLeft = true;
        } else {
          const posAny = posData as any;
          const lowerBinPrice = Number(posAny.lowerBinArray?.bins?.[0]?.price ?? 0);
          const upperBinPrice = Number(posAny.upperBinArray?.bins?.slice(-1)?.[0]?.price ?? 0);
          if (lowerBinPrice > 0 && upperBinPrice > 0 && Number.isFinite(poolPrice)) {
            const midPrice = (lowerBinPrice + upperBinPrice) / 2;
            if (poolPrice > midPrice) isOORRight = true;
            else isOORLeft = true;
          }
        }
      }

      log("INFO", "OOR status", {
        positionAddress: posAddrStr,
        isInRange,
        isOORLeft,
        isOORRight,
        poolPrice,
        activeBinId,
        fromBinId: posInfo.lowerBinId,
        toBinId: posInfo.upperBinId,
        binOOR,
        apiOOR,
      });

      const positionPnlRow = positionPnlRows.get(posAddrStr);
      const positionRowPNL = parsePositionRowPNL(positionPnlRow);
      const portfolioPNL = parsePortfolioPoolPNL(pool, requestedAt - Number(response.headers.get("age") ?? 0) * 1000);
      const selected = selectPNL({
        positionAddress: posAddrStr,
        positionRowPNL,
        portfolioPNL,
        poolPositionCount,
      });

      positions.push({
        poolAddress: poolPubkey,
        positionPubkey: posPubkey,
        dlmmPool,
        baseTokenMint: pool.tokenXMint,
        quoteTokenMint: pool.tokenYMint,
        tokenMint: pool.tokenXMint,
        tokenXSymbol: baseSymbol,
        tokenYSymbol: quoteSymbol,
        isOORRight,
        isOORLeft,
        isInRange,
        totalXAmount: posInfo.totalXAmount,
        totalYAmount: posInfo.totalYAmount,
        unclaimedFeesX: posInfo.feeX.toString(),
        unclaimedFeesY: posInfo.feeY.toString(),
        binRange: {
          fromBinId: posInfo.lowerBinId,
          toBinId: posInfo.upperBinId,
        },
        activeBinId,
        activePrice: activeBin ? Number(activeBin.pricePerToken) : undefined,
        binObservedAtMs,
        bins: posInfo.positionBinData.map(bin => ({ id: bin.binId, liquidity: bin.positionLiquidity })),
        pnl: selected,
        displayPnl: selected ?? positionRowPNL ?? (poolPositionCount === 1 ? portfolioPNL : null),
        openedAtMs: parsePositionOpenedAtMs(positionPnlRow),
      });
    }
  }

  log("INFO", `Loaded ${positions.length} active positions`);
  markPositionRefresh(true, partial);
  return positions;
}
