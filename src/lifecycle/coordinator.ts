/**
 * Lifecycle coordinator for YouTube broadcasts, stream key resolution, health monitoring, and caption gating.
 */

import { YouTubeClient } from "../youtube/client.js";
import { CaptionPipeline } from "../captions/pipeline.js";
import { LiveCaptionSender } from "../captions/sender.js";
import { randomBytes } from "node:crypto";
import type { EventBus } from "../events.js";
import type { StateStore } from "../state.js";
import type { EncoderClient } from "../encoder/client.js";
import type { BroadcastSettings, LiveStreamResource } from "../youtube/types.js";
import type {
  BroadcastLanguage,
  BroadcastPrivacy,
  StreamSummary,
  AdHocBroadcastInput,
  BroadcastState,
  BroadcastSummary,
  CaptionStats,
  CoordinatorMode,
  PitubeStatus,
  StreamHealth,
} from "../types.js";

const SIX_HOURS_MS = 6 * 60 * 60 * 1000;

export interface LifecycleCoordinatorOptions {
  client?: YouTubeClient;
  captionPipeline: CaptionPipeline;
  captionBaseUrl?: string;
  fallbackStreamKey?: string | null;
  /** liveStream id to use for every broadcast (PITUBE_STREAM_ID). */
  streamId?: string | null;
  stateStore?: StateStore;
  encoder?: EncoderClient;
  events?: EventBus;
  /** Ending needs a confirmToken from stopRequest() (PITUBE_REQUIRE_STOP_CONFIRM). */
  requireStopConfirm?: boolean;
  confirmTtlMs?: number;
  /** Language tag set on each new broadcast's video (null: leave YouTube's default). */
  broadcastLanguage?: string | null;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** How long to wait for YouTube to report the testing state (default 90 s). */
  testingTimeoutMs?: number;
  pollMs?: number;
  initialMode?: CoordinatorMode;
  autoPollMs?: number;
}

export type StartTarget = "testing" | "live";
export type StatusLevel = "idle" | "upcoming" | "testing" | "live" | "unhealthy" | "ended";

export class LifecycleCoordinator {
  private readonly client?: YouTubeClient;
  private readonly captionPipeline: CaptionPipeline;
  private readonly captionBaseUrl?: string;
  private readonly fallbackStreamKey?: string | null;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly configuredStreamId: string | null;
  private readonly stateStore?: StateStore;
  private readonly encoder?: EncoderClient;
  private readonly testingTimeoutMs: number;
  private readonly pollMs: number;
  private ingestAddress: string | null = null;
  private readonly events?: EventBus;
  private readonly requireStopConfirm: boolean;
  private readonly broadcastLanguage: string | null;
  private readonly confirmTtlMs: number;
  private stopToken: { token: string; broadcastId: string; expiresAt: number } | null = null;
  private lastSnapshot = { level: "idle" as StatusLevel, mode: "auto" as CoordinatorMode, broadcastId: null as string | null, state: "idle" as string, health: "unknown" as string };

  private state: BroadcastState = "idle";
  private selectedBroadcast: BroadcastSummary | null = null;
  private boundStreamKey: string | null = null;
  private streamHealth: StreamHealth = "unknown";
  private healthTimer: ReturnType<typeof setInterval> | null = null;
  private mode: CoordinatorMode = "auto";
  private readonly autoPollMs: number;
  private autoPollTimer: ReturnType<typeof setInterval> | null = null;
  private isFollowerPolling = false;

