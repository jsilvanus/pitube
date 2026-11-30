/**
 * Parses the broadcast settings accepted by the create and edit routes (one shape for both).
 * Only keys present in the input appear in the result, so an edit changes just what was sent.
 * Defaults (captions on, HTTP POST, normal latency, 30 s delay, not made for kids) are applied
 * by the YouTube client on create, not here.
 */
import type { BroadcastSettings } from "./youtube/types.js";
import type { BroadcastPrivacy } from "./types.js";

export type ParsedBroadcastSettings =
  | { ok: true; value: BroadcastSettings }
  | { ok: false; error: string };

const PRIVACY: BroadcastPrivacy[] = ["public", "unlisted", "private"];
/** YouTube latency values. `low` and `ultraLow` are allowed when asked for; the default is `normal`. */
const LATENCY = ["normal", "low", "ultraLow"] as const;
const MAX_DELAY_MS = 900_000;

const BOOLEAN_KEYS = [
  "enableClosedCaptions",
  "enableEmbed",
  "enableDvr",
  "enableAutoStart",
  "enableAutoStop",
  "recordFromStart",
  "madeForKids",
  "enableMonitorStream",
] as const;

const STRING_KEYS = ["title", "description", "scheduledStartTime", "scheduledEndTime"] as const;

export function parseBroadcastSettings(input: Record<string, unknown>): ParsedBroadcastSettings {
  const out: BroadcastSettings = {};

  for (const key of STRING_KEYS) {
    const v = input[key];
    if (v === undefined) continue;
    if (typeof v !== "string") return fail(`${key} must be a string`);
    if (key === "title") {
      if (!v.trim()) return fail("title cannot be empty");
      out.title = v.trim();
    } else if (key === "description") {
      out.description = v;
    } else {
      if (v !== "" && Number.isNaN(Date.parse(v))) return fail(`${key} must be an ISO 8601 date-time`);
      out[key] = v;
    }
  }

  if (input.privacy !== undefined) {
    if (!PRIVACY.includes(input.privacy as BroadcastPrivacy)) return fail("privacy must be public, unlisted or private");
    out.privacy = input.privacy as BroadcastPrivacy;
  }

  if (input.latencyPreference !== undefined) {
    if (!LATENCY.includes(input.latencyPreference as (typeof LATENCY)[number])) {
      return fail("latencyPreference must be normal, low or ultraLow");
    }
    out.latencyPreference = input.latencyPreference as (typeof LATENCY)[number];
  }

  if (input.closedCaptionsType !== undefined) {
    if (input.closedCaptionsType !== "closedCaptionsHttpPost") {
      return fail("closedCaptionsType must be closedCaptionsHttpPost (pitube sends captions by HTTP POST)");
    }
    out.closedCaptionsType = "closedCaptionsHttpPost";
  }

  if (input.projection !== undefined) {
    if (input.projection !== "rectangular" && input.projection !== "360") return fail("projection must be rectangular or 360");
    out.projection = input.projection;
  }

  if (input.broadcastStreamDelayMs !== undefined) {
    const d = input.broadcastStreamDelayMs;
    if (typeof d !== "number" || !Number.isInteger(d) || d < 0 || d > MAX_DELAY_MS) {
      return fail(`broadcastStreamDelayMs must be an integer from 0 to ${MAX_DELAY_MS}`);
    }
    out.broadcastStreamDelayMs = d;
  }

  for (const key of BOOLEAN_KEYS) {
    const v = input[key];
    if (v === undefined) continue;
    if (typeof v !== "boolean") return fail(`${key} must be true or false`);
    out[key] = v;
  }

  if (out.scheduledStartTime && out.scheduledEndTime && out.scheduledEndTime !== "" && out.scheduledStartTime !== "") {
    if (Date.parse(out.scheduledEndTime) <= Date.parse(out.scheduledStartTime)) {
      return fail("scheduledEndTime must be after scheduledStartTime");
    }
  }

  return { ok: true, value: out };
}

function fail(error: string): ParsedBroadcastSettings {
  return { ok: false, error };
}
