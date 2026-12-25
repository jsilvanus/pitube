/**
 * HTTP routes for pitube control and status API.
 */

import { parseBroadcastSettings } from "./broadcast-settings.js";
import type { FastifyInstance, FastifyPluginAsync } from "fastify";
import type { LifecycleCoordinator } from "./lifecycle/coordinator.js";
import type { GatewaySSEClient } from "./gateway/client.js";
import type { AdHocBroadcastInput } from "./types.js";
import { isLanguageTag } from "./youtube/language.js";
import type { EventBus } from "./events.js";
import type { YouTubeAuth } from "./youtube/auth.js";
import { TimingLog, validTtlMinutes } from "./timing-log.js";
import { CaptionSettingsHolder, validateMusicPatch, validateOffsetMs, validateSoundTagPatch } from "./captions/settings.js";
import { QuotaCounter } from "./youtube/quota.js";
import type { YouTubeClient } from "./youtube/client.js";
import { correctUpcomingCaptions, prepareNextBroadcast } from "./captions/prepare.js";
import { decide, PUBLIC_ROUTES, readAccessConfig, type AccessConfig } from "./access.js";
import { CAPTION_UPLOAD_OFFSET_LIMIT_MS, NEEDS_SIGN_IN_MESSAGE, uploadCaptions } from "./captions/upload.js";

export interface PitubeRoutesOptions {
  coordinator: LifecycleCoordinator;
  gatewayClient: GatewaySSEClient;
  apiKey?: string | null;
  events?: EventBus;
  auth?: YouTubeAuth;
  timing?: TimingLog;
  captionSettings?: CaptionSettingsHolder;
  quota?: QuotaCounter;
  /** Access levels. Default: read from PITUBE_ACCESS_ENFORCE and PITUBE_KEY_<LEVEL>. */
  access?: AccessConfig;
  /** Caption archive folder (the files that /api/v1/captions/upload reads). Null or unset: upload disabled. */
  captionArchiveDir?: string | null;
  /** Status of the S3 copy of the caption archive, shown in GET /api/v1/status as `captionCopy`. */
  captionCopyStatus?: () => unknown;
  /** YouTube client for the caption-readiness routes. Unset: those routes answer 503. */
  youtube?: YouTubeClient;
}

