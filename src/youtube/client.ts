/**
 * YouTube Data API v3 client for live streaming operations.
 */

import { YouTubeAuth } from "./auth.js";
import type {
  VideoListResponse,
  LiveBroadcastListResponse,
  LiveBroadcastResource,
  LiveStreamListResponse,
  LiveStreamResource,
} from "./types.js";
import type { BroadcastPrivacy, BroadcastState, BroadcastSummary, StreamHealth } from "../types.js";

const DEFAULT_API_BASE = "https://youtube.googleapis.com/youtube/v3";

export interface YouTubeClientOptions {
  auth?: YouTubeAuth;
  apiBase?: string;
  fetchFn?: typeof fetch;
}

export class YouTubeClient {
  private readonly auth?: YouTubeAuth;
  private readonly apiBase: string;
  private readonly fetchFn: typeof fetch;

  constructor(options: YouTubeClientOptions = {}) {
    this.auth = options.auth;
    this.apiBase = (options.apiBase || DEFAULT_API_BASE).replace(/\/+$/, "");
    this.fetchFn = options.fetchFn || globalThis.fetch;
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const headers = new Headers(init.headers || {});
    if (this.auth) {
      const token = await this.auth.getAccessToken();
      headers.set("Authorization", `Bearer ${token}`);
    }
    headers.set("Accept", "application/json");

    const url = `${this.apiBase}${path}`;
    const response = await this.fetchFn(url, { ...init, headers });

    if (response.status === 401 && this.auth) {
      this.auth.invalidate();
    }

    if (!response.ok) {
      const errorText = await response.text().catch(() => "");
      throw new Error(`YouTube API request failed [${response.status}] ${path}: ${errorText.slice(0, 300)}`);
    }

    return (await response.json()) as T;
  }

  /**
   * List upcoming broadcasts on the channel.
   */
  async listUpcomingBroadcasts(maxResults: number = 10): Promise<BroadcastSummary[]> {
    return this.listBroadcasts("upcoming", maxResults);
  }

  /**
   * List broadcasts by YouTube broadcastStatus: upcoming, active, completed or all.
   */
  async listBroadcasts(
    status: "upcoming" | "active" | "completed" | "all" = "upcoming",
    maxResults: number = 10
  ): Promise<BroadcastSummary[]> {
    const path = `/liveBroadcasts?part=snippet,status,contentDetails&broadcastStatus=${status}&broadcastType=all&maxResults=${maxResults}`;
    const data = await this.request<LiveBroadcastListResponse>(path);
    return (data.items || []).map((item) => this.mapBroadcast(item));
  }

  /**
   * Get a specific broadcast by ID.
   */
  async getBroadcast(id: string): Promise<BroadcastSummary | null> {
    const path = `/liveBroadcasts?part=snippet,status,contentDetails&id=${encodeURIComponent(id)}`;
    const data = await this.request<LiveBroadcastListResponse>(path);
    const item = data.items?.[0];
    return item ? this.mapBroadcast(item) : null;
  }

