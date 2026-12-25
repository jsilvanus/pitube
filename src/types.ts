import type { CaptionSendHealthSnapshot } from "./captions/send-health.js";
import type { BroadcastReadiness } from "./broadcast-readiness.js";
import type { BroadcastSettings } from "./youtube/types.js";
/**
 * Core domain types for pitube.
 */

export type BroadcastPrivacy = "public" | "unlisted" | "private";

export type BroadcastState = "ready" | "testing" | "live" | "complete" | "idle";

export type CoordinatorMode = "off" | "on_staging" | "on_live" | "auto";

export type StreamHealth = "good" | "ok" | "bad" | "noData" | "unknown";

export interface BroadcastSummary {
  id: string;
  title: string;
  description?: string;
  scheduledStartTime?: string;
  actualStartTime?: string;
  privacy: BroadcastPrivacy;
  status: BroadcastState;
  embedUrl: string;
  /** Public watch page, https://www.youtube.com/watch?v=<id>. */
  watchUrl?: string;
  streamId?: string;
  /** True when YouTube requires the testing state before live. */
  monitorStream?: boolean;
  /** Set from the list that is already read: true when the caption settings match what pitube needs. */
  captionsReady?: boolean;
}

/** Result of setting a video's language (snippet.defaultLanguage / defaultAudioLanguage). */
export interface BroadcastLanguage {
  id: string;
  language: string;
  audioLanguage: string;
}

/** A YouTube liveStream (ingest). Never carries the stream key or ingestion URL. */
export interface StreamSummary {
  id: string;
  title: string;
  ingestionType?: string;
  resolution?: string;
  streamStatus?: string;
  health: StreamHealth;
  selected: boolean;
}

export interface AdHocBroadcastInput extends Omit<BroadcastSettings, "title"> {
  title: string;
  /** Select the new broadcast right away (default true). */
  autoSelect?: boolean;
  /** Language tag for the video; default PITUBE_BROADCAST_LANGUAGE (fi). */
  language?: string;
}

/** Transcript payload received from pigateway SSE */
export interface GatewayTranscriptEvent {
  epoch: string;
  seq: number;
  session: string;
  language: string;
  text: string;
  startedAt: number;
  endedAt: number;
  source: string;
  /** Auditor's own sequence number for this utterance (pigateway, additive; absent on older gateways). */
  auditorSeq?: number | null;
  /** Epoch ms when pigateway took the transcript in (Pi clock; optional). */
  receivedAt?: number;
  /** The auditor's queue and transcribe durations in ms (auditor clock; optional). */
  auditorTiming?: { queueMs: number; transcribeMs: number } | null;
  /** Client (pivoice) clock, epoch ms: when the POST with the utterance's last sound was sent (optional). */
  sentToAuditorMs?: number | null;
}

/** pigateway `sound.music` event: the music detector changed state. `at` is pivoice's capture clock (ms). */
export interface GatewaySoundMusicEvent {
  state: "start" | "end";
  at: number;
  confidence?: number;
}

/** Status record sent to pigateway PUT /api/v1/youtube/status */
export interface GatewayYoutubeStatusPayload {
  state: "live" | "offline" | "unknown";
  detail?: string;
  broadcastId?: string | null;
  title?: string | null;
  lifecycleState?: BroadcastState;
  /** Readiness of the selected broadcast (see broadcast-readiness.ts). */
  broadcast?: BroadcastReadiness;
  /** Whether captions reach YouTube (see captions/send-health.ts). */
  captionSend?: CaptionSendHealthSnapshot;
  checkedAt: number;
  ttlMs: number;
}

export interface CaptionStats {
  sent: number;
  dropped: number;
  lastSentAt: number | null;
  lastError: string | null;
  /** Runtime offset added to caption stamps (ms). */
  offsetMs?: number;
}

export interface PitubeStatus {
  service: "pitube";
  state: BroadcastState;
  level: "idle" | "upcoming" | "testing" | "live" | "unhealthy" | "ended";
  mode: CoordinatorMode;
  selectedBroadcast: BroadcastSummary | null;
  streamHealth: StreamHealth;
  captions: CaptionStats;
  gateway: {
    connected: boolean;
    lastEventAt: number | null;
    epoch: string | null;
  };
}