  constructor(options: LifecycleCoordinatorOptions) {
    this.client = options.client;
    this.captionPipeline = options.captionPipeline;
    this.captionBaseUrl = options.captionBaseUrl;
    this.fallbackStreamKey = options.fallbackStreamKey;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.configuredStreamId = options.streamId ?? null;
    this.stateStore = options.stateStore;
    this.encoder = options.encoder;
    this.testingTimeoutMs = options.testingTimeoutMs ?? 90_000;
    this.pollMs = options.pollMs ?? 2_000;
    this.events = options.events;
    this.requireStopConfirm = options.requireStopConfirm ?? false;
    this.broadcastLanguage = options.broadcastLanguage ?? null;
    this.confirmTtlMs = options.confirmTtlMs ?? 60_000;
    this.mode = options.initialMode ?? "auto";
    this.autoPollMs = options.autoPollMs ?? 60_000;
    if (this.mode === "auto") {
      this.startAutoPolling();
    }
  }

  /** idle | upcoming | testing | live | unhealthy | ended, for the status endpoint and events. */
  getLevel(): StatusLevel {
    if (!this.selectedBroadcast) return "idle";
    if (this.state === "live") {
      return this.streamHealth === "bad" || this.streamHealth === "noData" ? "unhealthy" : "live";
    }
    if (this.state === "testing") return "testing";
    if (this.state === "complete") return "ended";
    return "upcoming";
  }

  /** Publish status, broadcast.status and stream.health events when something changed. */
  private emitChanges(): void {
    if (!this.events) return;
    const next = {
      level: this.getLevel(),
      mode: this.mode,
      broadcastId: this.selectedBroadcast?.id ?? null,
      state: this.state as string,
      health: this.streamHealth as string,
    };
    const prev = this.lastSnapshot;
    this.lastSnapshot = next;
    if (next.broadcastId !== prev.broadcastId || next.state !== prev.state) {
      this.events.publish("broadcast.status", { id: next.broadcastId, state: next.state });
    }
    if (next.health !== prev.health) this.events.publish("stream.health", { health: next.health });
    if (next.level !== prev.level) this.events.publish("status", { level: next.level, live: next.state === "live" });
    if (next.mode !== prev.mode) this.events.publish("mode", { mode: next.mode });
  }

  getState(): BroadcastState {
    return this.state;
  }

  getMode(): CoordinatorMode {
    return this.mode;
  }

  async setMode(nextMode: CoordinatorMode): Promise<{ mode: CoordinatorMode; state: BroadcastState }> {
    if (nextMode === "off") {
      this.stopAutoPolling();
      this.mode = "off";
      if (this.selectedBroadcast && (this.state === "live" || this.state === "testing")) {
        try {
          const confirmToken = this.requireStopConfirm ? this.stopRequest().confirmToken : undefined;
          await this.stopBroadcast(confirmToken);
        } catch {
          this.captionPipeline.stop();
          this.stopHealthPolling();
          this.state = "idle";
          this.selectedBroadcast = null;
        }
      } else {
        this.captionPipeline.stop();
        this.stopHealthPolling();
        this.state = "idle";
        this.selectedBroadcast = null;
      }
      this.emitChanges();
      return { mode: this.mode, state: this.state };
    }

    if (nextMode === "on_staging") {
      this.stopAutoPolling();
      this.mode = "on_staging";
      if (!this.selectedBroadcast) {
        try {
          await this.selectBroadcast("auto");
        } catch {
          // If auto broadcast not found, keep whatever state
        }
      }
      if (this.selectedBroadcast && this.state !== "testing") {
        if (this.state === "ready") {
          await this.startBroadcast("testing");
        } else if (this.state === "live") {
          this.captionPipeline.stop();
        }
      } else {
        this.captionPipeline.stop();
      }
      this.emitChanges();
      return { mode: this.mode, state: this.state };
    }

    if (nextMode === "on_live") {
      this.stopAutoPolling();
      this.mode = "on_live";
      if (!this.selectedBroadcast) {
        try {
          await this.selectBroadcast("auto");
        } catch {
          // If auto broadcast not found, keep whatever state
        }
      }
      if (this.selectedBroadcast && this.state !== "live") {
        await this.startBroadcast("live");
      } else if (this.selectedBroadcast && this.state === "live") {
        if (this.boundStreamKey) {
          this.setupCaptionSender(this.boundStreamKey);
        }
      }
      this.emitChanges();
      return { mode: this.mode, state: this.state };
    }

    if (nextMode === "auto") {
      this.mode = "auto";
      this.startAutoPolling();
      await this.pollFollower();
      this.emitChanges();
      return { mode: this.mode, state: this.state };
    }

    throw new Error(`Invalid mode: ${String(nextMode)}`);
  }

