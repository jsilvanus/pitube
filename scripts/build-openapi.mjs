// Writes openapi/openapi.json from the table below. Run: pnpm run openapi
// tests/openapi.test.ts checks that every operation here is a registered route.
import { writeFileSync } from "node:fs";

const idParam = { name: "id", in: "path", required: true, schema: { type: "string" } };
const body = (schema, required = true) => ({ required, content: { "application/json": { schema } } });
const privacy = { enum: ["public", "unlisted", "private"] };
const optionalBroadcastId = { name: "broadcastId", in: "query", schema: { type: "string" } };
// Every broadcast setting (create and edit share it). Omitted keys are left alone on edit and take the defaults on create.
const boolProp = (description) => ({ type: "boolean", description });
const settingsProperties = {
  title: { type: "string" },
  description: { type: "string" },
  privacy,
  scheduledStartTime: { type: "string", format: "date-time", description: "Default now on create" },
  scheduledEndTime: { type: "string", format: "date-time", description: "Must be after scheduledStartTime" },
  latencyPreference: { enum: ["normal", "low", "ultraLow"], description: "Default normal (never low unless asked)" },
  enableClosedCaptions: boolProp("Closed captions on. Default true"),
  closedCaptionsType: { enum: ["closedCaptionsHttpPost"], description: "Default closedCaptionsHttpPost; the only value pitube accepts" },
  enableEmbed: boolProp("Allow embedding. Default true"),
  enableDvr: boolProp("DVR (rewind) during the stream"),
  enableAutoStart: boolProp("Start automatically when the stream receives data"),
  enableAutoStop: boolProp("Stop automatically when the stream ends"),
  recordFromStart: boolProp("Record from the start of the broadcast"),
  projection: { enum: ["rectangular", "360"] },
  madeForKids: boolProp("Made for kids (self-declared). Default false"),
  enableMonitorStream: boolProp("Monitor stream for the operator. Default true"),
  broadcastStreamDelayMs: { type: "integer", minimum: 0, maximum: 900000, description: "Live broadcast delay in ms. Default 30000. Only settable before the broadcast goes live" },
};

