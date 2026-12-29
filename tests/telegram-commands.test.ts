import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Keypair } from "@solana/web3.js";
import type { ActivePosition } from "../src/position-fetcher";
import { setTrackedPositions } from "../src/tracked-state";

test("owner commands open the WITA calendar and per-position P&L", async t => {
  const owner = 12345;
  const wallet = Keypair.generate();
  process.env.RPC_URL = "http://127.0.0.1:8899";
  process.env.WALLET_PRIVATE_KEY = JSON.stringify([...wallet.secretKey]);
  process.env.TELEGRAM_CHAT_ID = String(owner);
  process.env.TELEGRAM_BOT_TOKEN = "test-only";
  const { handleUpdate } = await import("../src/telegram");
  const { selectedCurrency } = await import("../src/lp-menu");
  const key = Keypair.generate().publicKey;
  const position = {
    positionPubkey: key, poolAddress: key, baseTokenMint: key.toBase58(), quoteTokenMint: key.toBase58(),
    tokenXSymbol: "MOCHI", tokenYSymbol: "SOL", pnl: {
      observedAtMs: Date.now(), depositValueSol: 1, currentValueSol: 1.08,
      totalFeeEarnedSol: 0, withdrawalValueSol: 0, pnlSol: 0.08, pnlPercent: 8,
    },
  } as ActivePosition;
  setTrackedPositions([{ position, state: "MONITORING" }]);
  const calls: { method: string; body: RequestInit["body"] }[] = [];
  const fetchOriginal = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = fetchOriginal;
    setTrackedPositions([]);
  });
  globalThis.fetch = async (input, options) => {
    calls.push({ method: String(input).split("/").at(-1)!, body: options?.body });
    return Response.json({ ok: true });
  };
  const command = (text: string, sender = owner) => handleUpdate({
    message: { chat: { id: owner, type: "private" }, from: { id: sender }, text },
  });
  await command("/kalender", 7);
  await command("/pnl", 7);
  assert.equal(calls.length, 0);
  await command("/kalender");
  assert.equal(calls[0].method, "sendPhoto");
  assert.match(String((calls[0].body as FormData).get("caption")), /Kalender \d{4}-\d{2} · WITA/);
  const calendarMenu = JSON.parse(String((calls[0].body as FormData).get("reply_markup"))).inline_keyboard;
  assert.match(calendarMenu[0][0].callback_data, /^lp_cal:e:20\d{2}-\d{2}:0:SOL$/);
  assert.match(calendarMenu[0][1].callback_data, /^lp_cal:e:20\d{2}-\d{2}:0:USD$/);
  const previous = calendarMenu[1][0].callback_data;
  await handleUpdate({
    callback_query: { from: { id: owner }, id: "month", data: previous, message: { message_id: 1, chat: { id: owner, type: "private" } } },
  });
  assert.equal(calls.at(-1)?.method, "editMessageMedia");
  const previousMenu = JSON.parse(String((calls.at(-1)?.body as FormData).get("reply_markup"))).inline_keyboard;
  assert.equal(previousMenu[0][1].callback_data, previous + ":0:USD");
  const date = previous.slice("lp_cal:e:".length) + "-01";
  await handleUpdate({
    callback_query: { from: { id: owner }, id: "day", data: "lp_day:" + date, message: { chat: { id: owner, type: "private" } } },
  });
  assert.equal(JSON.parse(String(calls.at(-1)?.body)).reply_markup.inline_keyboard[0][1].callback_data,
    "lp_day:e:" + date + ":0:USD");

  const folder = mkdtempSync(join(tmpdir(), "exitbot-currency-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const preference = join(folder, "currency.json");
  assert.equal(selectedCurrency(owner, undefined, preference), "SOL");
  assert.equal(selectedCurrency(owner, "USD", preference), "USD");
  assert.equal(selectedCurrency(owner, undefined, preference), "USD");
  assert.equal(selectedCurrency(7, undefined, preference), "SOL");

  await command("/pnl");
  assert.equal(calls.at(-1)?.method, "sendMessage");
  const picker = JSON.parse(String(calls.at(-1)?.body));
  const callback = picker.reply_markup.inline_keyboard[0][0].callback_data;
  assert.equal(callback, "lp_pos:" + key.toBase58());
  await handleUpdate({
    callback_query: { from: { id: owner }, id: "callback", data: callback, message: { chat: { id: owner, type: "private" } } },
  });
  assert.match(JSON.parse(String(calls.at(-1)?.body)).text, /P\/L  0\.0800 SOL · 8\.00%/);
});
