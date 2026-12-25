import { broadcastReadiness } from "./broadcast-readiness.js";
import { broadcastDelayFromEnv } from "./captions/timing.js";
/**
 * Fastify app factory and service wiring for pitube.
 */

import fastify, { type FastifyInstance } from "fastify";
import { type PitubeConfig } from "./config.js";
import { YouTubeAuth } from "./youtube/auth.js";
import { YouTubeClient } from "./youtube/client.js";
import { CaptionPipeline } from "./captions/pipeline.js";
import { GatewaySSEClient } from "./gateway/client.js";
import { GatewayStatusReporter } from "./gateway/reporter.js";
import { LifecycleCoordinator } from "./lifecycle/coordinator.js";
import { EventBus } from "./events.js";
import { StateStore } from "./state.js";
import { QuotaCounter } from "./youtube/quota.js";
import { EncoderClient } from "./encoder/client.js";
import { registerRoutes } from "./routes.js";
import { registerYouTubeOAuthRoutes } from "./youtube/oauth.js";
import { TimingLog } from "./timing-log.js";
import { CaptionSettingsHolder, defaultCaptionSettings, type CaptionSettings } from "./captions/settings.js";
import { MusicCaptioner } from "./captions/music.js";
import { SoundTagCaptioner } from "./captions/sound-tags.js";
import { CaptionArchive } from "./captions/archive.js";
import { CaptionArchiveUploader, captionCopyOff, type CaptionCopyStatus } from "./captions/archive-upload.js";

export interface PitubeApp {
  server: FastifyInstance;
  coordinator: LifecycleCoordinator;
  captionPipeline: CaptionPipeline;
  gatewayClient: GatewaySSEClient;
  statusReporter: GatewayStatusReporter;
  timing: TimingLog;
  captionSettings: CaptionSettingsHolder;
  musicCaptioner: MusicCaptioner;
  start: () => Promise<void>;
  stop: () => Promise<void>;
}

