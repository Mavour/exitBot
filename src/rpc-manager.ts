import { Connection, ConnectionConfig } from "@solana/web3.js";
import { CONFIG } from "./config";

const RPC_TIMEOUT_MS = 10_000;

const connectionConfig: ConnectionConfig = {
  commitment: CONFIG.commitment,
  confirmTransactionInitialTimeout: 60_000,
  disableRetryOnRateLimit: true,
};

const connections = [...new Set([CONFIG.rpcUrl, CONFIG.rpcUrlFallback1, CONFIG.rpcUrlFallback2]
  .map(url => new URL(url).href))].map(url => new Connection(url, connectionConfig));

let activeIndex = 0;

export function getConnection(): Connection {
  return connections[activeIndex];
}

setInterval(() => {
  if (activeIndex !== 0) {
    console.info('[RPC] Attempting to restore primary RPC connection');
    activeIndex = 0;
  }
}, 10 * 60 * 1000).unref();

export async function withRpcFallback<T>(fn: (conn: Connection) => Promise<T>): Promise<T> {
  const start = activeIndex;
  for (let attempt = 0; attempt < connections.length; attempt++) {
    const idx = (start + attempt) % connections.length;
    try {
      const result = await withTimeout(
        fn(connections[idx]),
        RPC_TIMEOUT_MS,
        `RPC timeout after ${RPC_TIMEOUT_MS}ms`
      );
      if (attempt > 0) activeIndex = idx;
      return result;
    } catch (err) {
      if (attempt === connections.length - 1) throw err;
      console.warn(`[RPC] Endpoint ${idx + 1} failed, trying endpoint ${(idx + 1) % connections.length + 1}`);
      await new Promise(r => setTimeout(r, 500));
    }
  }
  throw new Error('All RPC connections failed');
}

function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  message: string
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });

  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}
