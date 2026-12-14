/**
 * Bounded retry around a fetch *and* its body read.
 *
 * Build-time scripts talk to fonts.googleapis.com / fonts.gstatic.com from
 * inside `docker build`, where a single dropped socket used to abort the whole
 * image build (see ATY-248). `fetch()` rejects on a connection reset, and so
 * does `res.arrayBuffer()` / `res.text()` when the socket dies mid-body — so
 * the body read has to live *inside* the retry, not after it.
 *
 * This helper never throws: it returns a discriminated result so callers can
 * funnel a network failure into whatever "this one didn't work" path they
 * already have.
 */

/** Statuses worth a second attempt. Everything else is a real answer. */
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

export type FetchResult<T> = { ok: true; value: T } | { ok: false; reason: string };

export interface RetryOptions {
  /** Total attempts, including the first. Default 3. */
  attempts?: number;
  /** Delay before the 2nd attempt; doubles each time. Default 500ms. */
  baseDelayMs?: number;
  /** Called before each backoff sleep, for progress logging. */
  onRetry?: (attempt: number, reason: string) => void;
  /** Seams for tests — real timer / Math.random / global fetch by default. */
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  fetchImpl?: typeof fetch;
}

/** `ECONNRESET` reads better in a build log than the stringified TypeError. */
function describeError(err: unknown): string {
  if (err && typeof err === 'object') {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string' && code.length > 0) return code;
  }
  return err instanceof Error ? err.message : String(err);
}

export async function fetchWithRetry<T>(
  url: string,
  init: RequestInit,
  read: (res: Response) => Promise<T>,
  options: RetryOptions = {},
): Promise<FetchResult<T>> {
  const attempts = options.attempts ?? 3;
  const baseDelayMs = options.baseDelayMs ?? 500;
  const sleep = options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const random = options.random ?? Math.random;
  const doFetch = options.fetchImpl ?? fetch;

  let lastReason = 'unknown error';

  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const res = await doFetch(url, init);

      if (res.ok) {
        // Inside the try on purpose: a reset mid-body rejects here, not above.
        return { ok: true, value: await read(res) };
      }

      lastReason = `HTTP ${res.status}`;
      if (!RETRYABLE_STATUS.has(res.status)) {
        return { ok: false, reason: lastReason };
      }
    } catch (err) {
      lastReason = describeError(err);
    }

    if (attempt < attempts) {
      options.onRetry?.(attempt, lastReason);
      // Exponential backoff with full jitter, so 115 fonts retrying after the
      // same blip don't all come back in lockstep.
      const ceiling = baseDelayMs * 2 ** (attempt - 1);
      await sleep(Math.round(ceiling * (0.5 + random() * 0.5)));
    }
  }

  return { ok: false, reason: `${lastReason} after ${attempts} attempt${attempts === 1 ? '' : 's'}` };
}
