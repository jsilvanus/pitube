/**
 * YouTube Data API v3 schemas and types.
 */

export interface TokenResponse {
  access_token: string;
  expires_in: number;
  token_type?: string;
  scope?: string;
}

export interface LiveBroadcastSnippet {
  title: string;
  description?: string;
  scheduledStartTime?: string;
  scheduledEndTime?: string;
  actualStartTime?: string;
}

export interface LiveBroadcastStatus {
  lifeCycleStatus: "created" | "ready" | "testing" | "live" | "complete" | "revoked";
  privacyStatus: "public" | "unlisted" | "private";
  recordingStatus?: string;
  selfDeclaredMadeForKids?: boolean;
}

export interface LiveBroadcastContentDetails {
  boundStreamId?: string;
  enableClosedCaptions?: boolean;
  closedCaptionsType?: "closedCaptionsHttpPost" | "httpPost" | "closedCaptionsEmbedded";
  latencyPreference?: "ultraLow" | "low" | "normal" | "ultraLowLatency" | "lowLatency";
  enableEmbed?: boolean;
  enableDvr?: boolean;
  enableAutoStart?: boolean;
  enableAutoStop?: boolean;
  recordFromStart?: boolean;
  enableContentEncryption?: boolean;
  projection?: "rectangular" | "360";
  monitorStream?: {
    enableMonitorStream?: boolean;
    broadcastStreamDelayMs?: number;
    embedHtml?: string;
  };
}

/** Every broadcast setting pitube can set on create or change on an existing broadcast. */
export interface BroadcastSettings {
  title?: string;
  description?: string;
  privacy?: "public" | "unlisted" | "private";
  scheduledStartTime?: string;
  scheduledEndTime?: string;
  latencyPreference?: LiveBroadcastContentDetails["latencyPreference"];
  enableClosedCaptions?: boolean;
  closedCaptionsType?: LiveBroadcastContentDetails["closedCaptionsType"];
  enableEmbed?: boolean;
  enableDvr?: boolean;
  enableAutoStart?: boolean;
  enableAutoStop?: boolean;
  recordFromStart?: boolean;
  projection?: "rectangular" | "360";
  /** Live broadcast delay in ms (0 disables it). Only settable before the broadcast goes live. */
  broadcastStreamDelayMs?: number;
  enableMonitorStream?: boolean;
  /** Made for kids (selfDeclaredMadeForKids). Default false. */
  madeForKids?: boolean;
}

export interface LiveBroadcastResource {
  kind: "youtube#liveBroadcast";
  id: string;
  snippet: LiveBroadcastSnippet;
  status: LiveBroadcastStatus;
  contentDetails?: LiveBroadcastContentDetails;
}

export interface LiveBroadcastListResponse {
  kind: "youtube#liveBroadcastListResponse";
  items?: LiveBroadcastResource[];
  nextPageToken?: string;
}

export interface VideoSnippet {
  title: string;
  description?: string;
  tags?: string[];
  categoryId?: string;
  defaultLanguage?: string;
  defaultAudioLanguage?: string;
}

export interface VideoResource {
  kind: "youtube#video";
  id: string;
  snippet?: VideoSnippet;
}

export interface VideoListResponse {
  kind: "youtube#videoListResponse";
  items?: VideoResource[];
}

export interface LiveStreamCdn {
  ingestionType?: string;
  ingestionInfo?: {
    streamName?: string;
    ingestionAddress?: string;
    backupIngestionAddress?: string;
  };
}

export interface LiveStreamStatus {
  streamStatus: "active" | "created" | "error" | "inactive" | "ready";
  healthStatus?: {
    status: "good" | "ok" | "bad" | "noData";
  };
}

export interface LiveStreamResource {
  kind: "youtube#liveStream";
  id: string;
  snippet?: {
    title: string;
  };
  cdn?: LiveStreamCdn & { resolution?: string; frameRate?: string };
  status?: LiveStreamStatus;
}

export interface LiveStreamListResponse {
  kind: "youtube#liveStreamListResponse";
  items?: LiveStreamResource[];
}