  startAutoPolling(): void {
    this.stopAutoPolling();
    const poll = async () => {
      try {
        await this.pollFollower();
      } catch {
        // ignore background poll errors
      }
    };
    this.autoPollTimer = setInterval(poll, this.autoPollMs);
    this.autoPollTimer.unref?.();
  }

  stopAutoPolling(): void {
    if (this.autoPollTimer) {
      clearInterval(this.autoPollTimer);
      this.autoPollTimer = null;
    }
  }

  async pollFollower(): Promise<void> {
    if (this.mode !== "auto" || !this.client || this.isFollowerPolling) return;
    this.isFollowerPolling = true;
    try {
      if (this.state === "live" || this.state === "testing") {
        if (!this.selectedBroadcast) return;
        const current = await this.client.getBroadcast(this.selectedBroadcast.id);
        if (!current) return;

        if (current.status === "complete") {
          this.captionPipeline.stop();
          this.stopHealthPolling();
          this.stateStore?.clear();
          const ended = this.selectedBroadcast;
          this.selectedBroadcast = null;
          this.boundStreamKey = null;
          this.ingestAddress = null;
          this.state = "idle";
          this.events?.publish("broadcast.transition", { id: ended.id, to: "complete" });
          this.emitChanges();
        } else if (current.status === "live" && this.state === "testing") {
          this.state = "live";
          this.selectedBroadcast.status = "live";
          if (this.boundStreamKey) {
            this.setupCaptionSender(this.boundStreamKey);
          }
          this.events?.publish("broadcast.transition", { id: this.selectedBroadcast.id, to: "live" });
          this.emitChanges();
        } else if (current.status !== this.state) {
          this.state = current.status;
          this.selectedBroadcast.status = current.status;
          this.emitChanges();
        }
      } else {
        if (this.selectedBroadcast) {
          const current = await this.client.getBroadcast(this.selectedBroadcast.id);
          if (current) {
            if (current.status === "live") {
              this.state = "live";
              this.selectedBroadcast.status = "live";
              if (this.boundStreamKey) {
                this.setupCaptionSender(this.boundStreamKey);
              }
              this.startHealthPolling();
              this.events?.publish("broadcast.transition", { id: this.selectedBroadcast.id, to: "live" });
              this.emitChanges();
              return;
            } else if (current.status === "testing") {
              this.state = "testing";
              this.selectedBroadcast.status = "testing";
              this.captionPipeline.stop();
              this.startHealthPolling();
              this.events?.publish("broadcast.transition", { id: this.selectedBroadcast.id, to: "testing" });
              this.emitChanges();
              return;
            }
          }
        }

        const activeList = await this.client.listBroadcasts("active");
        const target = activeList.find((b) => b.status === "live") ?? activeList.find((b) => b.status === "testing");
        if (target) {
          this.adopt(target);
          await this.resolveStreamKey(target);
          this.state = target.status;
          if (target.status === "live") {
            if (this.boundStreamKey) {
              this.setupCaptionSender(this.boundStreamKey);
            }
          } else {
            this.captionPipeline.stop();
          }
          this.startHealthPolling();
          this.events?.publish("broadcast.transition", { id: target.id, to: target.status });
          this.emitChanges();
        }
      }
    } finally {
      this.isFollowerPolling = false;
    }
  }

  getSelectedBroadcast(): BroadcastSummary | null {
    return this.selectedBroadcast;
  }

  getStreamHealth(): StreamHealth {
    return this.streamHealth;
  }

