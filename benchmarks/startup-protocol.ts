/**
 * Shared shape for the cold-start probe workers.
 *
 * Lives in its own file so that neither worker imports the other's engine. A
 * single `startup-worker.ts` with a mode switch would make the OG worker resolve
 * `puppeteer` and the Puppeteer worker resolve `@napi-rs/canvas`, and each would
 * then be charged for loading the module it does not use — which is the entire
 * figure under measurement.
 */

/** A measured span, in epoch milliseconds at `performance.now()` resolution. */
export interface StartupPhase {
  name: string;
  start: number;
  end: number;
}

export interface StartupWorkerResult {
  engine: 'og-engine' | 'puppeteer';
  scenarioSlug: string;
  /** Epoch ms at JS-runtime init; the parent subtracts its pre-spawn timestamp. */
  timeOrigin: number;
  /** First mark taken inside the worker, before any measured phase. */
  workerEntry: number;
  phases: StartupPhase[];
  /** Epoch ms at which the first image was in hand. */
  readyAt: number;
  /** Bytes of image actually produced, as proof the render really happened. */
  bytesOut: number;
  width: number;
  height: number;
}
