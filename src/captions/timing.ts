/**
 * Per-caption timing block and per-broadcast summary.
 *
 * Clocks: pivoice, pigateway and pitube run on the Pi, so their times (spokenAt, receivedByPiAt,
 * sentToYouTubeAt, acceptedAt) are one clock. The auditor runs on another computer: only its
 * durations (queue, transcribe) are used here, never its clock.
 *
 * youtubeMarginMs = broadcastDelayMs - (acceptedAt - spokenAt). It is an estimate: the configured
 * broadcast delay is used, and the encoder's and YouTube's own delays are not included. It goes
 * negative when YouTube accepted the text later than the delay allows.
 */

export interface CaptionTiming {
  /** Speech start (pivoice capture clock, epoch ms). Null for captions without a start. */
  spokenAt: number | null;
  /** When pigateway took the transcript in (epoch ms, Pi clock). */
  receivedByPiAt: number | null;
  /** Auditor queue wait and transcribe time in ms (auditor clock durations). */
  auditorQueueMs: number | null;
  auditorTranscribeMs: number | null;
  /** When pivoice sent the POST with the utterance's last sound (pivoice clock = Pi clock, epoch ms). */
  sentToAuditorAt: number | null;
  /** Speech start to that send (ms): how long before the sound left pivoice. */
  sentToAuditorLagMs: number | null;
  /** When the POST to YouTube was sent and answered (epoch ms, Pi clock). */
  sentToYouTubeAt: number | null;
  acceptedAt: number | null;
  /** Broadcast delay the margin is measured against (ms). */
  broadcastDelayMs: number;
  /** Pi time from speech start to receipt (ms). */
  piReceiveLagMs: number | null;
  /** Time from receipt to YouTube's send (ms). */
  piSendLagMs: number | null;
  /** Estimated YouTube delay still left when the text was accepted (ms). Negative = late. */
  youtubeMarginMs: number | null;
}

export interface CaptionTimingInput {
  startedAt?: number | null;
  receivedAt?: number | null;
  auditorTiming?: { queueMs: number; transcribeMs: number } | null;
  sentToAuditorAt?: number | null;
  postSentAt?: number | null;
  postAnsweredAt?: number | null;
  ok: boolean;
  broadcastDelayMs: number;
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

export function captionTiming(input: CaptionTimingInput): CaptionTiming {
  const spokenAt = num(input.startedAt);
  const receivedByPiAt = num(input.receivedAt);
  const sentToYouTubeAt = num(input.postSentAt);
  const sentToAuditorAt = num(input.sentToAuditorAt);
  const acceptedAt = input.ok ? num(input.postAnsweredAt) : null;
  const diff = (a: number | null, b: number | null) => (a === null || b === null ? null : a - b);
  return {
    spokenAt,
    receivedByPiAt,
    auditorQueueMs: input.auditorTiming ? input.auditorTiming.queueMs : null,
    auditorTranscribeMs: input.auditorTiming ? input.auditorTiming.transcribeMs : null,
    sentToAuditorAt,
    sentToAuditorLagMs: diff(sentToAuditorAt, spokenAt),
    sentToYouTubeAt,
    acceptedAt,
    broadcastDelayMs: input.broadcastDelayMs,
    piReceiveLagMs: diff(receivedByPiAt, spokenAt),
    piSendLagMs: diff(sentToYouTubeAt, receivedByPiAt),
    youtubeMarginMs: acceptedAt === null || spokenAt === null ? null : input.broadcastDelayMs - (acceptedAt - spokenAt),
  };
}

export interface StepSummary {
  count: number;
  median: number | null;
  worst: number | null;
  p95: number | null;
}

/** Nearest-rank percentile of already sorted values. */
function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1] ?? null;
}

function stepSummary(values: number[], worstIsMax: boolean): StepSummary {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    count: sorted.length,
    median: percentile(sorted, 50),
    worst: sorted.length === 0 ? null : worstIsMax ? (sorted[sorted.length - 1] ?? null) : (sorted[0] ?? null),
    p95: percentile(sorted, 95),
  };
}

export interface TimingSummary {
  captions: number;
  piReceiveLagMs: StepSummary;
  piSendLagMs: StepSummary;
  sentToAuditorLagMs: StepSummary;
  auditorQueueMs: StepSummary;
  auditorTranscribeMs: StepSummary;
  /** Worst = smallest margin left (the lowest value). */
  youtubeMarginMs: StepSummary;
}

export function summarizeTiming(rows: CaptionTiming[]): TimingSummary {
  const pick = (f: (r: CaptionTiming) => number | null) => rows.map(f).filter((v): v is number => v !== null);
  return {
    captions: rows.length,
    piReceiveLagMs: stepSummary(pick((r) => r.piReceiveLagMs), true),
    piSendLagMs: stepSummary(pick((r) => r.piSendLagMs), true),
    sentToAuditorLagMs: stepSummary(pick((r) => r.sentToAuditorLagMs), true),
    auditorQueueMs: stepSummary(pick((r) => r.auditorQueueMs), true),
    auditorTranscribeMs: stepSummary(pick((r) => r.auditorTranscribeMs), true),
    youtubeMarginMs: stepSummary(pick((r) => r.youtubeMarginMs), false),
  };
}

/** Optional env: PITUBE_BROADCAST_DELAY_MS, the broadcast delay set in YouTube (default 30 s). */
export function broadcastDelayFromEnv(env: NodeJS.ProcessEnv): number {
  const n = Number(env.PITUBE_BROADCAST_DELAY_MS);
  return Number.isFinite(n) && n >= 0 ? n : 30_000;
}
