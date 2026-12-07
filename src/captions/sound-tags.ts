/**
 * Sound-tag captions ("[Taputusta]", "[Kellot]", ...): pigateway forwards the Auditor's sound classifier
 * as `sound.tag` start/end events. Only a start is captioned, with the label the Auditor chose. Off by default
 * (PUT /api/v1/captions/sounds {"enabled": true}). Stamped like speech: at + PITUBE_DELAY_MS + offset.
 */

import type { SoundTagCaptionSettings } from "./settings.js";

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
}

export class SoundTagCaptioner {
  constructor(private readonly options: SoundTagCaptionerOptions) {}

  onEvent(event: SoundTagEvent): void {
    if (event.event !== "start") return;
    if (!this.options.settings().enabled) return;
    const at = Date.parse(event.at);
    if (Number.isNaN(at)) return;
    void this.options.send(event.label, this.options.stampFor(at), {
      kind: "sound",
      tag: event.tag,
      labelLength: event.label.length,
    });
  }
}
