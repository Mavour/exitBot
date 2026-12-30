import {

  Keypair,

  VersionedTransaction,
} from "@solana/web3.js";
import { signatureState, transactionSignature } from "./close-journal";
import { formatUnits } from "./exit-proceeds";
import { CONFIG } from "./config";
import { log, logError } from "./logger";
import { withRpcFallback } from "./rpc-manager";
import { redactSecrets } from "./redact";

type JupiterApi = {
  name: string;
  baseUrl: string;
  requiresApiKey: boolean;
};

const JUPITER_APIS: JupiterApi[] = [
  {
    name: "Jupiter Pro",
    baseUrl: "https://api.jup.ag/swap/v1",
    requiresApiKey: true,
  },
  {
    name: "Jupiter Lite",
    baseUrl: "https://lite-api.jup.ag/swap/v1",
    requiresApiKey: false,
  },
  {
    name: "Jupiter Legacy",
    baseUrl: "https://quote-api.jup.ag/v6",
    requiresApiKey: false,
  },
];
const JUPITER_ULTRA_API = "https://api.jup.ag/ultra/v1";
const SOL_MINT = "So11111111111111111111111111111111111111112";
const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

export interface SwapResult {
  success: boolean;
  inputMint?: string;
  inputSymbol: string;
  inputAmount: string;
  outputAmount: string;
  txSignature?: string;
  reason?: string;
  quotedOutRaw?: string;
  retryable?: boolean;
}

function getJupiterApis(): JupiterApi[] {
  if (CONFIG.jupiterApiKey) return JUPITER_APIS;
  return JUPITER_APIS.filter((api) => !api.requiresApiKey);
}

function getJupiterHeaders(contentTypeJson = false): Record<string, string> {
  const headers: Record<string, string> = {};
  if (contentTypeJson) headers["Content-Type"] = "application/json";
  if (CONFIG.jupiterApiKey) headers["x-api-key"] = CONFIG.jupiterApiKey;
  return headers;
}

async function readErrorBody(res: Response): Promise<string> {
  const body = await res.text().catch(() => "");
  return body ? `: ${body.slice(0, 180)}` : "";
}

async function fetchJupiterQuote(params: {
  inputMint: string;
  outputMint: string;
  amount: bigint;
  slippageBps: number;
}): Promise<{ quote: any; api: JupiterApi }> {
  const qs = new URLSearchParams({
    inputMint: params.inputMint,
    outputMint: params.outputMint,
    amount: params.amount.toString(),
    slippageBps: String(params.slippageBps),
    restrictIntermediateTokens: "true",
    instructionVersion: "V2",
  });
  let lastErr = "";

  for (let attempt = 1; attempt <= 3; attempt++) {
    for (const api of getJupiterApis()) {
      try {
        const res = await fetch(`${api.baseUrl}/quote?${qs.toString()}`, {
          headers: getJupiterHeaders(),
          signal: AbortSignal.timeout(10000),
        });
        if (!res.ok) {
          lastErr = `${api.name} quote HTTP ${res.status}${await readErrorBody(res)}`;
          continue;
        }
        const quote = (await res.json()) as any;
        if (quote?.error) {
          lastErr = `${api.name} quote error: ${quote.error}`;
          continue;
        }
        return { quote, api };
      } catch (err) {
        lastErr = `${api.name} quote failed: ${
          err instanceof Error ? err.message : String(err)
        }`;
      }
    }

    if (attempt < 3) {
      const delayMs = 1500 * attempt;
      log("WARN", `Jupiter quote attempt ${attempt}/3 failed, retrying`, {
        error: lastErr,
        delayMs,
      });
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }

  throw new Error(lastErr || "Jupiter quote unavailable");
}

async function fetchJupiterSwapTransaction(
  api: JupiterApi,
  quote: any,
  userPublicKey: string
): Promise<string> {
  let lastErr = "";

  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(`${api.baseUrl}/swap`, {
        method: "POST",
        headers: getJupiterHeaders(true),
        body: JSON.stringify({
          quoteResponse: quote,
          userPublicKey,
          wrapAndUnwrapSol: true,
          dynamicComputeUnitLimit: true,
        }),
        signal: AbortSignal.timeout(15000),
      });

      if (!res.ok) {
        lastErr = `${api.name} swap HTTP ${res.status}${await readErrorBody(res)}`;
      } else {
        const swapData = (await res.json()) as {
          swapTransaction?: string;
          error?: string;
        };
        if (swapData.error) {
          lastErr = `${api.name} swap error: ${swapData.error}`;
        } else if (swapData.swapTransaction) {
          return swapData.swapTransaction;
        } else {
          lastErr = `${api.name} swap response missing transaction`;
        }
      }
    } catch (err) {
      lastErr = `${api.name} swap failed: ${
        err instanceof Error ? err.message : String(err)
      }`;
    }

    if (attempt < 3) {
      const delayMs = 1500 * attempt;
      log("WARN", `Jupiter swap build attempt ${attempt}/3 failed, retrying`, {
        api: api.name,
        error: lastErr,
        delayMs,
      });
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }

  throw new Error(lastErr || "Jupiter swap endpoint unavailable");
}