  getCaptionsStats(): CaptionStats {
    return this.captionPipeline.getStats();
  }

  /**
   * List upcoming broadcasts on the channel.
   */
  async listUpcomingBroadcasts(
    status: "upcoming" | "active" | "completed" | "all" = "upcoming"
  ): Promise<BroadcastSummary[]> {
    if (!this.client) {
      if (this.selectedBroadcast) return [this.selectedBroadcast];
      return [];
    }
    return await this.client.listBroadcasts(status);
  }

  /** List the channel's liveStreams (ingests). The key and ingestion address are never included. */
  async listStreams(): Promise<StreamSummary[]> {
    if (!this.client) return [];
    const streams = await this.client.listStreams();
    const selectedId = this.selectedBroadcast?.streamId ?? this.configuredStreamId;
    return streams.map((stream) => ({
      id: stream.id,
      title: stream.snippet?.title ?? "",
      ingestionType: stream.cdn?.ingestionType,
      resolution: stream.cdn?.resolution,
      streamStatus: stream.status?.streamStatus,
      health: this.healthOf(stream),
      selected: stream.id === selectedId,
    }));
  }

  async createStream(title: string): Promise<StreamSummary> {
    if (!this.client) throw new Error("YouTube is not configured");
    const stream = await this.client.createStream(title);
    return {
      id: stream.id,
      title: stream.snippet?.title ?? title,
      ingestionType: stream.cdn?.ingestionType,
      resolution: stream.cdn?.resolution,
      streamStatus: stream.status?.streamStatus,
      health: this.healthOf(stream),
      selected: false,
    };
  }

  private healthOf(stream: LiveStreamResource): StreamHealth {
    const health = stream.status?.healthStatus?.status;
    if (health) return health;
    if (stream.status?.streamStatus === "active") return "good";
    if (stream.status?.streamStatus === "inactive" || stream.status?.streamStatus === "ready") return "noData";
    return "unknown";
  }

  /**
   * Select a broadcast by ID or "auto" (finds nearest broadcast within 6 hours).
   */
  async selectBroadcast(idOrAuto: string): Promise<BroadcastSummary> {
    if (!this.client) {
      // Mock / fallback mode with static stream key
      const mock: BroadcastSummary = {
        id: idOrAuto === "auto" ? "fallback_live" : idOrAuto,
        title: "Default Live Stream",
        privacy: "public",
        status: "ready",
        embedUrl: `https://www.youtube.com/embed/${idOrAuto}`,
      };
      this.selectedBroadcast = mock;
      this.state = "ready";
      this.setupCaptionSender(this.fallbackStreamKey || "default_stream_key");
      return mock;
    }

    let target: BroadcastSummary | null = null;

    if (idOrAuto === "auto") {
      const items = await this.client.listUpcomingBroadcasts();
      const currentTime = this.now();

      // Find closest broadcast within 6 hours
      let closestDiff = Infinity;
      for (const item of items) {
        if (!item.scheduledStartTime) continue;
        const time = new Date(item.scheduledStartTime).getTime();
        const diff = Math.abs(time - currentTime);
        if (diff <= SIX_HOURS_MS && diff < closestDiff) {
          closestDiff = diff;
          target = item;
        }
      }

      if (!target) {
        throw new Error("No upcoming broadcast within 6 hours of now; select one by id");
      }
    } else {
      target = await this.client.getBroadcast(idOrAuto);
      if (!target) {
        throw new Error(`Broadcast not found: ${idOrAuto}`);
      }
    }

    this.adopt(target);
    await this.resolveStreamKey(target);
    this.afterAdopt(target);
    this.emitChanges();

    return target;
  }

