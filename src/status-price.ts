// Display-only valuation. This cache is never used to decide or execute exits.
export interface SolUsdPrice {
  price: number;
  updatedAt: string;
}

const SOL_MINT = "So11111111111111111111111111111111111111112";

export function createSolUsdPriceFeed(
  fetcher: typeof fetch = fetch,
  now: () => number = Date.now
) {
  let value: SolUsdPrice | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running = false;
  let pending: Promise<void> | null = null;
  let controller: AbortController | null = null;

  async function refresh(): Promise<void> {
    if (pending) return pending;
    pending = (async () => {
      controller = new AbortController();
      const timeout = setTimeout(() => controller?.abort(), 3000);
      try {
        const response = await fetcher(
          `https://api.dexscreener.com/token-pairs/v1/solana/${SOL_MINT}`,
          { signal: controller.signal }
        );
        if (!response.ok) return;
        const data: unknown = await response.json();
        if (!Array.isArray(data)) return;
        const pairs = data.filter((p) => p?.chainId === "solana" &&
          p?.baseToken?.address === SOL_MINT &&
          Number.isFinite(Number(p.priceUsd)) && Number(p.priceUsd) > 0 &&
          Number.isFinite(Number(p.liquidity?.usd)) && Number(p.liquidity.usd) > 0);
        pairs.sort((a, b) => Number(b.liquidity.usd) - Number(a.liquidity.usd));
        if (pairs[0]) value = { price: Number(pairs[0].priceUsd), updatedAt: new Date(now()).toISOString() };
      } catch {
        // Keep the last quote; get() rejects it when it becomes stale.
      } finally {
        clearTimeout(timeout);
        controller = null;
      }
    })();
    try { await pending; } finally { pending = null; }
  }

  async function tick(): Promise<void> {
    await refresh();
    if (running) {
      timer = setTimeout(tick, 60_000);
      timer.unref();
    }
  }

  return {
    refresh,
    get(): SolUsdPrice | null {
      if (!value) return null;
      const age = now() - Date.parse(value.updatedAt);
      if (age < 0 || age > 120_000) return null;
      return { ...value };
    },
    start(): void {
      if (running) return;
      running = true;
      void tick();
    },
    stop(): void {
      running = false;
      if (timer) clearTimeout(timer);
      timer = null;
      controller?.abort();
    },
  };
}

export const solUsdPrices = createSolUsdPriceFeed((input, init) => fetch(input, init));