  /**
   * Create an ad-hoc live broadcast with low latency and caption ingestion enabled.
   */
  async createBroadcast(params: {
    title: string;
    privacy?: BroadcastPrivacy;
    description?: string;
    scheduledStartTime?: string;
  }): Promise<BroadcastSummary> {
    const scheduledStartTime = params.scheduledStartTime || new Date().toISOString();
    const privacy = params.privacy || "public";

    const body = {
      snippet: {
        title: params.title,
        description: params.description || "Live broadcast",
        scheduledStartTime,
      },
      status: {
        privacyStatus: privacy,
        selfDeclaredMadeForKids: false,
      },
      contentDetails: {
        enableClosedCaptions: true,
        closedCaptionsType: "closedCaptionsHttpPost",
        latencyPreference: "normal",
        enableEmbed: true,
        monitorStream: {
          enableMonitorStream: true,
          broadcastStreamDelayMs: 30000,
        },
      },
    };

    const path = `/liveBroadcasts?part=snippet,status,contentDetails`;
    const item = await this.request<LiveBroadcastResource>(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

    return this.mapBroadcast(item);
  }

  /**
   * Transition a broadcast to a target lifecycle state ('testing', 'live', 'complete').
   */
  async transitionBroadcast(
    broadcastId: string,
    targetState: "testing" | "live" | "complete"
  ): Promise<BroadcastSummary> {
    const path = `/liveBroadcasts/transition?broadcastStatus=${targetState}&id=${encodeURIComponent(broadcastId)}&part=snippet,status,contentDetails`;
    const item = await this.request<LiveBroadcastResource>(path, {
      method: "POST",
    });
    return this.mapBroadcast(item);
  }

  /**
   * Bind a live broadcast to a stream.
   */
  async bindBroadcast(broadcastId: string, streamId: string): Promise<BroadcastSummary> {
    const path = `/liveBroadcasts/bind?id=${encodeURIComponent(broadcastId)}&streamId=${encodeURIComponent(streamId)}&part=snippet,status,contentDetails`;
    const item = await this.request<LiveBroadcastResource>(path, {
      method: "POST",
    });
    return this.mapBroadcast(item);
  }

  /**
   * List live streams on the channel to find default or reusable streams.
   */
  async listStreams(maxResults: number = 50): Promise<LiveStreamResource[]> {
    const path = `/liveStreams?part=snippet,cdn,status&mine=true&maxResults=${maxResults}`;
    const data = await this.request<LiveStreamListResponse>(path);
    return data.items || [];
  }

  /**
   * Get a live stream's details (including CDN ingestion info and stream key).
   */
  async getStream(streamId: string): Promise<LiveStreamResource | null> {
    const path = `/liveStreams?part=snippet,cdn,status&id=${encodeURIComponent(streamId)}`;
    const data = await this.request<LiveStreamListResponse>(path);
    return data.items?.[0] || null;
  }

  /**
   * Create a reusable RTMP live stream (1080p, variable bitrate).
   */
  async createStream(title: string): Promise<LiveStreamResource> {
    const body = {
      snippet: { title },
      cdn: { ingestionType: "rtmp", resolution: "variable", frameRate: "variable" },
      contentDetails: { isReusable: true },
    };
    return this.request<LiveStreamResource>(`/liveStreams?part=snippet,cdn,status,contentDetails`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  /**
   * Change title, description, scheduled start or privacy. liveBroadcasts.update needs the title and
   * scheduled start time again, so the current resource is read and merged.
   */
  async updateBroadcast(
    broadcastId: string,
    changes: { title?: string; description?: string; scheduledStartTime?: string; privacy?: BroadcastPrivacy }
  ): Promise<BroadcastSummary> {
    const current = await this.request<LiveBroadcastListResponse>(
      `/liveBroadcasts?part=snippet,status,contentDetails&id=${encodeURIComponent(broadcastId)}`
    );
    const item = current.items?.[0];
    if (!item) throw new Error(`Broadcast not found: ${broadcastId}`);
    const body = {
      id: broadcastId,
      snippet: {
        title: changes.title ?? item.snippet.title,
        description: changes.description ?? item.snippet.description,
        scheduledStartTime: changes.scheduledStartTime ?? item.snippet.scheduledStartTime,
      },
      status: {
        privacyStatus: changes.privacy ?? item.status.privacyStatus,
        selfDeclaredMadeForKids: false,
      },
    };
    const updated = await this.request<LiveBroadcastResource>(`/liveBroadcasts?part=snippet,status`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    // The update response carries no contentDetails; keep the ones read before.
    updated.contentDetails = item.contentDetails;
    return this.mapBroadcast(updated);
  }

  /** Change a broadcast's privacy (public, unlisted, private). */
  async setPrivacy(broadcastId: string, privacy: BroadcastPrivacy): Promise<BroadcastSummary> {
    return this.updateBroadcast(broadcastId, { privacy });
  }

  /**
   * Upload a thumbnail (JPEG, PNG or GIF, max 2 MB) for a broadcast video.
   */
  async setThumbnail(videoId: string, image: Uint8Array, contentType: string): Promise<void> {
    const uploadBase = this.apiBase.replace(/\/youtube\/v3$/, "") + "/upload/youtube/v3";
    const url = `${uploadBase}/thumbnails/set?videoId=${encodeURIComponent(videoId)}`;
    const headers = new Headers({ "Content-Type": contentType, Accept: "application/json" });
    if (this.auth) headers.set("Authorization", `Bearer ${await this.auth.getAccessToken()}`);
    const response = await this.fetchFn(url, { method: "POST", headers, body: image as unknown as RequestInit["body"] });
    if (response.status === 401 && this.auth) this.auth.invalidate();
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new Error(`YouTube thumbnail upload failed [${response.status}]: ${text.slice(0, 300)}`);
    }
  }

  /**
   * Set the language of a broadcast's video: snippet.defaultLanguage (metadata) and
   * snippet.defaultAudioLanguage (audio). videos.update replaces the snippet, so the current
   * title, description, tags and category are read and sent back unchanged.
   */
  async setVideoLanguage(
    videoId: string,
    languages: { defaultLanguage: string; defaultAudioLanguage: string }
  ): Promise<void> {
    const current = await this.request<VideoListResponse>(
      `/videos?part=snippet&id=${encodeURIComponent(videoId)}`
    );
    const item = current.items?.[0];
    if (!item?.snippet) throw new Error(`Video not found: ${videoId}`);
    if (!item.snippet.categoryId) throw new Error(`Video has no category: ${videoId}`);
    const body = {
      id: videoId,
      snippet: {
        title: item.snippet.title,
        description: item.snippet.description ?? "",
        tags: item.snippet.tags,
        categoryId: item.snippet.categoryId,
        defaultLanguage: languages.defaultLanguage,
        defaultAudioLanguage: languages.defaultAudioLanguage,
      },
    };
    await this.request<VideoListResponse>(`/videos?part=snippet`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  /**
   * Get the ingestion health status of a live stream.
   */
  async getStreamHealth(streamId: string): Promise<StreamHealth> {
    const stream = await this.getStream(streamId);
    if (!stream?.status) return "unknown";

    if (stream.status.healthStatus?.status) {
      return stream.status.healthStatus.status;
    }

    if (stream.status.streamStatus === "active") return "good";
    if (stream.status.streamStatus === "ready") return "ok";
    if (stream.status.streamStatus === "inactive") return "noData";
    return "unknown";
  }

  private mapBroadcast(item: LiveBroadcastResource): BroadcastSummary {
    const lifeCycle = item.status.lifeCycleStatus;
    let status: BroadcastState = "ready";
    if (lifeCycle === "testing") status = "testing";
    else if (lifeCycle === "live") status = "live";
    else if (lifeCycle === "complete" || lifeCycle === "revoked") status = "complete";
    else status = "ready";

    return {
      id: item.id,
      title: item.snippet.title,
      description: item.snippet.description,
      scheduledStartTime: item.snippet.scheduledStartTime,
      actualStartTime: item.snippet.actualStartTime,
      privacy: item.status.privacyStatus,
      status,
      embedUrl: `https://www.youtube.com/embed/${item.id}`,
      watchUrl: `https://www.youtube.com/watch?v=${item.id}`,
      streamId: item.contentDetails?.boundStreamId,
      monitorStream: item.contentDetails?.monitorStream?.enableMonitorStream ?? false,
    };
  }
}