  /**
   * Create an ad-hoc live broadcast and select it immediately.
   */
  async createAdHocBroadcast(input: AdHocBroadcastInput): Promise<BroadcastSummary & { warning?: string }> {
    if (!this.client) {
      const mock: BroadcastSummary = {
        id: `adhoc_${Date.now()}`,
        title: input.title,
        privacy: input.privacy || "unlisted",
        status: "ready",
        embedUrl: `https://www.youtube.com/embed/adhoc_${Date.now()}`,
      };
      this.selectedBroadcast = mock;
      this.state = "ready";
      this.setupCaptionSender(this.fallbackStreamKey || "default_stream_key");
      return mock;
    }

    const { autoSelect: _autoSelect, language: _language, ...settings } = input;
    const created = await this.client.createBroadcast({
      ...settings,
      title: input.title,
      privacy: input.privacy || "unlisted",
    });

    // The language is a second call on the video. A failure keeps the broadcast and is reported in `warning`.
    const language = input.language ?? this.broadcastLanguage;
    let warning: string | undefined;
    if (language) {
      try {
        await this.client.setVideoLanguage(created.id, { defaultLanguage: language, defaultAudioLanguage: language });
      } catch (err: unknown) {
        warning = `broadcast created, but its language was not set: ${err instanceof Error ? err.message : String(err)}`;
      }
    }

    if (input.autoSelect === false) {
      return warning ? { ...created, warning } : created;
    }

    this.adopt(created);
    // Bind a stream to the newly created broadcast
    await this.resolveStreamKey(created);
    this.afterAdopt(created);
    this.emitChanges();

    return warning ? { ...created, warning } : created;
  }

  /** Set the language of a broadcast's video (metadata language and audio language; audio defaults to the language). */
  async setLanguage(language: string, audioLanguage: string | undefined, broadcastId?: string): Promise<BroadcastLanguage> {
    const id = broadcastId || this.selectedBroadcast?.id;
    if (!id) throw new Error("No broadcast selected");
    if (!this.client) throw new Error("YouTube is not configured");
    const audio = audioLanguage ?? language;
    await this.client.setVideoLanguage(id, { defaultLanguage: language, defaultAudioLanguage: audio });
    return { id, language, audioLanguage: audio };
  }

  /**
   * Take a broadcast as the selected one. A different broadcast than before resets the key and health.
   */
  private adopt(target: BroadcastSummary): void {
    if (this.selectedBroadcast?.id !== target.id) {
      this.boundStreamKey = null;
      this.ingestAddress = null;
      this.captionPipeline.stop();
      this.stopHealthPolling();
    }
    this.selectedBroadcast = target;
    this.state = target.status;
  }

  /** Health is polled from selection on, so the operator sees the encoder before going live. */
  private afterAdopt(target: BroadcastSummary): void {
    if (target.status === "live") {
      if (this.boundStreamKey) this.setupCaptionSender(this.boundStreamKey);
    }
    this.startHealthPolling();
  }

  /**
   * Move the selected broadcast towards live. With the monitor stream on (the default for broadcasts
   * pitube creates) YouTube requires ready -> testing -> live; pitube waits for testing to be reported.
   * `to: "testing"` stops there so the operator can check the preview first.
   * Refuses while the stream is not receiving data.
   */
  async startBroadcast(to: StartTarget = "live"): Promise<BroadcastSummary> {
    if (!this.selectedBroadcast) {
      throw new Error("Cannot start broadcast: No broadcast selected");
    }

    if (this.client) {
      const id = this.selectedBroadcast.id;
      let current = (await this.client.getBroadcast(id)) ?? this.selectedBroadcast;
      this.selectedBroadcast = { ...current, streamId: current.streamId ?? this.selectedBroadcast.streamId };

      if (current.status === "complete") {
        throw new Error("Broadcast is already complete");
      }

      if (current.status === "ready") {
        const streamId = this.selectedBroadcast.streamId;
        if (!streamId) throw new Error("No stream is bound to this broadcast");
        const stream = await this.client.getStream(streamId);
        if (stream?.status?.streamStatus !== "active") {
          throw new Error(
            `Stream is not receiving data (status: ${stream?.status?.streamStatus ?? "unknown"}). Start the encoder first.`
          );
        }
        if (current.monitorStream) {
          current = await this.client.transitionBroadcast(id, "testing");
          this.keepStream(current);
          current = await this.waitForLifecycle(id, "testing", current);
          this.keepStream(current);
        }
      }

      this.state = this.selectedBroadcast.status;
      if (to === "testing") {
        this.startHealthPolling();
        this.events?.publish("broadcast.transition", { id, to: "testing" });
        this.emitChanges();
        return this.selectedBroadcast;
      }

      if (current.status !== "live") {
        const updated = await this.client.transitionBroadcast(id, "live");
        this.keepStream(updated);
      }
    }

    this.state = "live";
    this.selectedBroadcast.status = "live";

    // Activate caption pipeline
    if (this.boundStreamKey) {
      this.setupCaptionSender(this.boundStreamKey);
    }

    this.startHealthPolling();
    this.events?.publish("broadcast.transition", { id: this.selectedBroadcast.id, to: "live" });
    this.emitChanges();
    return this.selectedBroadcast;
  }

