/**
 * Caption processing pipeline: validation, time-sync delay, staleness filtering, and sequencing.
 *
 * Stamp of a caption: startedAt + PITUBE_DELAY_MS (env, 0) + runtime offset (API, default 0).
 * Clock sanity and staleness use startedAt / endedAt, never the stamp.
 */

import { LiveCaptionSender } from "./sender.js";
import { CaptionSendHealth } from "./send-health.js";
import type { CaptionStats, GatewayTranscriptEvent } from "../types.js";
import type { TimingLog } from "../timing-log.js";
import { textHash } from "../timing-log.js";
import type { CaptionSettingsHolder } from "./settings.js";
import type { CaptionArchive, CaptionSessionInfo } from "./archive.js";
import { captionTiming, type CaptionTiming } from "./timing.js";

const FIVE_MINUTES_MS = 5 * 60 * 1000;
const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;

export interface CaptionPipelineOptions {
  youtubeDelayMs?: number;
  /** Broadcast delay set in YouTube (ms), used for the timing margin. Default 30 s. */
  broadcastDelayMs?: number;
  staleCaptionMs?: number;
  now?: () => number;
  /** Runtime settings (offset). Without it the offset is 0. */
  settings?: CaptionSettingsHolder;
  timing?: TimingLog;
  /** Keeps every sent caption (as sent and as WebVTT). Errors never stop sending. */
  archive?: CaptionArchive;
}

export class CaptionPipeline {
  private sender: LiveCaptionSender | null = null;
  /** Whether captions are reaching YouTube (reported to pigateway; no extra calls). */
  readonly sendHealth = new CaptionSendHealth();
  private readonly youtubeDelayMs: number;
  /** Broadcast delay in YouTube, for the timing margin (PITUBE_BROADCAST_DELAY_MS; default 30 s). */
  private readonly broadcastDelayMs: number;
  private readonly staleCaptionMs: number;
  private readonly now: () => number;
  private readonly settings?: CaptionSettingsHolder;
  private readonly timing?: TimingLog;
  private readonly archive?: CaptionArchive;

  private currentEpoch: string | null = null;
  private lastSeq: number = -1;
  private droppedCount: number = 0;
  private recentFingerprints: Set<string> = new Set();

  constructor(options: CaptionPipelineOptions = {}) {
    this.youtubeDelayMs = options.youtubeDelayMs ?? 0;
    this.broadcastDelayMs = options.broadcastDelayMs ?? 30_000;
    this.staleCaptionMs = options.staleCaptionMs ?? 90000;
    this.now = options.now ?? Date.now;
    this.settings = options.settings;
    this.timing = options.timing;
    this.archive = options.archive;
  }

  /** `session` starts a new caption archive session (one per live sender). */
  setSender(sender: LiveCaptionSender | null, session?: CaptionSessionInfo): void {
    if (this.sender && this.sender !== sender) {
      this.sender.stop();
    }
    this.sender = sender;
    if (this.sender && !this.sender.running) {
      this.sender.start();
      void this.sender.syncClock().then((clock) => {
        if (clock) console.log(`pitube: YouTube clock offset ${clock.offsetMs} ms (rtt ${clock.rttMs} ms)`);
      });
    }
    if (this.sender && session) {
      this.archive?.startSession(session);
    }
  }

  get running(): boolean {
    return Boolean(this.sender?.running);
  }

  /** Runtime offset added to every caption stamp (ms). */
  getOffsetMs(): number {
    return this.settings?.get().offsetMs ?? 0;
  }

  /** Stamp for a caption that started at `startedAt` (epoch ms). */
  stampFor(startedAt: number): number {
    return startedAt + this.youtubeDelayMs + this.getOffsetMs();
  }

  /**
   * Process an incoming transcript event from pigateway.
   * Returns true if queued or dispatched, false if dropped.
   */
  async handleTranscript(transcript: GatewayTranscriptEvent): Promise<boolean> {
    const currentTime = this.now();
    const auditorSeq = transcript.auditorSeq ?? null;
    const hash = textHash(transcript.text);
    const base = {
      session: transcript.session,
      epoch: transcript.epoch,
      gatewaySeq: transcript.seq,
      auditorSeq,
      startedAt: transcript.startedAt,
      endedAt: transcript.endedAt,
      textLength: transcript.text.length,
      textHash: hash,
    };
    this.timing?.record("caption_in", { ...base, receivedAt: currentTime });
    const drop = (reason: string): false => {
      this.timing?.record("caption_drop", { reason, gatewaySeq: transcript.seq, auditorSeq, startedAt: transcript.startedAt, endedAt: transcript.endedAt });
      this.recordDrop();
      return false;
    };

    // 1. Gate: Discard if not currently live / sending
    if (!this.sender || !this.sender.running) {
      this.droppedCount++;
      this.timing?.record("caption_drop", { reason: "not_live", gatewaySeq: transcript.seq, auditorSeq, startedAt: transcript.startedAt, endedAt: transcript.endedAt });
      return false;
    }

    // 2. Epoch & sequence handling
    if (transcript.epoch !== this.currentEpoch) {
      this.currentEpoch = transcript.epoch;
      this.lastSeq = -1;
      this.recentFingerprints.clear();
    }

    // If sequence went backwards within same epoch, drop
    if (transcript.seq <= this.lastSeq) {
      return drop("seq");
    }

    // 3. Clock sanity check: reject if > 5m in future or > 24h in past
    if (
      transcript.startedAt > currentTime + FIVE_MINUTES_MS ||
      transcript.startedAt < currentTime - TWENTY_FOUR_HOURS_MS
    ) {
      return drop("clock");
    }

    // 4. Stale check: reject if endedAt is older than staleCaptionMs
    if (currentTime - transcript.endedAt > this.staleCaptionMs) {
      return drop("stale");
    }

    // 5. De-duplication fingerprint
    const fingerprint = `${transcript.session}:${transcript.startedAt}:${transcript.text}`;
    if (this.recentFingerprints.has(fingerprint)) {
      return drop("dup");
    }
    this.recentFingerprints.add(fingerprint);
    if (this.recentFingerprints.size > 200) {
      const first = this.recentFingerprints.values().next().value;
      if (first) this.recentFingerprints.delete(first);
    }

    // 6. Stamp: utterance start + PITUBE_DELAY_MS + runtime offset
    this.lastSeq = transcript.seq;
    return await this.sendCaption(transcript.text, this.stampFor(transcript.startedAt), {
      kind: "speech",
      gatewaySeq: transcript.seq,
      auditorSeq,
      startedAt: transcript.startedAt,
      endedAt: transcript.endedAt,
      receivedAt: transcript.receivedAt ?? null,
      auditorTiming: transcript.auditorTiming ?? null,
      sentToAuditorMs: transcript.sentToAuditorMs ?? null,
      session: transcript.session,
      textLength: transcript.text.length,
      textHash: hash,
    });
  }

