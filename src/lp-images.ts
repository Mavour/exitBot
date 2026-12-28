import { CONFIG } from "./config";
import type { ExitRecord } from "./exit-record";
import { receiptPng } from "./lp-render";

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
  return sendLpImage(receiptPng(record), "exitbot-receipt.png", record.swapReason?.slice(0, 240) || "Exit terkonfirmasi", {
    inline_keyboard: buttons,
  });
}
