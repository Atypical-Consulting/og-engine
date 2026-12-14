#!/usr/bin/env bun
/**
 * Print space-free-script render demand as a markdown table (ATY-184).
 *
 * Read-only. Reads `render_history` from the database at `DATABASE_URL` and
 * prints aggregate counts only — no payload text, no account identifiers — so
 * the output is safe to paste into an issue thread.
 *
 *   DATABASE_URL=file:/data/og-engine.db bun run scripts/measure-space-free-script-demand.ts [days]
 *
 * Use this when you have the database file (e.g. on the Fly machine) but not a
 * token for GET /admin/analytics/space-free-script, which returns the same shape.
 */
import { closeDb, getSpaceFreeScriptDemand } from '../src/db';

const days = Number(process.argv[2] ?? 90);
if (!Number.isInteger(days) || days < 1 || days > 365) {
  console.error("Usage: measure-space-free-script-demand.ts [days]  (integer, 1-365, default 90)");
  process.exit(1);
}

const d = getSpaceFreeScriptDemand(days);
closeDb();

const pct = (n: number, total: number) => (total === 0 ? 'n/a' : `${((n / total) * 100).toFixed(2)}%`);

console.log(`| Window | Total renders | Renders with space-free non-Latin script | Rate | Distinct accounts affected | Of those, paying |`);
console.log(`|---|---|---|---|---|---|`);
console.log(
  `| last ${d.window_days}d (from ${d.window_start}) | ${d.renders_total} | ${d.renders_with_space_free_script} | ` +
    `${pct(d.renders_with_space_free_script, d.renders_total)} | ${d.accounts_with_space_free_script} | ` +
    `${d.paying_accounts_with_space_free_script} |`,
);
console.log();
console.log(
  `Of those, would still overflow the frame at the smallest permitted font size: ` +
    `${d.renders_overflowing} renders (${pct(d.renders_overflowing, d.renders_total)}), ` +
    `${d.accounts_overflowing} accounts, ${d.paying_accounts_overflowing} paying.`,
);
console.log(`Unparseable payloads excluded from the rates: ${d.payloads_unparseable}.`);
console.log(`Accounts in window: ${d.accounts_total}. Generated at ${d.generated_at}.`);
