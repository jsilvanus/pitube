/**
 * Timing log: one JSON record per caption event, written as a `timing {...}` line and kept in a ring.
 * Off by default. Switchable at runtime (PUT /api/v1/logging) and switched off again after a TTL.
 * Records never contain caption text: only its length and an 8-hex-digit sha1 (textHash).
 */

import { createHash } from "node:crypto";

export const TIMING_DEFAULT_TTL_MINUTES = 240;
export const TIMING_MIN_TTL_MINUTES = 1;
export const TIMING_MAX_TTL_MINUTES = 1440;
const RING_SIZE = 1000;
const MAX_PER_SECOND = 10;
const MAX_RECORD_BYTES = 1024;

export interface TimingState {
  timing: boolean;
  /** ISO time when timing switches itself off; null while off. */
  until: string | null;
  /** Records skipped by the rate cap or the ring since start (rate cap only, see `dropped`). */
  dropped: number;
  /** Records written since start. */
  records: number;
}

export interface TimingLogOptions {
  app: string;
  /** Startup state (from env). */
  enabled?: boolean;
  now?: () => number;
  write?: (line: string) => void;
}

export function validTtlMinutes(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isInteger(value)) return null;
  if (value < TIMING_MIN_TTL_MINUTES || value > TIMING_MAX_TTL_MINUTES) return null;
  return value;
}

export function textHash(text: string): string {
  return createHash("sha1").update(text, "utf8").digest("hex").slice(0, 8);
}

export class TimingLog {
  readonly app: string;
  private timing = false;
  private untilMs: number | null = null;
  private ttlMinutes = TIMING_DEFAULT_TTL_MINUTES;
  private droppedCount = 0;
  private recordCount = 0;
  private readonly ring: Record<string, unknown>[] = [];
  private windowSecond = 0;
  private windowCount = 0;
  private readonly now: () => number;
  private readonly write: (line: string) => void;

  constructor(options: TimingLogOptions) {
    this.app = options.app;
    this.now = options.now ?? Date.now;
    this.write = options.write ?? ((line) => console.log(line));
    if (options.enabled) this.setState({ timing: true });
  }

  /** Whether records are being kept now. Switches itself off when the TTL has passed. */
  isOn(): boolean {
    if (this.timing && this.untilMs !== null && this.now() >= this.untilMs) {
      this.timing = false;
      this.untilMs = null;
      this.write(`timing log turned off (ttl) app=${this.app}`);
    }
    return this.timing;
  }

  setState(change: { timing: boolean; ttlMinutes?: number }): TimingState {
    if (change.timing) {
      if (change.ttlMinutes !== undefined) this.ttlMinutes = change.ttlMinutes;
      this.timing = true;
      this.untilMs = this.now() + this.ttlMinutes * 60_000;
      this.write(`timing log on app=${this.app} ttl=${this.ttlMinutes}min`);
    } else {
      if (this.timing) this.write(`timing log off app=${this.app}`);
      this.timing = false;
      this.untilMs = null;
    }
    return this.state();
  }

  state(): TimingState {
    this.isOn();
    return {
      timing: this.timing,
      until: this.untilMs === null ? null : new Date(this.untilMs).toISOString(),
      dropped: this.droppedCount,
      records: this.recordCount,
    };
  }

  /** Writes one record if timing is on, rate cap allows it. Fields must not contain caption text. */
  record(stage: string, fields: Record<string, unknown> = {}): void {
    if (!this.isOn()) return;
    const at = this.now();
    const second = Math.floor(at / 1000);
    if (second !== this.windowSecond) {
      this.windowSecond = second;
      this.windowCount = 0;
    }
    if (this.windowCount >= MAX_PER_SECOND) {
      this.droppedCount++;
      return;
    }
    this.windowCount++;

    let record: Record<string, unknown> = { app: this.app, stage, at, ...fields };
    let line = `timing ${JSON.stringify(record)}`;
    if (line.length > MAX_RECORD_BYTES) {
      record = { app: this.app, stage, at, truncated: true };
      line = `timing ${JSON.stringify(record)}`;
    }
    this.recordCount++;
    this.ring.push(record);
    if (this.ring.length > RING_SIZE) this.ring.shift();
    this.write(line);
  }

  /** Records at or after `since` (epoch ms), oldest first, at most `limit` (the newest ones). */
  records(options: { since?: number; limit?: number } = {}): Record<string, unknown>[] {
    const since = options.since ?? 0;
    const limit = Math.min(Math.max(options.limit ?? 200, 1), RING_SIZE);
    const matching = this.ring.filter((r) => Number(r.at) >= since);
    return matching.slice(Math.max(0, matching.length - limit));
  }
}