// [method, path, operationId, summary, extras]
const ops = [
  ["get", "/health", "health", "Liveness", { open: true }],
  ["get", "/api/v1/status", "status", "State, level (idle|upcoming|testing|live|unhealthy|ended), selected broadcast, stream health, caption counters", {}],
  ["get", "/api/v1/mode", "mode-get", "Current coordinator mode (off|on_staging|on_live|auto)", {}],
  ["post", "/api/v1/mode", "mode-set", "Set coordinator mode (off|on_staging|on_live|auto)", {
    body: body({ type: "object", required: ["mode"], properties: { mode: { enum: ["off", "on_staging", "on_live", "auto"] } } }) }],
  ["get", "/api/v1/events", "events", "Server-Sent Events: status, broadcast.status, broadcast.transition, stream.health, auth.health", { sse: true }],
  ["get", "/api/v1/auth/health", "auth-health", "Sign-in state without secrets (unchecked|ok|revoked|refresh_failed)", {}],
  ["post", "/api/v1/auth/check", "auth-check", "Refresh the token now and report health", {}],
  ["get", "/api/v1/broadcasts", "broadcasts-list", "List broadcasts", { query: [{ name: "status", in: "query", schema: { enum: ["upcoming", "active", "completed", "all"] } }] }],
  ["get", "/api/v1/broadcasts/current", "broadcasts-current", "Selected broadcast, stream health and caption counters", {}],
  ["post", "/api/v1/broadcasts/select", "broadcasts-select", "Select a broadcast by id, or auto (within 60 minutes of now)", {
    body: body({ type: "object", required: ["broadcastId"], properties: { broadcastId: { type: "string" } } }) }],
  ["post", "/api/v1/broadcasts/create", "broadcasts-create", "Create a broadcast (default unlisted, captions on by HTTP POST, normal latency, 30 s delay) and select it. Every setting in the body is optional", {
    status: 201,
    body: body({ type: "object", required: ["title"], properties: {
      ...settingsProperties,
      autoSelect: { type: "boolean" },
      language: { type: "string", example: "fi", description: "BCP-47 tag; default PITUBE_BROADCAST_LANGUAGE (fi)" } } }) }],
  ["post", "/api/v1/broadcasts/language", "broadcasts-language", "Set the video's language (metadata) and audio language (default: the same) of the selected or given broadcast", {
    body: body({ type: "object", required: ["language"], properties: { language: { type: "string", example: "fi" }, audioLanguage: { type: "string", example: "fi" }, broadcastId: { type: "string" } } }) }],
  ["patch", "/api/v1/broadcasts/{id}", "broadcasts-update", "Change any broadcast setting; only the keys sent change. Settings YouTube refuses once live fail with YouTube's message", {
    params: [idParam],
    body: body({ type: "object", properties: settingsProperties }) }],
  ["post", "/api/v1/broadcasts/privacy", "broadcasts-privacy", "Change privacy of the selected (or given) broadcast", {
    body: body({ type: "object", required: ["privacy"], properties: { privacy, broadcastId: { type: "string" } } }) }],
  ["get", "/api/v1/broadcasts/url", "broadcasts-url", "Watch and embed URLs, privacy and status", { query: [optionalBroadcastId] }],
  ["post", "/api/v1/broadcasts/thumbnail", "broadcasts-thumbnail", "Upload a thumbnail (raw image body, max 2 MB). CLI: --file <path>", {
    query: [optionalBroadcastId],
    body: { required: true, content: { "image/jpeg": {}, "image/png": {}, "image/gif": {} } } }],
  ["post", "/api/v1/broadcasts/start", "broadcasts-start", "Refused until the stream receives data. ready -> testing -> live; to=testing stops at testing", {
    body: body({ type: "object", properties: { to: { enum: ["testing", "live"] } } }, false) }],
  ["post", "/api/v1/broadcasts/stop/request", "broadcasts-stop-request", "Ending step 1: returns a short-lived confirmToken, changes nothing", {}],
  ["post", "/api/v1/broadcasts/stop", "broadcasts-stop", "Ending step 2: complete the broadcast (confirmToken required when PITUBE_REQUIRE_STOP_CONFIRM=1)", {
    body: body({ type: "object", properties: { confirmToken: { type: "string" } } }, false) }],
  ["get", "/api/v1/streams", "streams-list", "List streams with status and health (never the key)", {}],
  ["post", "/api/v1/streams/create", "streams-create", "Create a reusable RTMP stream", {
    status: 201, body: body({ type: "object", properties: { title: { type: "string" } } }, false) }],
  ["post", "/api/v1/ingest/apply", "ingest-apply", "Push the selected broadcast's RTMP target to piencoder (needs PITUBE_ENCODER_URL)", {
    body: body({ type: "object", properties: { unit: { type: "integer" }, channel: { type: "integer", enum: [1, 2] } } }, false) }],
  ["get", "/api/v1/logging", "logging-get", "Timing log state: timing on/off, until (auto-off time), dropped and record counters. Records never hold caption text", {}],
  ["put", "/api/v1/logging", "logging-set", "Switch the timing log on (ttlMinutes 1-1440, default 240; then it switches itself off) or off", {
    body: body({ type: "object", required: ["timing"], properties: { timing: { type: "boolean" }, ttlMinutes: { type: "integer", minimum: 1, maximum: 1440 } } }) }],
  ["get", "/api/v1/logging/timing", "logging-timing", "Timing records since an epoch-ms time, oldest first (limit 1-1000, newest kept)", {
    query: [{ name: "since", in: "query", schema: { type: "number" } }, { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 1000 } }] }],
  ["get", "/api/v1/metrics/quota", "metrics-quota", "Estimated YouTube Data API quota for the current Pacific day: day, units and calls per endpoint, total, remaining against the daily limit. Read-only; YouTube's own accounting is authoritative", {}],
  ["get", "/api/v1/captions/offset", "captions-offset-get", "Runtime caption offset in ms added to every caption stamp (default 0)", {}],
  ["put", "/api/v1/captions/offset", "captions-offset-set", "Set the runtime caption offset (integer -60000..60000). Applies to the next caption; kept across restarts", {
    body: body({ type: "object", required: ["offsetMs"], properties: { offsetMs: { type: "integer", minimum: -60000, maximum: 60000 } } }) }],
  ["get", "/api/v1/captions/music", "captions-music-get", "Music caption settings: enabled (default false), text, minSeconds, repeatSeconds", {}],
  ["put", "/api/v1/captions/music", "captions-music-set", "Set the music caption: enabled, text (1-40 chars), minSeconds (1-60), repeatSeconds (0 or 15-300)", {
    body: body({ type: "object", properties: { enabled: { type: "boolean" }, text: { type: "string", maxLength: 40 }, minSeconds: { type: "integer", minimum: 1, maximum: 60 }, repeatSeconds: { type: "integer" } } }, false) }],
  ["post", "/api/v1/captions/correct-upcoming", "captions-correct-upcoming", "Correct the caption settings of every upcoming broadcast (not live, not complete): closed captions on, HTTP POST, normal latency, 30 s delay. Writes only the settings that differ; title, times, privacy, thumbnail and stream binding are kept. A refused broadcast is reported as failed and the others still run (502 when any failed). Broadcasts whose start is more than 6 h past, or with no start time, are skipped with a reason, not failed. Idempotent", {}],
  ["post", "/api/v1/captions/prepare-next", "captions-prepare-next", "Get the broadcast that starts next ready. Picks the earliest upcoming one (not the one selected earlier); acts only when it starts within 90 min. Corrects its caption settings, selects it, language fi, offset 0, sound captions on, then reads back. Answers nothing_upcoming, not_due or skipped_live (ok) when there is nothing to do; 409 when a check or a YouTube change fails. Never changes anything while a broadcast is live. Idempotent", {}],
  ["post", "/api/v1/captions/upload", "captions-upload-api", "Upload the archived captions of a video as one caption track (captions.insert; replace to update an existing track). Only when called. dryRun reads only. Default language fi, offsetMs 0", {
    body: body({ type: "object", required: ["videoId"], properties: {
      videoId: { type: "string" },
      language: { type: "string", example: "fi", description: "Default fi" },
      name: { type: "string", maxLength: 150 },
      isDraft: boolProp("Upload as a draft (not shown to viewers). Default false"),
      dryRun: boolProp("Read and check only; nothing is written. Default false"),
      replace: boolProp("Update the existing track in this language instead of refusing. Default false"),
      offsetMs: { type: "integer", minimum: -60000, maximum: 60000, description: "Added to every caption time. Default 0" },
      sessions: { type: "array", items: { type: "string" }, description: "Archive session names (without extension). Default: every session of the video" } } }) }],
];

const paths = {};
for (const [method, path, operationId, summary, x] of ops) {
  const parameters = [...(x.params ?? []), ...(x.query ?? [])];
  paths[path] ??= {};
  paths[path][method] = {
    operationId,
    summary,
    ...(x.open ? { security: [] } : {}),
    ...(parameters.length ? { parameters } : {}),
    ...(x.body ? { requestBody: x.body } : {}),
    responses: {
      [x.status ?? 200]: { description: "OK", ...(x.sse ? { content: { "text/event-stream": {} } } : {}) },
      default: { description: "Error {error: string}" },
    },
  };
}

const doc = {
  openapi: "3.0.3",
  info: { title: "pitube", version: "0.1.0", description: "The Pi's only YouTube connection: broadcasts, streams, lifecycle and live captions. Never touches video." },
  servers: [{ url: "http://127.0.0.1:3500" }],
  security: [{ bearer: [] }],
  components: { securitySchemes: { bearer: { type: "http", scheme: "bearer" } } },
  paths,
};
writeFileSync(new URL("../openapi/openapi.json", import.meta.url), JSON.stringify(doc, null, 2) + "\n");
