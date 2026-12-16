/**
 * In-process tally of upgrade-click writes we dropped to protect a purchase.
 *
 * `GET /upgrade/:plan` swallows a failing insert so the buyer still gets their
 * redirect — the right trade, and the house pattern. But a swallowed insert and
 * a click that never happened leave the same absence of a row and the same zero
 * in the aggregate, and the error term is not random: writes fail under
 * contention, i.e. correlated with traffic, so the counter would under-report
 * hardest exactly when the number matters most. A metric with an invisible,
 * load-correlated error term is worse than a missing one — a missing one is at
 * least known to be missing. So the swallow stays, and this makes it observable
 * (ATY-497).
 *
 * **Deliberately not a table.** The failures this counts are database failures —
 * write contention, a full disk, a schema that has not converged. A drop counter
 * stored in the same database is a counter that disappears exactly when it has
 * something to say.
 *
 * The cost of that choice is that the tally resets when the process restarts,
 * which is why `since` is reported next to it: `dropped: 0` means "none since
 * `since`", never "none ever". That is a weaker promise than the click counts
 * themselves carry, and stating it is the point.
 */

export interface UpgradeClickDrops {
  /** Writes dropped since `since`. Zero is only ever "none in this process". */
  dropped: number;
  /** When this process started counting. A restart resets the tally, not the table. */
  since: string;
  firstAt: string | null;
  lastAt: string | null;
  /** The driver's own message, truncated. Never a stack and never request data. */
  lastError: string | null;
}

const MAX_ERROR_CHARS = 200;

let dropped = 0;
let since = new Date().toISOString();
let firstAt: string | null = null;
let lastAt: string | null = null;
let lastError: string | null = null;

/** Count one dropped upgrade-click write. Never throws — it is in the catch block. */
export function recordUpgradeClickDrop(err: unknown): void {
  dropped += 1;
  const at = new Date().toISOString();
  firstAt ??= at;
  lastAt = at;
  lastError = (err instanceof Error ? err.message : String(err)).slice(0, MAX_ERROR_CHARS);
}

export function upgradeClickDrops(): UpgradeClickDrops {
  return { dropped, since, firstAt, lastAt, lastError };
}

/** Test seam. Production never calls this: the tally is per process by design. */
export function resetUpgradeClickDrops(): void {
  dropped = 0;
  since = new Date().toISOString();
  firstAt = null;
  lastAt = null;
  lastError = null;
}
