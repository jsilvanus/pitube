/**
 * Configuration loader for pitube.
 */

import { broadcastLanguageFromEnv } from "./youtube/language.js";
import { readAccessConfig, type AccessConfig } from "./access.js";

export interface PitubeConfig {
  port: number;
  host: string;
  apiKey: string | null;

  /** Access levels: enforcement mode and one key per level (docs/access-levels). */
  access: AccessConfig;

  gatewayUrl: string;
  gatewayToken: string | null;

  youtubeClientId: string | null;
  youtubeClientSecret: string | null;
  youtubeRefreshToken: string | null;
  youtubeStreamKey: string | null;
  /** liveStream id to bind to broadcasts (PITUBE_STREAM_ID). Without it the stream already bound, else the first on the channel is used. */
  streamId: string | null;
  /** File that keeps the caption sequence over a restart (PITUBE_STATE_FILE; empty disables). */
  stateFile: string | null;
  /** Ending a broadcast needs a confirmToken from POST /broadcasts/stop/request (PITUBE_REQUIRE_STOP_CONFIRM=1). */
  requireStopConfirm: boolean;
  /** Language tag set on every broadcast's video when created (PITUBE_BROADCAST_LANGUAGE; default "fi", null disables). */
  broadcastLanguage: string | null;
  /** Interval of the sign-in check (default 24 h; 0 disables). */
  authCheckIntervalMs: number;
  /** piencoder base URL for pushing the RTMP target (PITUBE_ENCODER_URL; unset disables). */
  encoderUrl: string | null;
  encoderToken: string | null;
  encoderUnit: number;
  encoderChannel: 1 | 2;

  /** Redirect URI registered in Google Cloud for the one-time OAuth consent (default http://localhost:<port>/oauth/callback). */
  oauthRedirectUri: string;

  /** Env file that receives YOUTUBE_REFRESH_TOKEN after consent (default ./.env). */
  envFile: string;

  /** Delay in milliseconds added to caption timestamps on our side (default: 0; the 30 s delay is on YouTube's side). */
  youtubeDelayMs: number;

  /** Stale threshold in ms before transcripts are discarded (default: 90000) */
  staleCaptionMs: number;

  /** Base URL for YouTube live caption ingestion */
  captionBaseUrl: string;

  /** Heartbeat interval to report status to pigateway (default: 5000 ms) */
  statusIntervalMs: number;

  /** TTL in milliseconds announced to pigateway (default: 15000 ms) */
  statusTtlMs: number;

  /** Startup state of the timing log (PITUBE_TIMING_LOG=1; default off). Switched at runtime via the API. */
  timingLog: boolean;

  /** pistorage base URL for the S3 copy of the caption archive (PITUBE_PISTORAGE_URL; unset disables). */
  pistorageUrl: string | null;
  /** pistorage API key (PITUBE_PISTORAGE_API_KEY). Never logged. */
  pistorageApiKey: string | null;
  /** How often changed caption files are copied to pistorage (PITUBE_CAPTION_UPLOAD_SECONDS, default 60). */
  captionUploadSeconds: number;

