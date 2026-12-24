/**
 * Sound-tag captions ("[Taputusta]", "[Kellot]", ...): pigateway forwards the Auditor's sound classifier
 * as `sound.tag` start/end events. Only a start is captioned, with the label the Auditor chose. Off by default
 * (PUT /api/v1/captions/sounds {"enabled": true}). Stamped like speech: at + PITUBE_DELAY_MS + offset.
 *
 * Guards for YouTube (which refused late, out-of-order and repeated sound captions on 2026-12-24):
 * - a label that is older than SOUND_MAX_AGE_MS when it arrives is stamped at the time it is sent;
 * - stamps of sound captions only ever go forward (each one at least 1 ms after the previous);
 * - the same tag is captioned at most once per SOUND_MIN_INTERVAL_MS (no flood during long sounds);
 * - a label equal to pitube's own music caption is skipped while that caption is on.
 * Speech captions are not touched by these rules.
 */

import type { SoundTagCaptionSettings } from "./settings.js";

export const SOUND_MAX_AGE_MS = 15_000;
export const SOUND_MIN_INTERVAL_MS = 20_000;

export interface SoundTagEvent {
  event: "start" | "end";
  tag: string;
  label: string;
  at: string;
}

export interface SoundTagCaptionerOptions {
  settings: () => SoundTagCaptionSettings;
  send: (text: string, stampMs: number, meta: Record<string, unknown>) => Promise<boolean>;
  /** Stamp for a moment of the capture clock (epoch ms): at + delay + offset. */
  stampFor: (at: number) => number;
  /** Text of pitube's own music caption while it is on, else null. */
  musicText?: () => string | null;
  now?: () => number;
  maxAgeMs?: number;
  minIntervalMs?: number;
}

export class SoundTagCaptioner {
  private lastStamp: number | null = null;
  private readonly lastSentByTag = new Map<string, number>();

  constructor(private readonly options: SoundTagCaptionerOptions) {}

  onEvent(event: SoundTagEvent): void {
    if (event.event !== "start") return;
    if (!this.options.settings().enabled) return;
    const original = Date.parse(event.at);
    if (Number.isNaN(original)) return;

    const now = this.options.now?.() ?? Date.now();
    const minInterval = this.options.minIntervalMs ?? SOUND_MIN_INTERVAL_MS;
    const lastSent = this.lastSentByTag.get(event.tag);
    if (lastSent !== undefined && now - lastSent < minInterval) return;

    const music = this.options.musicText?.() ?? null;
    if (music !== null && event.label.trim() === music.trim()) return;

    const maxAge = this.options.maxAgeMs ?? SOUND_MAX_AGE_MS;
    const at = now - original > maxAge ? now : original;
    let stamp = this.options.stampFor(at);
    if (this.lastStamp !== null && stamp <= this.lastStamp) stamp = this.lastStamp + 1;
    this.lastStamp = stamp;
    this.lastSentByTag.set(event.tag, now);

    void this.options.send(event.label, stamp, {
      kind: "sound",
      tag: event.tag,
      labelLength: event.label.length,
      lagMs: now - original,
    });
  }
}
