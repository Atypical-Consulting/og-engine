import { describe, expect, it, vi } from 'vitest';
import { fetchWithRetry } from '../../scripts/lib/fetch-retry';

/** A thrown connection reset, shaped the way Bun/undici shape it. */
function econnreset(path = 'https://fonts.gstatic.com/s/notosansjp/v57/x.ttf'): Error {
  const err = new TypeError('ECONNRESET: The socket connection was closed unexpectedly.');
  Object.assign(err, { code: 'ECONNRESET', path });
  return err;
}

function okResponse(body: string): Response {
  return { ok: true, status: 200, text: async () => body } as unknown as Response;
}

function statusResponse(status: number): Response {
  return { ok: false, status, text: async () => '' } as unknown as Response;
}

/** Deterministic seams: no real sleeping, no real jitter. */
function seams() {
  const sleeps: number[] = [];
  return {
    sleeps,
    opts: {
      baseDelayMs: 500,
      random: () => 1,
      sleep: async (ms: number) => {
        sleeps.push(ms);
      },
    },
  };
}

describe('fetchWithRetry', () => {
  it('retries a thrown connection reset and succeeds on the second attempt', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(econnreset())
      .mockResolvedValueOnce(okResponse('url(https://x/font.ttf)'));
    const { sleeps, opts } = seams();

    const result = await fetchWithRetry('https://x/css', {}, (res) => res.text(), { ...opts, fetchImpl });

    expect(result).toEqual({ ok: true, value: 'url(https://x/font.ttf)' });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(sleeps).toEqual([500]);
  });

  it('retries when the body read throws — the ATY-248 arrayBuffer() case', async () => {
    // fetch() resolves fine; the socket dies while draining the body.
    const exploding = {
      ok: true,
      status: 200,
      arrayBuffer: vi.fn<() => Promise<ArrayBuffer>>().mockRejectedValueOnce(econnreset()),
    } as unknown as Response;
    const good = { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(8) } as unknown as Response;
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(exploding).mockResolvedValueOnce(good);
    const { opts } = seams();

    const result = await fetchWithRetry('https://x/font.ttf', {}, (res) => res.arrayBuffer(), { ...opts, fetchImpl });

    expect(result.ok).toBe(true);
    expect(result.ok && result.value.byteLength).toBe(8);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('gives up after the attempt budget and reports the failure instead of throwing', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(econnreset());
    const { sleeps, opts } = seams();

    const result = await fetchWithRetry('https://x/font.ttf', {}, (res) => res.arrayBuffer(), { ...opts, fetchImpl });

    expect(result).toEqual({ ok: false, reason: 'ECONNRESET after 3 attempts' });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    // Backoff doubles, and it never sleeps after the final attempt.
    expect(sleeps).toEqual([500, 1000]);
  });

  it('retries a retryable status and reports the status when it never clears', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(statusResponse(503));
    const { opts } = seams();

    const result = await fetchWithRetry('https://x/css', {}, (res) => res.text(), { ...opts, fetchImpl });

    expect(result).toEqual({ ok: false, reason: 'HTTP 503 after 3 attempts' });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('does not retry a definitive status — a 404 is an answer, not a blip', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(statusResponse(404));
    const { sleeps, opts } = seams();

    const result = await fetchWithRetry('https://x/css', {}, (res) => res.text(), { ...opts, fetchImpl });

    expect(result).toEqual({ ok: false, reason: 'HTTP 404' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(sleeps).toEqual([]);
  });

  it('jitters the backoff rather than retrying in lockstep', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(econnreset());
    const sleeps: number[] = [];

    await fetchWithRetry('https://x/font.ttf', {}, (res) => res.arrayBuffer(), {
      fetchImpl,
      baseDelayMs: 500,
      random: () => 0, // worst-case jitter: half the ceiling
      sleep: async (ms: number) => {
        sleeps.push(ms);
      },
    });

    expect(sleeps).toEqual([250, 500]);
  });

  it('makes exactly one attempt when attempts is 1', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(econnreset());
    const { sleeps, opts } = seams();

    const result = await fetchWithRetry('https://x/css', {}, (res) => res.text(), {
      ...opts,
      fetchImpl,
      attempts: 1,
    });

    expect(result).toEqual({ ok: false, reason: 'ECONNRESET after 1 attempt' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(sleeps).toEqual([]);
  });
});