  private keepStream(updated: BroadcastSummary): void {
    const streamId = updated.streamId ?? this.selectedBroadcast?.streamId;
    this.selectedBroadcast = { ...updated, ...(streamId ? { streamId } : {}) };
    this.state = updated.status;
  }

  private async waitForLifecycle(
    id: string,
    wanted: BroadcastState,
    initial: BroadcastSummary
  ): Promise<BroadcastSummary> {
    if (!this.client) return initial;
    let current = initial;
    const deadline = this.now() + this.testingTimeoutMs;
    while (current.status !== wanted) {
      if (this.now() >= deadline) {
        throw new Error(`Timed out waiting for the broadcast to reach ${wanted} (still ${current.status})`);
      }
      await this.sleep(this.pollMs);
      current = (await this.client.getBroadcast(id)) ?? current;
    }
    return current;
  }

  /**
   * Stop the live broadcast (transitions to 'complete', shuts down caption sender).
   * A failed transition is an error and keeps the selection, so the operator can retry.
   */
  async stopBroadcast(confirmToken?: string): Promise<BroadcastSummary> {
    if (!this.selectedBroadcast) {
      throw new Error("Cannot stop broadcast: No broadcast selected");
    }
    if (this.requireStopConfirm) this.checkStopToken(confirmToken);

    if (this.client) {
      try {
        const updated = await this.client.transitionBroadcast(this.selectedBroadcast.id, "complete");
        this.selectedBroadcast = updated;
      } catch (err: unknown) {
        // Already complete on YouTube is fine; anything else must be reported.
        const check = await this.client.getBroadcast(this.selectedBroadcast.id).catch(() => null);
        if (check?.status !== "complete") throw err;
        this.selectedBroadcast = check;
      }
    }

    this.selectedBroadcast.status = "complete";

    this.captionPipeline.stop();
    this.stopHealthPolling();
    this.stateStore?.clear();

    const result = this.selectedBroadcast;
    this.selectedBroadcast = null;
    this.boundStreamKey = null;
    this.ingestAddress = null;
    this.state = "idle";
    this.stopToken = null;
    this.events?.publish("broadcast.transition", { id: result.id, to: "complete" });
    this.emitChanges();
    return result;
  }

  /** Ending step 1: a short-lived token bound to the selected broadcast; changes nothing. */
  stopRequest(): { confirmToken: string; broadcastId: string; expiresInMs: number; required: boolean } {
    if (!this.selectedBroadcast) throw new Error("Cannot stop broadcast: No broadcast selected");
    const token = randomBytes(12).toString("hex");
    this.stopToken = { token, broadcastId: this.selectedBroadcast.id, expiresAt: this.now() + this.confirmTtlMs };
    return {
      confirmToken: token,
      broadcastId: this.selectedBroadcast.id,
      expiresInMs: this.confirmTtlMs,
      required: this.requireStopConfirm,
    };
  }

