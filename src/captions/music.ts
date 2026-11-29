/**
 * Music caption ("[Musiikkia]"), on by default (switch off with PUT /api/v1/captions/music).
 * pigateway forwards pivoice's music label as `sound.music` start/end. A start is sent as a caption only
 * after it has held for `minSeconds` (an `end` before that cancels it). The caption is stamped with the
 * same formula as speech: at + PITUBE_DELAY_MS + offset. Nothing is sent on end; the next spoken caption
 * simply follows. With repeatSeconds > 0 the caption repeats while the music lasts.
 * The detector is a spectral heuristic, not a trained model: keep this off until the logs show it is right.
 */

import type { GatewaySoundMusicEvent } from "../types.js";
import type { MusicCaptionSettings } from "./settings.js";

export interface MusicCaptionerOptions {
  settings: () => MusicCaptionSettings;
  /** Sends one caption at the given stamp. Resolves to false when not live. */
  send: (text: string, stampMs: number, meta: Record<string, unknown>) => Promise<boolean>;
  /** Stamp for a moment of pivoice's clock: at + delay + offset. */
  stampFor: (at: number) => number;
  now?: () => number;
}

export class MusicCaptioner {
  private active = false;
  private startedAt = 0;
  private holdTimer: ReturnType<typeof setTimeout> | null = null;
  private repeatTimer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly options: MusicCaptionerOptions) {}

  get isActive(): boolean {
    return this.active;
  }

  onEvent(event: GatewaySoundMusicEvent): void {
    if (event.state === "start") {
      if (this.active) return;
      const cfg = this.options.settings();
      if (!cfg.enabled) return;
      this.active = true;
      this.startedAt = event.at;
      this.holdTimer = setTimeout(() => {
        this.holdTimer = null;
        void this.emit(0);
        const repeat = this.options.settings().repeatSeconds;
        if (repeat > 0) {
          let k = 1;
          this.repeatTimer = setInterval(() => {
            if (!this.active) return;
            void this.emit(k++ * repeat * 1000);
          }, repeat * 1000);
          this.repeatTimer.unref?.();
        }
      }, cfg.minSeconds * 1000);
      this.holdTimer.unref?.();
      return;
    }
    // end
    this.active = false;
    if (this.holdTimer) {
      clearTimeout(this.holdTimer);
      this.holdTimer = null;
    }
    if (this.repeatTimer) {
      clearInterval(this.repeatTimer);
      this.repeatTimer = null;
    }
  }

  stop(): void {
    this.onEvent({ state: "end", at: this.startedAt });
  }

  private async emit(extraMs: number): Promise<void> {
    const cfg = this.options.settings();
    const stamp = this.options.stampFor(this.startedAt) + extraMs;
    await this.options.send(cfg.text, stamp, {
      kind: "music",
      startedAt: this.startedAt,
      textLength: cfg.text.length,
      repeat: extraMs > 0,
    });
  }
}