async function executeJupiterUltraSwap(params: {
  inputMint: string;
  amount: bigint;
  wallet: Keypair;
  beforeSubmit: (signature: string) => Promise<void>;
}): Promise<string> {
  const qs = new URLSearchParams({
    inputMint: params.inputMint, outputMint: SOL_MINT, amount: params.amount.toString(),
    taker: params.wallet.publicKey.toBase58(), slippageBps: String(CONFIG.slippageBps),
  });
  const response = await fetch(`${JUPITER_ULTRA_API}/order?${qs}`, {
    headers: getJupiterHeaders(), signal: AbortSignal.timeout(12000),
  });
  if (!response.ok) throw new Error(`Ultra order HTTP ${response.status}`);
  const order = await response.json() as {
    transaction?: string; requestId?: string; inAmount?: string; outAmount?: string;
    inputMint?: string; outputMint?: string; slippageBps?: number;
  };
  if (!order.transaction || !order.requestId || order.inAmount !== params.amount.toString() ||
      order.inputMint !== params.inputMint || order.outputMint !== SOL_MINT ||
      order.slippageBps === undefined || !Number.isInteger(order.slippageBps) ||
      order.slippageBps < 0 || order.slippageBps > CONFIG.slippageBps) {
    throw new Error("Ultra order cannot verify input or slippage");
  }
  const tx = VersionedTransaction.deserialize(Buffer.from(order.transaction, "base64"));
  tx.sign([params.wallet]);
  await params.beforeSubmit(transactionSignature(tx));
  const executed = await fetch(`${JUPITER_ULTRA_API}/execute`, {
    method: "POST", headers: getJupiterHeaders(true),
    body: JSON.stringify({ signedTransaction: Buffer.from(tx.serialize()).toString("base64"), requestId: order.requestId }),
    signal: AbortSignal.timeout(20000),
  });
  if (!executed.ok) throw new Error(`Ultra execute HTTP ${executed.status}`);
  return order.outAmount ?? "";
}
async function getTokenValueUsd(
  mint: string,
  rawAmount: string,
  decimals: number
): Promise<number> {
  const humanAmount = Number(rawAmount) / Math.pow(10, decimals);
  if (!Number.isFinite(humanAmount) || humanAmount <= 0) return 0;

  const jupiterPrice = await fetchJupiterPrice(mint);
  if (jupiterPrice !== null) {
    return humanAmount * jupiterPrice;
  }

  const dexPrice = await fetchDexScreenerPrice(mint);
  if (dexPrice !== null) {
    return humanAmount * dexPrice;
  }

  return 0;
}

async function fetchJupiterPrice(mint: string): Promise<number | null> {
  try {
    const url = `https://api.jup.ag/price/v2?ids=${mint}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) return null;
    const json = (await res.json()) as any;
    const entry = json?.data?.[mint];
    const price = entry?.price;
    return typeof price === "number" && price > 0 ? price : null;
  } catch {
    return null;
  }
}

async function fetchDexScreenerPrice(mint: string): Promise<number | null> {
  try {
    const url = `https://api.dexscreener.com/latest/dex/tokens/${mint}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) return null;
    const json = (await res.json()) as any;
    const pairs = Array.isArray(json?.pairs) ? json.pairs : [];
    const solanaPair = pairs
      .filter((p: any) => p?.chainId === "solana")
      .sort((a: any, b: any) => {
        const la = Number(a?.liquidity?.usd ?? a?.liquidityUsd ?? 0);
        const lb = Number(b?.liquidity?.usd ?? b?.liquidityUsd ?? 0);
        return lb - la;
      })[0];
    if (!solanaPair) return null;
    const price = Number(solanaPair.priceUsd);
    return Number.isFinite(price) && price > 0 ? price : null;
  } catch {
    return null;
  }
}

