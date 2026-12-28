import { CONFIG } from "./config";
import type { ExitRecord } from "./exit-record";
import { receiptPng } from "./lp-render";
import { pct, sol, witaTime } from "./lp-report";

export async function sendLpImage(image: Buffer, filename: string, caption: string, keyboard?: object, messageId?: number): Promise<void> {
  const token = CONFIG.telegramBotToken;
  const chat = CONFIG.telegramChatId;
  const form = new FormData();
  form.set("chat_id", chat);
  form.set("photo", new Blob([Uint8Array.from(image)], { type: "image/png" }), filename);
  if (keyboard) form.set("reply_markup", JSON.stringify(keyboard));
  if (messageId) {
    form.set("message_id", String(messageId));
    form.set("media", JSON.stringify({ type: "photo", media: "attach://photo", caption }));
  } else form.set("caption", caption);
  const res = await fetch(`https://api.telegram.org/bot${token}/${messageId ? "editMessageMedia" : "sendPhoto"}`, {
    method: "POST", body: form, signal: AbortSignal.timeout(10000),
  });
  const body = await res.json() as { ok?: boolean; description?: string };
  if (!res.ok || !body.ok) {
    if (messageId && body.description?.includes("message is not modified")) return;
    throw new Error("Telegram image delivery failed (HTTP " + res.status + ")");
  }
}

export function sendProfitReceipt(record: ExitRecord): Promise<void> {
  const signature = record.txSig;
  const buttons = signature ? [[{ text: "Lihat transaksi ↗", url: "https://solscan.io/tx/" + signature }]] : [];
  const at = Date.parse(record.timestamp);
  const fee = record.totalFeeEarnedSol == null && record.estimatedFeeSol != null
    ? "≈ " + sol(record.estimatedFeeSol) : sol(record.totalFeeEarnedSol);
  const caption = [
    Number.isFinite(at) ? witaTime(at) : "Waktu N/A",
    "Fee LP " + fee + " · Biaya jaringan " + sol(record.networkFeeSol, 6),
    "Rent kembali " + sol(record.rentNetSol, 6) + " · Slippage " + pct(record.slippageBps == null ? null : record.slippageBps / 100),
    ...(record.swapReason ? [record.swapReason.slice(0, 240)] : []),
  ].join("\n");
  return sendLpImage(receiptPng(record), "exitbot-close.png", caption, {
    inline_keyboard: buttons,
  });
}
