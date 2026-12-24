/**
 * Plain-words readiness of the selected YouTube broadcast, for the operator alert box (through pigateway).
 * Built only from what pitube already holds: the selected broadcast, the lifecycle state its own polling keeps,
 * the caption check of the list it already reads, and the stream health it already polls. No YouTube call here.
 */
import type { BroadcastSummary, BroadcastState, StreamHealth } from "./types.js";

export type BroadcastReadinessState = "none" | "not_ready" | "ready" | "live" | "ended" | "unknown";
export type EncoderSending = "sending" | "not_sending" | "unknown";

export interface BroadcastReadiness {
  state: BroadcastReadinessState;
  id: string | null;
  title: string | null;
  /** Scheduled start (ISO), or the actual start when it has begun. Null when unknown. */
  startsAt: string | null;
  /** Why it is not ready yet, in short plain words. Empty unless state is "not_ready". */
  missing: string[];
  /** Separate information, never a fault: the encoder usually starts sending just before the start. */
  encoder: EncoderSending;
}

export interface ReadinessInput {
  selected: BroadcastSummary | null;
  lifecycle: BroadcastState | string;
  streamHealth: StreamHealth | string;
}

const UPCOMING: ReadonlySet<string> = new Set(["ready", "testing", "created"]);

export function encoderSending(health: string): EncoderSending {
  if (health === "good" || health === "ok" || health === "bad") return "sending";
  if (health === "noData") return "not_sending";
  return "unknown";
}

/** The readiness of the selected broadcast. Ended and live are never shown as ready. */
export function broadcastReadiness(input: ReadinessInput): BroadcastReadiness {
  const { selected, lifecycle, streamHealth } = input;
  const encoder = encoderSending(streamHealth);
  if (!selected) {
    return { state: "none", id: null, title: null, startsAt: null, missing: [], encoder };
  }
  const base = {
    id: selected.id,
    title: selected.title ?? null,
    startsAt: selected.actualStartTime ?? selected.scheduledStartTime ?? null,
    encoder
  };
  if (lifecycle === "live") return { ...base, state: "live", missing: [] };
  if (lifecycle === "complete" || selected.status === "complete") return { ...base, state: "ended", missing: [] };
  if (!UPCOMING.has(String(lifecycle))) return { ...base, state: "unknown", missing: [] };

  const missing: string[] = [];
  if (!selected.streamId) missing.push("no stream bound yet");
  if (selected.captionsReady === undefined) missing.push("caption settings not checked");
  else if (selected.captionsReady === false) missing.push("caption settings not as pitube needs them");
  return { ...base, state: missing.length === 0 ? "ready" : "not_ready", missing };
}