  /**
   * Sends one caption with an explicit stamp (speech and music captions share this path).
   * Writes the caption_post timing record with the exact body timestamp.
   */
  async sendCaption(text: string, stampMs: number, meta: Record<string, unknown>): Promise<boolean> {
    if (!this.sender || !this.sender.running) return false;
    const sender = this.sender;
    const ok = await sender.send(text, stampMs);
    const last = sender.lastSend;
    this.sendHealth.record(ok, Date.now(), last?.statusCode ?? null, last?.error ?? null);
    const timing = meta.kind === "speech"
      ? captionTiming({
          startedAt: typeof meta.startedAt === "number" ? meta.startedAt : null,
          receivedAt: typeof meta.receivedAt === "number" ? meta.receivedAt : null,
          auditorTiming: (meta.auditorTiming as { queueMs: number; transcribeMs: number } | null) ?? null,
          sentToAuditorAt: typeof meta.sentToAuditorMs === "number" ? meta.sentToAuditorMs : null,
          postSentAt: last?.postSentAt ?? null,
          postAnsweredAt: last?.postAnsweredAt ?? null,
          ok,
          broadcastDelayMs: this.broadcastDelayMs,
        })
      : null;
    this.archive?.record({
      kind: typeof meta.kind === "string" ? meta.kind : "speech",
      sound: meta.kind === "sound" || meta.kind === "music",
      ...(typeof meta.tag === "string" ? { tag: meta.tag } : {}),
      text,
      ytSeq: last?.ytSeq ?? -1,
      bodyTimestamp: last?.bodyTimestamp ?? null,
      body: last ? `${last.bodyTimestamp}\n${text}\n` : null,
      stampMs,
      offsetMs: this.getOffsetMs(),
      delayMs: this.youtubeDelayMs,
      ok,
      statusCode: last?.statusCode ?? null,
      ...(last?.error ? { error: last.error } : {}),
      postSentAt: last?.postSentAt ?? null,
      postAnsweredAt: last?.postAnsweredAt ?? null,
      ...(typeof meta.gatewaySeq === "number" ? { gatewaySeq: meta.gatewaySeq } : {}),
      ...(meta.auditorSeq !== undefined ? { auditorSeq: meta.auditorSeq as number | null } : {}),
      ...(typeof meta.lagMs === "number" ? { lagMs: meta.lagMs } : {}),
      ...(typeof meta.startedAt === "number" ? { startedAt: meta.startedAt } : {}),
      ...(typeof meta.endedAt === "number" ? { endedAt: meta.endedAt } : {}),
      ...(timing ? { timing } : {}),
    });
    this.timing?.record("caption_post", {
      ...meta,
      stampMs,
      offsetMs: this.getOffsetMs(),
      delayMs: this.youtubeDelayMs,
      bodyTimestamp: last?.bodyTimestamp ?? null,
      ytSeq: last?.ytSeq ?? null,
      postSentAt: last?.postSentAt ?? null,
      postAnsweredAt: last?.postAnsweredAt ?? null,
      lagMs: last ? last.postSentAt - Number(meta.startedAt ?? last.postSentAt) : null,
      status: last?.statusCode ?? null,
      serverTimestamp: last?.serverTimestamp ?? null,
      ok,
      ...(last?.error ? { error: last.error } : {}),
    });
    return ok;
  }

  private recordDrop(): void {
    this.droppedCount++;
    this.sender?.recordDropped();
  }

  getStats(): CaptionStats {
    const base = this.sender
      ? this.sender.getStats()
      : { sent: 0, dropped: this.droppedCount, lastSentAt: null, lastError: null };
    return { ...base, offsetMs: this.getOffsetMs() };
  }

  stop(): void {
    if (this.sender) {
      this.sender.stop();
      this.sender = null;
    }
  }
}
