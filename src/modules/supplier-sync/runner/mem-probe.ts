import { Injectable } from '@nestjs/common';
import { emptyMemStats, type MemStats } from '../runs/run-state';

// The runner's own memory record of a run (plans/namez-business/
// PHASE4-DESIGN.md, 10.2): `process.memoryUsage()` is sampled every 5 s
// while a run executes and at every stage change, and the maxima are kept,
// per run and per stage, in whole megabytes only. One run at a time per
// process, so one instance serves the process. The sampling interval is the
// only timer it creates; it runs between `start` and `stop`, never at load,
// and is unref'd so it can never hold the process open.

export const MEM_SAMPLE_MS = 5_000;
/** Stage names kept per run (a stage name is ours, never supplier data). */
const STAGES_MAX = 24;
const STAGE_NAME_MAX = 32;
const MB = 1024 * 1024;

export type MemoryReader = () => Pick<
  NodeJS.MemoryUsage,
  'rss' | 'heapUsed' | 'external'
>;

const toMb = (bytes: number): number =>
  Number.isFinite(bytes) && bytes > 0 ? Math.round(bytes / MB) : 0;

@Injectable()
export class RunMemProbe {
  /** Overridden in specs. */
  read: MemoryReader = () => process.memoryUsage();
  private stats: MemStats | null = null;
  private stage: string | null = null;
  private timer: NodeJS.Timeout | null = null;

  /** Starts the record of a run (any record in hand is dropped). */
  start(sampleMs = MEM_SAMPLE_MS): void {
    this.clearTimer();
    this.stats = emptyMemStats();
    this.stage = null;
    this.sample();
    if (sampleMs > 0) {
      this.timer = setInterval(() => this.sample(), sampleMs);
      this.timer.unref?.();
    }
  }

  /** True between `start` and `stop`. */
  get active(): boolean {
    return this.stats !== null;
  }

  /**
   * The run entered a stage: samples now and attributes later samples to
   * it. A call outside a record does nothing (executors call it freely).
   */
  enter(stage: string): void {
    if (!this.stats) return;
    const name = String(stage).replace(/[^a-z0-9_.-]/gi, '_').slice(0, STAGE_NAME_MAX);
    if (!name) return;
    if (
      !Object.prototype.hasOwnProperty.call(this.stats.by_stage, name) &&
      Object.keys(this.stats.by_stage).length >= STAGES_MAX
    ) {
      // Too many stage names: the samples still count for the run.
      this.stage = null;
    } else {
      this.stage = name;
    }
    this.sample();
  }

  /** One sample into the maxima of the run and of the current stage. */
  sample(): void {
    const stats = this.stats;
    if (!stats) return;
    let usage: ReturnType<MemoryReader>;
    try {
      usage = this.read();
    } catch {
      return;
    }
    const rss = toMb(usage.rss);
    const heap = toMb(usage.heapUsed);
    const external = toMb(usage.external);
    stats.rss_max_mb = Math.max(stats.rss_max_mb, rss);
    stats.heap_max_mb = Math.max(stats.heap_max_mb, heap);
    stats.external_max_mb = Math.max(stats.external_max_mb, external);
    if (this.stage) {
      const s = Object.prototype.hasOwnProperty.call(stats.by_stage, this.stage)
        ? stats.by_stage[this.stage]
        : (stats.by_stage[this.stage] = { rss_max_mb: 0, heap_max_mb: 0 });
      s.rss_max_mb = Math.max(s.rss_max_mb, rss);
      s.heap_max_mb = Math.max(s.heap_max_mb, heap);
    }
  }

  /** Ends the record: one last sample, the timer cleared, the maxima. */
  stop(): MemStats {
    this.sample();
    this.clearTimer();
    const out = this.stats ?? emptyMemStats();
    this.stats = null;
    this.stage = null;
    return out;
  }

  private clearTimer(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