  private checkStopToken(confirmToken?: string): void {
    const t = this.stopToken;
    if (!confirmToken || !t || t.token !== confirmToken || t.broadcastId !== this.selectedBroadcast?.id || t.expiresAt < this.now()) {
      throw new Error("Stopping needs a valid confirmToken from POST /api/v1/broadcasts/stop/request");
    }
  }

  /** Change title, description, scheduled start or privacy; defaults to the selected broadcast. */
  async updateBroadcast(changes: BroadcastSettings, broadcastId?: string): Promise<BroadcastSummary> {
    const id = broadcastId || this.selectedBroadcast?.id;
    if (!id) throw new Error("No broadcast selected");
    if (!this.client) throw new Error("YouTube is not configured");
    const updated = await this.client.updateBroadcast(id, changes);
    if (this.selectedBroadcast?.id === id) {
      this.selectedBroadcast = {
        ...this.selectedBroadcast,
        title: updated.title,
        description: updated.description,
        scheduledStartTime: updated.scheduledStartTime,
        privacy: updated.privacy,
      };
    }
    return updated;
  }

  /**
   * Change privacy (public, unlisted, private) of a broadcast; defaults to the selected one.
   */
  async setPrivacy(privacy: BroadcastPrivacy, broadcastId?: string): Promise<BroadcastSummary> {
    return this.updateBroadcast({ privacy }, broadcastId);
  }

  /** Watch and embed URLs plus privacy for a broadcast; defaults to the selected one. */
  async getUrls(broadcastId?: string): Promise<{
    id: string;
    title: string;
    privacy: BroadcastPrivacy;
    status: BroadcastState;
    watchUrl: string;
    embedUrl: string;
  }> {
    const id = broadcastId || this.selectedBroadcast?.id;
    if (!id) throw new Error("No broadcast selected");
    let item: BroadcastSummary | null = this.selectedBroadcast?.id === id ? this.selectedBroadcast : null;
    if (this.client) item = (await this.client.getBroadcast(id)) ?? item;
    if (!item) throw new Error(`Broadcast not found: ${id}`);
    return {
      id: item.id,
      title: item.title,
      privacy: item.privacy,
      status: item.status,
      watchUrl: item.watchUrl ?? `https://www.youtube.com/watch?v=${item.id}`,
      embedUrl: item.embedUrl,
    };
  }

  async setThumbnail(image: Uint8Array, contentType: string, broadcastId?: string): Promise<{ id: string }> {
    const id = broadcastId || this.selectedBroadcast?.id;
    if (!id) throw new Error("No broadcast selected");
    if (!this.client) throw new Error("YouTube is not configured");
    await this.client.setThumbnail(id, image, contentType);
    return { id };
  }

  /** Push the YouTube RTMP target of the selected broadcast to piencoder. Nothing secret is returned. */
  async applyIngestToEncoder(target?: { unit?: number; channel?: 1 | 2 }): Promise<{ unit: number; channel: number }> {
    if (!this.encoder) throw new Error("PITUBE_ENCODER_URL is not configured");
    if (!this.selectedBroadcast) throw new Error("No broadcast selected");
    if (!this.boundStreamKey || !this.ingestAddress) throw new Error("No stream key resolved for this broadcast");
    await this.encoder.setRtmp(this.ingestAddress, this.boundStreamKey, target);
    return { unit: target?.unit ?? this.encoder.unit, channel: target?.channel ?? this.encoder.channel };
  }

  /**
   * After a restart: adopt a broadcast that is still testing or live on YouTube, so the caption
   * sender, health polling and gateway status come back by themselves.
   */
  async recover(): Promise<BroadcastSummary | null> {
    if (!this.client) return null;
    const active = await this.client.listBroadcasts("active");
    const target = active.find((item) => item.status === "live") ?? active.find((item) => item.status === "testing");
    if (!target) return null;
    this.adopt(target);
    await this.resolveStreamKey(target);
    this.afterAdopt(target);
    this.emitChanges();
    return target;
  }

