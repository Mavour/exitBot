import assert from "node:assert/strict";
import test from "node:test";
import type { ExitRecord } from "../src/exit-record";
import type { ManualCloseSnapshot } from "../src/manual-close-cache";
import { realExits, realizedPnl } from "../src/exit-history";
import { normalizeHistory } from "../src/pnl-evidence";
import { exitTotals, monthlyCalendar, pnlMoney, reportAmount, reportPnl, reportValue } from "../src/lp-report";

const time = "2026-08-06T05:15:23Z";
function row(changes: Partial<ExitRecord> = {}): ExitRecord {
  return {
    timestamp: time, positionAddress: "p", poolAddress: "pool", tokenXSymbol: "X", tokenYSymbol: "SOL",
    receivedX: "N/A", receivedY: "N/A", pnlPercent: null, pnlSol: null, depositValueSol: null,
    totalFeeEarnedSol: null, dryRun: false, swapSuccess: null, swapReason: null, ...changes,
  };
}

test("legacy estimates keep tiny profits, losses and evidenced zero, but reject placeholders", () => {
  const profit = row({ pnlSol: 0.000487311 });
  const loss = row({ positionAddress: "loss", pnlSol: -0.000000002 });
  const zero = row({ positionAddress: "zero", pnlSol: 0, pnlPercent: 0, depositValueSol: 1 });
  const placeholder = row({ positionAddress: "placeholder", pnlSol: 0, pnlPercent: 0, depositValueSol: 0, estimated: true });
  const missing = row({ positionAddress: "missing" });
  const simulation = row({ positionAddress: "sim", pnlSol: 5, dryRun: true });
  const values = [profit, loss, zero, placeholder, missing, simulation];
  assert.deepEqual(values.map(reportPnl), [0.000487311, -0.000000002, 0, null, null, null]);
  assert.equal(realizedPnl(profit), null);
  assert.equal(reportPnl({ ...placeholder, accounting: "estimate" }), null);
  const totals = exitTotals(realExits(values));
  assert.deepEqual([totals.known, totals.wins, totals.losses, totals.unknown, totals.estimated], [3, 1, 1, 2, 3]);
  assert.equal(totals.total, .000487311 - .000000002);
  assert.match(reportAmount(totals), /^≈ \+0\.00049 SOL$/);
  assert.equal(pnlMoney(-2e-14, "SOL"), "-2.00e-14 SOL");
  assert.equal(pnlMoney(0, "SOL"), "0.0000 SOL");
});

test("snapshot normalization uses matching last-valid evidence and never promotes accounting", () => {
  const legacy = row({ pnlSol: 0, estimated: true });
  const snapshot: ManualCloseSnapshot = {
    positionAddress: "p", poolAddress: "pool", timestamp: "2026-08-06T05:17:00Z",
    lastValidAt: "2026-08-06T05:14:50Z", tokenXSymbol: "X", tokenYSymbol: "SOL",
    pnlSol: 0.000487311, pnlPercent: 0.16, depositValueSol: .3, totalFeeEarnedSol: .002,
  };
  const [saved] = normalizeHistory([legacy], [snapshot]);
  assert.equal(saved.accounting, undefined);
  assert.equal(saved.pnlSol, 0, "original history is retained");
  assert.deepEqual(saved.pnlEstimate, { sol: .000487311, source: "pre_close_snapshot", at: snapshot.lastValidAt });
  assert.equal(reportPnl(saved), .000487311);
  assert.equal(normalizeHistory([saved], [snapshot])[0], saved);
  assert.equal(normalizeHistory([legacy], [{ ...snapshot, lastValidAt: undefined }])[0], legacy);
  assert.equal(normalizeHistory([legacy], [{ ...snapshot, poolAddress: "other" }])[0], legacy);
});

test("duplicate close links resolve to one best record and days rank only available amounts", () => {
  const final = row({ pnlSol: .000487311, accounting: "reconciled", txSig: "a" });
  const bridge = row({ positionAddress: "alias", signatures: ["a", "b"] });
  const old = row({ positionAddress: "alias-2", pnlSol: 80, txSig: "b", timestamp: "2026-08-07T03:00:00Z" });
  const loss = row({ positionAddress: "loss", pnlSol: -.000002, timestamp: "2026-08-07T05:00:00Z" });
  const unknown = row({ positionAddress: "unknown" });
  const calendar = monthlyCalendar("2026-08", [old, bridge, final, loss, unknown]);
  assert.equal(calendar.known, 2);
  assert.equal(calendar.unknown, 1);
  assert.equal(calendar.best?.date, "2026-08-06");
  assert.equal(calendar.worst?.date, "2026-08-07");
  assert.equal(calendar.wins, 1);
  assert.equal(calendar.losses, 1);
  assert.equal(calendar.winRate, 50);
  assert.equal(calendar.best?.unknown, 1);
});

test("USD uses stored close valuation, labels conversion, and retains SOL when no rate is available", () => {
  const base = row({ pnlSol: .000487311, accounting: "reconciled" });
  const historic = { price: 100, updatedAt: time };
  const current = { price: 200, updatedAt: "2026-12-29T12:30:00Z" };
  assert.deepEqual(reportValue({ ...base, pnlUsdAtClose: .049 }, "USD", current),
    { basis: "close_usd", estimated: false, value: .049 });
  assert.deepEqual(reportValue({ ...base, solUsdAtClose: historic }, "USD", current),
    { basis: "close_rate", estimated: true, value: .000487311 * 100 });
  assert.deepEqual(reportValue(base, "USD", current),
    { basis: "current_rate", estimated: true, value: .000487311 * 200 });
  assert.equal(reportValue({ ...base, solUsdAtClose: current }, "USD"), null);
  assert.equal(reportValue(base, "USD"), null);
  assert.equal(reportValue({ ...base, pnlSol: 0 }, "USD")?.value, 0);
  const fallback = monthlyCalendar("2026-08", [base], "USD");
  assert.equal(fallback.currency, "SOL");
  assert.equal(fallback.total, .000487311);
  const mixed = monthlyCalendar("2026-08", [base, {
    ...base, positionAddress: "with-rate", timestamp: "2026-08-07T05:15:23Z", pnlUsdAtClose: .09,
  }], "USD");
  assert.equal(mixed.currency, "USD");
  assert.equal(mixed.total, .09);
  assert.equal(mixed.days[5].fallback?.total, .000487311);
  assert.equal(mixed.unknown, 1);
});