  /** Folder for the caption archive (every sent caption, as sent and as WebVTT). Null when disabled (PITUBE_CAPTION_ARCHIVE=0). */
  captionArchiveDir: string | null;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): PitubeConfig {
  const port = parseInt(env.PITUBE_PORT || "3500", 10);
  const host = env.PITUBE_HOST || "0.0.0.0";
  const apiKey = env.PITUBE_API_KEY?.trim() || null;

  const gatewayUrl = (env.PITUBE_GATEWAY_URL || "http://127.0.0.1:3000").replace(/\/+$/, "");
  const gatewayToken = env.PITUBE_GATEWAY_TOKEN?.trim() || null;

  const youtubeClientId = env.YOUTUBE_CLIENT_ID?.trim() || null;
  const youtubeClientSecret = env.YOUTUBE_CLIENT_SECRET?.trim() || null;
  const youtubeRefreshToken = env.YOUTUBE_REFRESH_TOKEN?.trim() || null;
  const youtubeStreamKey = env.YOUTUBE_STREAM_KEY?.trim() || null;

  const streamId = env.PITUBE_STREAM_ID?.trim() || null;
  const stateFile = env.PITUBE_STATE_FILE === undefined ? "./pitube-state.json" : env.PITUBE_STATE_FILE.trim() || null;
  const requireStopConfirm = /^(1|true|yes)$/i.test(env.PITUBE_REQUIRE_STOP_CONFIRM ?? "");
  const broadcastLanguage = broadcastLanguageFromEnv(env.PITUBE_BROADCAST_LANGUAGE);
  const authCheckParsed = parseInt(env.PITUBE_AUTH_CHECK_MS || "86400000", 10);
  const authCheckIntervalMs = Number.isFinite(authCheckParsed) && authCheckParsed >= 0 ? authCheckParsed : 86_400_000;
  const encoderUrl = env.PITUBE_ENCODER_URL?.trim() || null;
  const encoderToken = env.PITUBE_ENCODER_TOKEN?.trim() || null;
  const encoderUnit = Math.max(1, parseInt(env.PITUBE_ENCODER_UNIT || "1", 10) || 1);
  const encoderChannel = env.PITUBE_ENCODER_CHANNEL === "2" ? 2 : 1;

  const youtubeDelayMs = parseInt(env.PITUBE_DELAY_MS || "0", 10);
  const staleCaptionMs = parseInt(env.PITUBE_STALE_CAPTION_MS || "90000", 10);
  const captionBaseUrl = env.PITUBE_CAPTION_BASE_URL || "http://upload.youtube.com/closedcaption";

  const statusIntervalMs = parseInt(env.PITUBE_STATUS_INTERVAL_MS || "5000", 10);
  const statusTtlMs = parseInt(env.PITUBE_STATUS_TTL_MS || "15000", 10);

  return {
    port,
    host,
    apiKey,
    access: readAccessConfig(env, "PITUBE"),
    gatewayUrl,
    gatewayToken,
    youtubeClientId,
    youtubeClientSecret,
    youtubeRefreshToken,
    youtubeStreamKey,
    streamId,
    stateFile,
    requireStopConfirm,
    broadcastLanguage,
    authCheckIntervalMs,
    encoderUrl,
    encoderToken,
    encoderUnit,
    encoderChannel,
    oauthRedirectUri: env.PITUBE_OAUTH_REDIRECT_URI?.trim() || `http://localhost:${port}/oauth/callback`,
    envFile: env.PITUBE_ENV_FILE?.trim() || ".env",
    youtubeDelayMs: Number.isFinite(youtubeDelayMs) && youtubeDelayMs >= 0 ? youtubeDelayMs : 0,
    staleCaptionMs: Number.isFinite(staleCaptionMs) && staleCaptionMs > 0 ? staleCaptionMs : 90000,
    captionBaseUrl,
    statusIntervalMs: Number.isFinite(statusIntervalMs) && statusIntervalMs >= 1000 ? statusIntervalMs : 5000,
    statusTtlMs: Number.isFinite(statusTtlMs) && statusTtlMs >= 1000 ? statusTtlMs : 15000,
    timingLog: /^(1|true|yes)$/i.test(env.PITUBE_TIMING_LOG ?? ""),
    pistorageUrl: env.PITUBE_PISTORAGE_URL?.trim().replace(/\/+$/, "") || null,
    pistorageApiKey: env.PITUBE_PISTORAGE_API_KEY?.trim() || null,
    captionUploadSeconds: Math.max(10, parseInt(env.PITUBE_CAPTION_UPLOAD_SECONDS || "60", 10) || 60),
    captionArchiveDir:
      env.PITUBE_CAPTION_ARCHIVE === "0"
        ? null
        : env.PITUBE_CAPTION_ARCHIVE_DIR?.trim() || "./pitube-data/captions",
  };
}