export async function autoSwapAfterExit(params: {
  receivedTokenMint: string;
  receivedTokenSymbol: string;
  rawAmount: bigint;
  wallet: Keypair;
  dryRun: boolean;
  tokenDecimals: number;
  verifyAndRecord: (signature: string) => Promise<void>;
}): Promise<SwapResult> {
  const { rawAmount, tokenDecimals, receivedTokenMint, wallet } = params;
  const result: SwapResult = {
    success: false, inputMint: receivedTokenMint, inputSymbol: params.receivedTokenSymbol,
    inputAmount: formatUnits(rawAmount, tokenDecimals), outputAmount: "N/A", retryable: true,
  };
  if (receivedTokenMint === SOL_MINT || receivedTokenMint === USDC_MINT || rawAmount === 0n) {
    return { ...result, success: true, outputAmount: "0", reason: "No eligible exit proceeds to swap" };
  }
  try {
    const usdValue = await getTokenValueUsd(receivedTokenMint, rawAmount.toString(), tokenDecimals);
    if (!usdValue) return { ...result, reason: "Token price unavailable, swap skipped" };
    if (usdValue < CONFIG.autoSwapMinUsd) {
      return { ...result, retryable: false, reason: `Exit proceeds below $${CONFIG.autoSwapMinUsd} minimum` };
    }
    const beforeSubmit = async (signature: string) => {
      await params.verifyAndRecord(signature);
      result.txSignature = signature;
      result.retryable = false;
    };

    if (!params.dryRun && CONFIG.jupiterApiKey) {
      try {
        result.quotedOutRaw = await executeJupiterUltraSwap({
          inputMint: receivedTokenMint, amount: rawAmount, wallet, beforeSubmit,
        });
      } catch (err) {
        if (result.txSignature) throw err;
        log("WARN", "Ultra unavailable before submission, trying Swap API");
      }
    }
    if (!result.txSignature) {
      const { quote, api } = await fetchJupiterQuote({
        inputMint: receivedTokenMint, outputMint: SOL_MINT, amount: rawAmount, slippageBps: CONFIG.slippageBps,
      });
      if (quote.inAmount !== rawAmount.toString() || quote.inputMint !== receivedTokenMint ||
          quote.outputMint !== SOL_MINT || quote.swapMode !== "ExactIn" ||
          !Number.isInteger(quote.slippageBps) || quote.slippageBps < 0 || quote.slippageBps > CONFIG.slippageBps ||
          !/^\d+$/.test(quote.outAmount)) throw new Error("Quote does not match the bounded exit swap");
      result.quotedOutRaw = quote.outAmount;
      if (params.dryRun) {
        return { ...result, success: true, outputAmount: formatUnits(BigInt(quote.outAmount), 9), reason: "DRY RUN — swap simulated" };
      }
      const encoded = await fetchJupiterSwapTransaction(api, quote, wallet.publicKey.toBase58());
      const tx = VersionedTransaction.deserialize(Buffer.from(encoded, "base64"));
      tx.sign([wallet]);
      await beforeSubmit(transactionSignature(tx));
      await withRpcFallback(conn => conn.sendTransaction(tx, { skipPreflight: false, maxRetries: 2 }));
    }
    const signature = result.txSignature!;
    const status = (await withRpcFallback(conn => conn.getSignatureStatus(signature, { searchTransactionHistory: true }))).value;
    const state = signatureState(status, 0, 0, CONFIG.commitment === "finalized" ? "finalized" : "confirmed");
    if (state === "failed") throw new Error("Swap transaction failed on-chain");
    if (state !== "confirmed") throw new Error("Pending swap confirmation: " + signature);
    result.success = true;
    result.reason = "Swap confirmed";
  } catch (err) {
    result.reason = redactSecrets(err instanceof Error ? err.message : String(err));
    logError("Auto-swap incomplete", err);
  }
  return result;
}