  private async resolveStreamKey(broadcast: BroadcastSummary): Promise<void> {
    if (!this.client) {
      this.boundStreamKey = this.fallbackStreamKey || "default_stream_key";
      return;
    }

    let streamId = this.configuredStreamId ?? broadcast.streamId;

    if (!streamId) {
      // Reuse the first stream on the channel, or create one.
      const streams = await this.client.listStreams(1);
      streamId = streams[0]?.id;
      if (!streamId) {
        streamId = (await this.client.createStream("pitube")).id;
      }
    }

    if (streamId && broadcast.streamId !== streamId) {
      await this.client.bindBroadcast(broadcast.id, streamId);
      broadcast.streamId = streamId;
    }

    if (streamId) {
      const stream = await this.client.getStream(streamId);
      const streamName = stream?.cdn?.ingestionInfo?.streamName;
      if (streamName) {
        this.boundStreamKey = streamName;
      }
      this.ingestAddress = stream?.cdn?.ingestionInfo?.ingestionAddress ?? null;
    }

    if (!this.boundStreamKey && this.fallbackStreamKey) {
      this.boundStreamKey = this.fallbackStreamKey;
    }
  }

  private setupCaptionSender(streamKey: string): void {
    if (this.captionPipeline.running) return;
    const broadcastId = this.selectedBroadcast?.id ?? null;
    const saved = this.stateStore?.load();
    // Continue the sequence after a crash, but only for the same broadcast.
    const sequence = saved && saved.broadcastId === broadcastId ? saved.sequence : 0;
    this.stateStore?.save({ broadcastId, sequence });
    const sender = new LiveCaptionSender({
      streamKey,
      baseUrl: this.captionBaseUrl,
      sequence,
      onSequence: (next) => this.stateStore?.save({ broadcastId, sequence: next }),
    });
    // Zero of the caption archive's WebVTT: YouTube's actual start when it is known, else our go-live time.
    const actual = this.selectedBroadcast?.actualStartTime ? Date.parse(this.selectedBroadcast.actualStartTime) : NaN;
    const session = Number.isNaN(actual)
      ? { broadcastId, videoStartMs: Date.now(), videoStartSource: "go-live" as const }
      : { broadcastId, videoStartMs: actual, videoStartSource: "youtube" as const };
    this.captionPipeline.setSender(sender, session);
  }

  private startHealthPolling(): void {
    this.stopHealthPolling();
    if (!this.client || !this.selectedBroadcast?.streamId) return;

    const streamId = this.selectedBroadcast.streamId;
    const poll = async () => {
      try {
        if (this.client) {
          this.streamHealth = await this.client.getStreamHealth(streamId);
        }
      } catch {
        this.streamHealth = "unknown";
      }
      this.emitChanges();
    };
    void poll();
    this.healthTimer = setInterval(poll, 15_000);
    this.healthTimer.unref?.();
  }

  private stopHealthPolling(): void {
    if (this.healthTimer) {
      clearInterval(this.healthTimer);
      this.healthTimer = null;
    }
    this.streamHealth = "unknown";
  }

  getStatus(gatewayConnected = false, lastEventAt: number | null = null, epoch: string | null = null): PitubeStatus {
    return {
      service: "pitube",
      state: this.state,
      level: this.getLevel(),
      mode: this.mode,
      selectedBroadcast: this.selectedBroadcast,
      streamHealth: this.streamHealth,
      captions: this.captionPipeline.getStats(),
      gateway: {
        connected: gatewayConnected,
        lastEventAt,
        epoch,
      },
    };
  }

  stop(): void {
    this.stopAutoPolling();
    this.stopHealthPolling();
    this.captionPipeline.stop();
  }
}