const THUMBNAIL_MAX_BYTES = 2 * 1024 * 1024;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function registerRoutes(
  app: FastifyInstance,
  options: PitubeRoutesOptions
): void {
  const { coordinator, gatewayClient, apiKey, events, auth } = options;
  const timing = options.timing ?? new TimingLog({ app: "pitube" });
  const captionSettings = options.captionSettings ?? new CaptionSettingsHolder();
  const quota = options.quota ?? new QuotaCounter();

  // Raw image bodies for the thumbnail route
  app.addContentTypeParser(["image/jpeg", "image/png", "image/gif"], { parseAs: "buffer", bodyLimit: THUMBNAIL_MAX_BYTES + 1024 }, (_req, body, done) => {
    done(null, body);
  });

  // Access levels (docs/access-levels in piecosystem). `off` serves everything as before.
  const access = options.access ?? readAccessConfig();
  if (access.mode !== "off") {
    app.addHook("onRequest", async (request, reply) => {
      const pattern = request.routeOptions?.url ?? request.url.split("?")[0] ?? "";
      if (PUBLIC_ROUTES.has(`${request.method} ${pattern}`)) return;
      const decision = decide(request.method, pattern, request.headers.authorization, access.keys);
      if (decision.allowed) return;
      if (access.mode === "log") {
        request.log.warn({ event: "access_would_refuse", route: `${request.method} ${pattern}`, required: decision.required, presented: decision.presented ?? null });
        return;
      }
      return reply.code(decision.status).send({ error: decision.status === 401 ? "Unauthorized" : "Forbidden" });
    });
  }

  // Legacy API key authentication for writes (PITUBE_API_KEY). In `on` mode the level keys decide instead.
  if (apiKey && access.mode !== "on") {
    app.addHook("onRequest", async (request, reply) => {
      if (request.method === "GET" || request.url === "/health") {
        return; // open reads and health
      }
      const authHeader = request.headers.authorization;
      const xApiKey = request.headers["x-api-key"];
      const token = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : xApiKey;

      if (!token || token !== apiKey) {
        return reply.code(401).send({ error: "Unauthorized" });
      }
    });
  }

  // Health
  app.get("/health", async () => {
    return { ok: true, service: "pitube" };
  });

  // Server-Sent Events: status, broadcast.status, broadcast.transition, stream.health, auth.health
  app.get("/api/v1/events", async (request, reply) => {
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    const send = (type: string, data: unknown) => res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
    send("ready", { level: coordinator.getLevel(), time: new Date().toISOString() });
    const unsubscribe = events?.subscribe((e) => send(e.type, { ...e.data, at: e.at }));
    const keepAlive = setInterval(() => res.write(": keep-alive\n\n"), 15_000);
    request.raw.on("close", () => {
      clearInterval(keepAlive);
      unsubscribe?.();
    });
  });

  // Sign-in state without secrets; check refreshes the token now
  app.get("/api/v1/auth/health", async () => auth?.health() ?? { state: "missing", lastRefreshAt: null, accessTokenExpiresAt: null, lastError: null });
  app.post("/api/v1/auth/check", async (_request, reply) => {
    if (!auth) return reply.code(400).send({ error: "YouTube is not configured" });
    return reply.code(200).send(await auth.check());
  });

  // Timing log (off by default; PUT switches it on for ttlMinutes, then it switches itself off)
  app.get("/api/v1/logging", async () => timing.state());

  app.put<{ Body: { timing?: unknown; ttlMinutes?: unknown } | undefined }>("/api/v1/logging", async (request, reply) => {
    const b = request.body ?? {};
    if (typeof b.timing !== "boolean") {
      return reply.code(400).send({ error: "timing must be true or false" });
    }
    if (b.ttlMinutes !== undefined && validTtlMinutes(b.ttlMinutes) === null) {
      return reply.code(400).send({ error: "ttlMinutes must be an integer from 1 to 1440" });
    }
    return reply.code(200).send(timing.setState({
      timing: b.timing,
      ...(b.ttlMinutes !== undefined ? { ttlMinutes: b.ttlMinutes as number } : {}),
    }));
  });

  app.get<{ Querystring: { since?: string; limit?: string } }>("/api/v1/logging/timing", async (request, reply) => {
    const since = request.query.since === undefined ? 0 : Number(request.query.since);
    const limit = request.query.limit === undefined ? 200 : Number(request.query.limit);
    if (!Number.isFinite(since) || since < 0) return reply.code(400).send({ error: "since must be epoch milliseconds" });
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) return reply.code(400).send({ error: "limit must be an integer from 1 to 1000" });
    return { records: timing.records({ since, limit }) };
  });

  // Caption track upload from the archive (only when called). See captions/upload.ts.
  app.post<{ Body: Record<string, unknown> | undefined }>("/api/v1/captions/upload", async (request, reply) => {
    const b = request.body ?? {};
    const videoId = typeof b.videoId === "string" ? b.videoId.trim() : "";
    if (!/^[A-Za-z0-9_-]{6,20}$/.test(videoId)) return reply.code(400).send({ error: "videoId is required (YouTube video id)" });
    const language = b.language === undefined ? "fi" : b.language;
    if (typeof language !== "string" || !isLanguageTag(language)) return reply.code(400).send({ error: "language must be a BCP-47 tag, e.g. fi" });
    const name = b.name === undefined ? "" : b.name;
    if (typeof name !== "string" || name.length > 150) return reply.code(400).send({ error: "name must be a string of at most 150 characters" });
    for (const key of ["isDraft", "dryRun", "replace"] as const) {
      if (b[key] !== undefined && typeof b[key] !== "boolean") return reply.code(400).send({ error: `${key} must be true or false` });
    }
    const offsetMs = b.offsetMs === undefined ? 0 : b.offsetMs;
    if (typeof offsetMs !== "number" || !Number.isInteger(offsetMs) || Math.abs(offsetMs) > CAPTION_UPLOAD_OFFSET_LIMIT_MS) {
      return reply.code(400).send({ error: `offsetMs must be an integer between -${CAPTION_UPLOAD_OFFSET_LIMIT_MS} and ${CAPTION_UPLOAD_OFFSET_LIMIT_MS}` });
    }
    let sessions: string[] | undefined;
    if (b.sessions !== undefined) {
      if (!Array.isArray(b.sessions) || !b.sessions.every((x) => typeof x === "string" && /^[A-Za-z0-9T._-]{1,120}$/.test(x))) {
        return reply.code(400).send({ error: "sessions must be a list of session file names" });
      }
      sessions = b.sessions as string[];
    }
    if (!auth) return reply.code(503).send({ error: "YouTube is not configured" });
    if (!options.captionArchiveDir) return reply.code(503).send({ error: "the caption archive is disabled (PITUBE_CAPTION_ARCHIVE=0)" });
    try {
      const result = await uploadCaptions({
        videoId,
        dir: options.captionArchiveDir,
        language,
        name,
        isDraft: b.isDraft === true,
        dryRun: b.dryRun === true,
        replace: b.replace === true,
        offsetMs,
        sessions,
        auth,
        quota,
      });
      return reply.code(200).send(result);
    } catch (err) {
      const message = errorMessage(err);
      if (message === NEEDS_SIGN_IN_MESSAGE) return reply.code(409).send({ error: message });
      if (/already exists|no caption session|actualStartTime|videoId|offsetMs/.test(message)) return reply.code(409).send({ error: message });
      return reply.code(502).send({ error: message });
    }
  });

  // Runtime caption offset (ms, -60000..60000); applies to the next caption
  app.get("/api/v1/captions/offset", async () => ({ offsetMs: captionSettings.get().offsetMs }));

  app.put<{ Body: { offsetMs?: unknown } | undefined }>("/api/v1/captions/offset", async (request, reply) => {
    const v = validateOffsetMs(request.body?.offsetMs);
    if (!v.ok) return reply.code(400).send({ error: v.error });
    const from = captionSettings.get().offsetMs;
    const next = captionSettings.setOffset(v.value);
    console.log(`pitube: caption offset ${from} -> ${next.offsetMs} ms`);
    timing.record("offset_set", { from, to: next.offsetMs });
    return reply.code(200).send({ offsetMs: next.offsetMs });
  });

  // Music caption ("[Musiikkia]"): on by default
  app.get("/api/v1/captions/music", async () => captionSettings.get().music);

  app.put<{ Body: Record<string, unknown> | undefined }>("/api/v1/captions/music", async (request, reply) => {
    const v = validateMusicPatch(request.body ?? {}, captionSettings.get().music);
    if (!v.ok) return reply.code(400).send({ error: v.error });
    return reply.code(200).send(captionSettings.setMusic(v.value).music);
  });

  // Estimated YouTube Data API quota for the current Pacific day (read-only)
  app.get("/api/v1/metrics/quota", async () => quota.metrics());

  // Sound-tag captions ("[Taputusta]" etc.): off until enabled
  app.get("/api/v1/captions/sounds", async () => captionSettings.get().sounds);

  app.put<{ Body: Record<string, unknown> | undefined }>("/api/v1/captions/sounds", async (request, reply) => {
    const v = validateSoundTagPatch(request.body ?? {}, captionSettings.get().sounds);
    if (!v.ok) return reply.code(400).send({ error: v.error });
    return reply.code(200).send(captionSettings.setSounds(v.value).sounds);
  });

  // Caption settings of every upcoming broadcast: corrects only what differs (idempotent).
  // One refused broadcast does not stop the others; any refusal makes the answer 502.
  app.post("/api/v1/captions/correct-upcoming", async (_request, reply) => {
    const yt = options.youtube;
    if (!yt) return reply.code(503).send({ error: "YouTube is not configured" });
    try {
      const results = await correctUpcomingCaptions({
        listUpcoming: () => yt.listUpcomingResources(25),
        update: (id, settings) => yt.updateBroadcast(id, settings),
      }, { now: Date.now() });
      const failed = results.filter((r) => r.action === "failed").length;
      return reply.code(failed ? 502 : 200).send({ ok: failed === 0, failed, results });
    } catch (err: unknown) {
      return reply.code(502).send({ ok: false, error: errorMessage(err) });
    }
  });

  // Get the broadcast that starts next ready (only within 90 min of its start). Idempotent.
  app.post("/api/v1/captions/prepare-next", async (_request, reply) => {
    const yt = options.youtube;
    if (!yt) return reply.code(503).send({ error: "YouTube is not configured" });
    const result = await prepareNextBroadcast({
      listLive: async () => yt.listBroadcasts("active", 5),
      listUpcoming: () => yt.listUpcomingResources(25),
      selectedId: () => coordinator.getSelectedBroadcast()?.id ?? null,
      select: (id) => coordinator.selectBroadcast(id),
      update: (id, settings) => yt.updateBroadcast(id, settings),
      getLanguage: (broadcastId) => yt.getVideoLanguage(broadcastId),
      setLanguage: (language, broadcastId) => coordinator.setLanguage(language, undefined, broadcastId),
      setOffset: (ms) => captionSettings.setOffset(ms),
      setSounds: (enabled) => captionSettings.setSounds({ enabled }),
      readBack: (id) => yt.getBroadcastResource(id),
      offsetMs: () => captionSettings.get().offsetMs,
      soundsEnabled: () => captionSettings.get().sounds.enabled,
      now: () => Date.now(),
    }).catch((err: unknown) => ({ ok: false, action: "failed" as const, reason: errorMessage(err) }));
    return reply.code(result.ok ? 200 : 409).send(result);
  });

  // Overall pitube status
  app.get("/api/v1/status", async () => {
    const gwStatus = gatewayClient.getStatus();
    return {
      ...coordinator.getStatus(gwStatus.connected, gwStatus.lastEventAt, gwStatus.epoch),
      captionCopy: options.captionCopyStatus?.() ?? null,
    };
  });

  // Coordinator mode (off | on_staging | on_live | auto)
  app.get("/api/v1/mode", async () => {
    return { mode: coordinator.getMode() };
  });

  app.post<{ Body: { mode?: string } }>("/api/v1/mode", async (request, reply) => {
    const mode = request.body?.mode;
    if (mode !== "off" && mode !== "on_staging" && mode !== "on_live" && mode !== "auto") {
      return reply.code(400).send({ error: "mode must be off, on_staging, on_live or auto" });
    }
    try {
      const res = await coordinator.setMode(mode);
      return reply.code(200).send(res);
    } catch (err: unknown) {
      return reply.code(500).send({ error: errorMessage(err) });
    }
  });

  // List upcoming broadcasts
  app.get<{ Querystring: { status?: string } }>("/api/v1/broadcasts", async (request, reply) => {
    const status = request.query.status ?? "upcoming";
    if (status !== "upcoming" && status !== "active" && status !== "completed" && status !== "all") {
      return reply.code(400).send({ error: "status must be upcoming, active, completed or all" });
    }
    const items = await coordinator.listUpcomingBroadcasts(status);
    return {
      selectedId: coordinator.getSelectedBroadcast()?.id ?? null,
      items,
    };
  });

  // Channel liveStreams (ingests). Never includes the stream key or ingestion address.
  app.get("/api/v1/streams", async (_request, reply) => {
    try {
      return { items: await coordinator.listStreams() };
    } catch (err: unknown) {
      return reply.code(502).send({ error: errorMessage(err) });
    }
  });

  app.post<{ Body: { title?: string } }>("/api/v1/streams/create", async (request, reply) => {
    const title = request.body?.title?.trim() || "pitube";
    try {
      return reply.code(201).send(await coordinator.createStream(title));
    } catch (err: unknown) {
      return reply.code(502).send({ error: errorMessage(err) });
    }
  });

  // Push the selected broadcast's RTMP target to piencoder (the key goes only to piencoder).
  app.post<{ Body: { unit?: number; channel?: number } | undefined }>(
    "/api/v1/ingest/apply",
    async (request, reply) => {
      const channel = request.body?.channel;
      if (channel !== undefined && channel !== 1 && channel !== 2) {
        return reply.code(400).send({ error: "channel must be 1 or 2" });
      }
      const unit = request.body?.unit;
      if (unit !== undefined && (!Number.isInteger(unit) || unit < 1)) {
        return reply.code(400).send({ error: "unit must be a positive integer" });
      }
      try {
        const target = {
          ...(unit !== undefined ? { unit } : {}),
          ...(channel !== undefined ? { channel: channel as 1 | 2 } : {}),
        };
        return reply.code(200).send({ ok: true, ...(await coordinator.applyIngestToEncoder(target)) });
      } catch (err: unknown) {
        return reply.code(400).send({ error: errorMessage(err) });
      }
    }
  );

  // Change privacy of the selected (or given) broadcast: public, unlisted, private
  app.post<{ Body: { privacy?: string; broadcastId?: string } }>(
    "/api/v1/broadcasts/privacy",
    async (request, reply) => {
      const privacy = request.body?.privacy;
      if (privacy !== "public" && privacy !== "unlisted" && privacy !== "private") {
        return reply.code(400).send({ error: "privacy must be public, unlisted or private" });
      }
      try {
        return reply.code(200).send(await coordinator.setPrivacy(privacy, request.body?.broadcastId?.trim() || undefined));
      } catch (err: unknown) {
        return reply.code(400).send({ error: errorMessage(err) });
      }
    }
  );

  // Watch and embed URLs of the selected (or given) broadcast
  app.get<{ Querystring: { broadcastId?: string } }>("/api/v1/broadcasts/url", async (request, reply) => {
    try {
      return reply.code(200).send(await coordinator.getUrls(request.query.broadcastId?.trim() || undefined));
    } catch (err: unknown) {
      return reply.code(400).send({ error: errorMessage(err) });
    }
  });

  // Upload a thumbnail: raw image body (image/jpeg, image/png, image/gif, max 2 MB)
  app.post<{ Querystring: { broadcastId?: string } }>(
    "/api/v1/broadcasts/thumbnail",
    async (request, reply) => {
      const contentType = String(request.headers["content-type"] ?? "").split(";")[0]!.trim();
      const body = request.body;
      if (!["image/jpeg", "image/png", "image/gif"].includes(contentType) || !(body instanceof Uint8Array)) {
        return reply.code(400).send({ error: "send the image as the raw body with Content-Type image/jpeg, image/png or image/gif" });
      }
      if (body.length === 0 || body.length > THUMBNAIL_MAX_BYTES) {
        return reply.code(400).send({ error: `thumbnail must be 1 byte to ${THUMBNAIL_MAX_BYTES} bytes` });
      }
      try {
        const result = await coordinator.setThumbnail(body, contentType, request.query.broadcastId?.trim() || undefined);
        return reply.code(200).send({ ok: true, ...result });
      } catch (err: unknown) {
        return reply.code(400).send({ error: errorMessage(err) });
      }
    }
  );

  // Select a broadcast by ID or "auto"
  app.post<{ Body: { broadcastId?: string } }>(
    "/api/v1/broadcasts/select",
    async (request, reply) => {
      const id = request.body?.broadcastId?.trim();
      if (!id) {
        return reply.code(400).send({ error: "broadcastId is required" });
      }
      try {
        const selected = await coordinator.selectBroadcast(id);
        return reply.code(200).send(selected);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return reply.code(400).send({ error: msg });
      }
    }
  );

  // Create an ad-hoc broadcast
  app.post<{ Body: AdHocBroadcastInput }>(
    "/api/v1/broadcasts/create",
    async (request, reply) => {
      const body = (request.body || {}) as unknown as Record<string, unknown>;
      const parsed = parseBroadcastSettings(body);
      if (!parsed.ok) return reply.code(400).send({ error: parsed.error });
      if (!parsed.value.title) return reply.code(400).send({ error: "title is required" });
      const { language } = body as { language?: unknown };
      if (language !== undefined && !isLanguageTag(language)) {
        return reply.code(400).send({ error: "language must be a language tag such as fi or sv" });
      }

      try {
        const created = await coordinator.createAdHocBroadcast({
          ...parsed.value,
          title: parsed.value.title,
          ...(language !== undefined ? { language: language as string } : {}),
        });
        return reply.code(201).send(created);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return reply.code(500).send({ error: msg });
      }
    }
  );

  // Transition selected broadcast to live (body {"to":"testing"} stops at testing for a preview check)
  app.post<{ Body: { to?: string } | undefined }>("/api/v1/broadcasts/start", async (request, reply) => {
    const to = request.body?.to;
    if (to !== undefined && to !== "testing" && to !== "live") {
      return reply.code(400).send({ error: "to must be testing or live" });
    }
    try {
      const result = await coordinator.startBroadcast(to ?? "live");
      return reply.code(200).send(result);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return reply.code(400).send({ error: msg });
    }
  });

  // Ending step 1: returns a short-lived confirmToken, changes nothing
  app.post("/api/v1/broadcasts/stop/request", async (_request, reply) => {
    try {
      return reply.code(200).send(coordinator.stopRequest());
    } catch (err: unknown) {
      return reply.code(400).send({ error: errorMessage(err) });
    }
  });

  // Language of the video: metadata (defaultLanguage) and audio (defaultAudioLanguage; default the same)
  app.post<{ Body: { language?: string; audioLanguage?: string; broadcastId?: string } | undefined }>(
    "/api/v1/broadcasts/language",
    async (request, reply) => {
      const b = request.body ?? {};
      if (!isLanguageTag(b.language)) {
        return reply.code(400).send({ error: "language must be a language tag such as fi or sv" });
      }
      if (b.audioLanguage !== undefined && !isLanguageTag(b.audioLanguage)) {
        return reply.code(400).send({ error: "audioLanguage must be a language tag such as fi or sv" });
      }
      try {
        return reply.code(200).send(await coordinator.setLanguage(b.language, b.audioLanguage, b.broadcastId?.trim() || undefined));
      } catch (err: unknown) {
        return reply.code(400).send({ error: errorMessage(err) });
      }
    }
  );

  // Edit title, description, scheduled start or privacy (selected broadcast: use its id)
  app.patch<{
    Params: { id: string };
    Body: Record<string, unknown> | undefined;
  }>("/api/v1/broadcasts/:id", async (request, reply) => {
    const parsed = parseBroadcastSettings(request.body ?? {});
    if (!parsed.ok) return reply.code(400).send({ error: parsed.error });
    if (Object.keys(parsed.value).length === 0) {
      return reply.code(400).send({ error: "nothing to change" });
    }
    try {
      return reply.code(200).send(await coordinator.updateBroadcast(parsed.value, request.params.id));
    } catch (err: unknown) {
      return reply.code(400).send({ error: errorMessage(err) });
    }
  });

  // Transition selected broadcast to complete (body {"confirmToken"} when PITUBE_REQUIRE_STOP_CONFIRM=1)
  app.post<{ Body: { confirmToken?: string } | undefined }>("/api/v1/broadcasts/stop", async (request, reply) => {
    try {
      const result = await coordinator.stopBroadcast(request.body?.confirmToken);
      return reply.code(200).send(result);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return reply.code(400).send({ error: msg });
    }
  });

  // Current active broadcast details and preview URL
  app.get("/api/v1/broadcasts/current", async (_request, reply) => {
    const current = coordinator.getSelectedBroadcast();
    if (!current) {
      return reply.code(200).send({
        broadcast: null,
        state: coordinator.getState(),
        streamHealth: coordinator.getStreamHealth(),
        captions: coordinator.getCaptionsStats(),
      });
    }

    return reply.code(200).send({
      broadcast: current,
      state: coordinator.getState(),
      streamHealth: coordinator.getStreamHealth(),
      captions: coordinator.getCaptionsStats(),
    });
  });
}