export function buildApp(config: PitubeConfig): PitubeApp {
  const server = fastify({
    logger: false,
  });

  // 0. State file (caption sequence, caption settings, estimated quota counts)
  const stateStore = new StateStore(config.stateFile);
  const quota = new QuotaCounter({
    initial: stateStore.loadQuota(),
    onChange: (q) => stateStore.saveQuota(q),
  });

  // 1. YouTube Client setup
  let ytAuth: YouTubeAuth | undefined;
  let ytClient: YouTubeClient | undefined;

  if (config.youtubeClientId && config.youtubeClientSecret && config.youtubeRefreshToken) {
    ytAuth = new YouTubeAuth({
      clientId: config.youtubeClientId,
      clientSecret: config.youtubeClientSecret,
      refreshToken: config.youtubeRefreshToken,
    });
    ytClient = new YouTubeClient({ auth: ytAuth, quota });
  }

  const events = new EventBus();
  if (ytAuth) {
    ytAuth.onHealthChange = (health) => events.publish("auth.health", { ...health });
  }

  // 2. Timing log and runtime caption settings (offset, music caption), both kept in the state file
  const timing = new TimingLog({ app: "pitube", enabled: config.timingLog });
  const saved = stateStore.loadSettings() ?? {};
  const defaults = defaultCaptionSettings();
  const captionSettings = new CaptionSettingsHolder(
    {
      offsetMs: saved.offsetMs ?? defaults.offsetMs,
      music: { ...defaults.music, ...(saved.music ?? {}) },
      sounds: { ...defaults.sounds, ...(saved.sounds ?? {}) },
    },
    (settings: CaptionSettings) => stateStore.saveSettings(settings)
  );

  // 3. Caption Pipeline (with the caption archive: every sent caption is kept on disk)
  const captionArchive = new CaptionArchive({
    dir: config.captionArchiveDir,
    onError: (message) => console.warn(`pitube: ${message}`),
  });
  const captionPipeline = new CaptionPipeline({
    youtubeDelayMs: config.youtubeDelayMs,
    broadcastDelayMs: broadcastDelayFromEnv(process.env),
    staleCaptionMs: config.staleCaptionMs,
    settings: captionSettings,
    timing,
    archive: captionArchive,
  });
  const soundTagCaptioner = new SoundTagCaptioner({
    settings: () => captionSettings.get().sounds,
    musicText: () => {
      const music = captionSettings.get().music;
      return music.enabled ? music.text : null;
    },
    stampFor: (at) => captionPipeline.stampFor(at),
    send: (text, stampMs, meta) => captionPipeline.sendCaption(text, stampMs, meta),
  });
  const musicCaptioner = new MusicCaptioner({
    settings: () => captionSettings.get().music,
    stampFor: (at) => captionPipeline.stampFor(at),
    send: (text, stampMs, meta) => captionPipeline.sendCaption(text, stampMs, meta),
  });

  // 4. Lifecycle Coordinator
  const coordinator = new LifecycleCoordinator({
    client: ytClient,
    captionPipeline,
    captionBaseUrl: config.captionBaseUrl,
    fallbackStreamKey: config.youtubeStreamKey,
    streamId: config.streamId,
    events,
    requireStopConfirm: config.requireStopConfirm,
    broadcastLanguage: config.broadcastLanguage,
    stateStore,
    ...(config.encoderUrl
      ? {
          encoder: new EncoderClient({
            baseUrl: config.encoderUrl,
            token: config.encoderToken,
            unit: config.encoderUnit,
            channel: config.encoderChannel,
          }),
        }
      : {}),
  });

  // 5. Gateway SSE Client
  const gatewayClient = new GatewaySSEClient({
    gatewayUrl: config.gatewayUrl,
    gatewayToken: config.gatewayToken,
    onTranscript: (event) => {
      captionPipeline.handleTranscript(event).catch(() => {});
    },
    onSoundMusic: (event) => {
      timing.record("sound_music", { state: event.state, at: event.at, confidence: event.confidence ?? null });
      musicCaptioner.onEvent(event);
    },
    onSoundTag: (event) => {
      soundTagCaptioner.onEvent(event);
    },
    onActivity: (activityState) => {
      // Future: auto-lifecycle trigger if enabled
    },
  });

  // 6. Gateway Status Reporter
  const statusReporter = new GatewayStatusReporter({
    gatewayUrl: config.gatewayUrl,
    gatewayToken: config.gatewayToken,
    intervalMs: config.statusIntervalMs,
    ttlMs: config.statusTtlMs,
    getStatus: () => {
      const state = coordinator.getState();
      const current = coordinator.getSelectedBroadcast();
      const mappedState = state === "live" ? "live" : "offline";
      const detail = current
        ? `Broadcast: ${current.title} (${state}, health: ${coordinator.getStreamHealth()})`
        : `Idle (${state})`;
      return {
        state: mappedState,
        detail,
        broadcastId: current?.id ?? null,
        title: current?.title ?? null,
        lifecycleState: state,
        broadcast: broadcastReadiness({
          selected: current,
          lifecycle: state,
          streamHealth: coordinator.getStreamHealth(),
        }),
        captionSend: captionPipeline.sendHealth.snapshot(),
      };
    },
  });

  // 7. Routes
  registerRoutes(server, {
    coordinator,
    gatewayClient,
    apiKey: config.apiKey,
    events,
    auth: ytAuth,
    timing,
    captionSettings,
    quota,
    access: config.access,
    captionArchiveDir: config.captionArchiveDir,
    captionCopyStatus: () => captionCopyStatus(),
    youtube: ytClient,
  });
  registerYouTubeOAuthRoutes(server, {
    clientId: config.youtubeClientId,
    clientSecret: config.youtubeClientSecret,
    redirectUri: config.oauthRedirectUri,
    envFile: config.envFile,
  });

  let authTimer: ReturnType<typeof setInterval> | null = null;
  // S3 copy of the caption archive through pistorage (off unless PITUBE_PISTORAGE_URL is set).
  const archiveUploader =
    config.pistorageUrl && config.pistorageApiKey && captionArchive.enabled
      ? new CaptionArchiveUploader({
          archive: captionArchive,
          baseUrl: config.pistorageUrl,
          apiKey: config.pistorageApiKey,
          intervalMs: config.captionUploadSeconds * 1000,
          onError: (message) => console.warn(`pitube: ${message}`),
        })
      : null;
  // Why the copy is off, when it is (shown in GET /api/v1/status as captionCopy). Never a secret.
  const captionCopyStatus = (): CaptionCopyStatus => {
    if (!captionArchive.enabled) return captionCopyOff("caption archive is off (PITUBE_CAPTION_ARCHIVE=0)");
    if (!config.pistorageUrl) return captionCopyOff("S3 copy is off: PITUBE_PISTORAGE_URL is not set");
    if (!config.pistorageApiKey) return captionCopyOff("S3 copy is OFF: PITUBE_PISTORAGE_API_KEY is missing");
    return archiveUploader!.status();
  };
  if (config.pistorageUrl && !config.pistorageApiKey) {
    console.warn("pitube: S3 copy of the caption archive is OFF: PITUBE_PISTORAGE_API_KEY is missing");
  }

  const start = async () => {
    await server.listen({ port: config.port, host: config.host });
    gatewayClient.start();
    statusReporter.start();
    archiveUploader?.start();
    if (ytAuth && config.authCheckIntervalMs > 0) {
      void ytAuth.check();
      authTimer = setInterval(() => void ytAuth.check(), config.authCheckIntervalMs);
      authTimer.unref?.();
    }
    // Pick up a broadcast that is still live after a restart. Failure must not stop the service.
    coordinator.recover().catch((err: unknown) => {
      console.error("[pitube] Recovery failed:", err instanceof Error ? err.message : String(err));
    });
  };

  const stop = async () => {
    if (authTimer) clearInterval(authTimer);
    statusReporter.stop();
    archiveUploader?.stop();
    gatewayClient.stop();
    musicCaptioner.stop();
    coordinator.stop();
    await server.close();
  };

  return {
    server,
    coordinator,
    captionPipeline,
    gatewayClient,
    statusReporter,
    timing,
    captionSettings,
    musicCaptioner,
    start,
    stop,
  };
}
