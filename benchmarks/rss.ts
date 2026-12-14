/**
 * Out-of-process RSS sampling.
 *
 * Why not `process.memoryUsage().rss` on a timer: `renderCard` is synchronous
 * end to end — `canvas.toBuffer()` does the PNG encode on the calling thread —
 * so the event loop is blocked for the whole render and an in-process interval
 * cannot fire while the allocation it is supposed to observe is live. The peak
 * would be sampled only between renders, which is exactly when it is lowest.
 *
 * Chrome has the same problem for the opposite reason: it is a separate process
 * tree, so the benchmark's own `memoryUsage()` never sees it at all.
 *
 * Sampling both sides with `ps` from a process that is not the one doing the
 * work solves both, and makes the two engines comparable: the same instrument,
 * the same units, on both.
 */

import { execFile } from 'child_process';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

/** `ps` reports RSS in kilobytes on both macOS and Linux. */
const KB = 1024;

export interface ProcSnapshot {
  /** Summed RSS of the process tree, in bytes. */
  rssBytes: number;
  /** How many live processes contributed to that sum. */
  processCount: number;
  /**
   * RSS of the single largest process in the tree, in bytes.
   *
   * Published alongside the sum as a lower bound. The sum counts a shared page
   * once per process that maps it, so for Chrome's ~19-process tree it
   * overstates the unique footprint; the largest single process understates it.
   * A single-process engine has the two converge, which is itself informative.
   */
  maxProcessRssBytes: number;
}

interface ProcRow {
  pid: number;
  ppid: number;
  rssKb: number;
}

async function listProcesses(): Promise<ProcRow[]> {
  // `=` on each column suppresses the header, so there is no locale-dependent
  // heading row to skip.
  const { stdout } = await execFileAsync('ps', ['-eo', 'pid=,ppid=,rss=']);
  const rows: ProcRow[] = [];
  for (const line of stdout.split('\n')) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 3) continue;
    const pid = Number(parts[0]);
    const ppid = Number(parts[1]);
    const rssKb = Number(parts[2]);
    if (!Number.isFinite(pid) || !Number.isFinite(ppid) || !Number.isFinite(rssKb)) continue;
    rows.push({ pid, ppid, rssKb });
  }
  return rows;
}

/**
 * Sums RSS across `rootPid` and every descendant.
 *
 * Caveat worth stating wherever this number is published: summing per-process
 * RSS counts a shared page once per process that maps it. For a single-process
 * tree (og-engine) that is exact. For Chrome, which forks renderer and GPU
 * processes that share a large read-only image, it is an upper bound — Chrome's
 * true unique footprint is somewhat lower than the sum. We publish the upper
 * bound rather than guess at a correction, and say so.
 */
export async function snapshotTree(rootPid: number): Promise<ProcSnapshot> {
  const rows = await listProcesses();
  const childrenOf = new Map<number, number[]>();
  const rssOf = new Map<number, number>();
  for (const row of rows) {
    rssOf.set(row.pid, row.rssKb);
    const siblings = childrenOf.get(row.ppid);
    if (siblings) siblings.push(row.pid);
    else childrenOf.set(row.ppid, [row.pid]);
  }

  let rssKb = 0;
  let maxRssKb = 0;
  let processCount = 0;
  const queue = [rootPid];
  const seen = new Set<number>();
  while (queue.length > 0) {
    const pid = queue.pop();
    if (pid === undefined || seen.has(pid)) continue;
    seen.add(pid);
    const own = rssOf.get(pid);
    if (own === undefined) continue; // exited between listing and walking
    rssKb += own;
    if (own > maxRssKb) maxRssKb = own;
    processCount += 1;
    queue.push(...(childrenOf.get(pid) ?? []));
  }

  return { rssBytes: rssKb * KB, processCount, maxProcessRssBytes: maxRssKb * KB };
}

export interface Sample {
  /**
   * Wall-clock epoch milliseconds, deliberately not `performance.now()`.
   * Phase boundaries are recorded by a *different* process (the render worker),
   * so the two series have to share a clock that means the same thing in both.
   */
  at: number;
  rssBytes: number;
  processCount: number;
  /** Lower bound on unique footprint — see `ProcSnapshot.maxProcessRssBytes`. */
  maxProcessRssBytes: number;
}

/**
 * Polls a process tree's RSS until stopped.
 *
 * Each `ps` call costs a few milliseconds, so this does not promise a fixed
 * interval — it promises back-to-back samples with at least `intervalMs`
 * between them, and records the real timestamp of each. The phase segmentation
 * in `memory.ts` works off those timestamps rather than off an assumed cadence.
 */
export class RssSampler {
  private samples: Sample[] = [];
  private running = false;
  private loop: Promise<void> | null = null;

  constructor(
    private readonly rootPid: number,
    private readonly intervalMs = 5,
  ) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    this.loop = (async () => {
      while (this.running) {
        try {
          const snap = await snapshotTree(this.rootPid);
          this.samples.push({
            at: Date.now(),
            rssBytes: snap.rssBytes,
            processCount: snap.processCount,
            maxProcessRssBytes: snap.maxProcessRssBytes,
          });
        } catch {
          // A transient `ps` failure must not abort a multi-minute run; a gap in
          // the series is recoverable, a crashed benchmark is not.
        }
        await Bun.sleep(this.intervalMs);
      }
    })();
  }

  async stop(): Promise<Sample[]> {
    this.running = false;
    if (this.loop) await this.loop;
    return this.samples;
  }

  all(): Sample[] {
    return this.samples;
  }
}

/** Samples inside a closed wall-clock window, in epoch milliseconds. */
export function samplesBetween(samples: Sample[], from: number, to: number): Sample[] {
  return samples.filter((s) => s.at >= from && s.at <= to);
}

export function peakRss(samples: Sample[]): number {
  return samples.reduce((max, s) => (s.rssBytes > max ? s.rssBytes : max), 0);
}

export function medianRss(samples: Sample[]): number {
  if (samples.length === 0) return 0;
  const sorted = samples.map((s) => s.rssBytes).sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

export const MB = 1024 * 1024;

export function formatMb(bytes: number): string {
  return `${(bytes / MB).toFixed(1)} MB`;
}
