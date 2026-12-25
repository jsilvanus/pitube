/**
 * Caption readiness for upcoming broadcasts. Both functions are idempotent and take their
 * YouTube and pitube actions as dependencies, so they can be tested without the network.
 *
 * correctUpcomingCaptions: for every upcoming (not yet live) broadcast, sets only the caption
 *   settings that differ: closed captions on, HTTP POST, normal latency, 30 s delay.
 *   Title, description, times, privacy, thumbnail, stream binding and auto start/stop stay as they are.
 *   Live, testing-finished and complete broadcasts are never touched.
 *
 * prepareNextBroadcast: meant to run every 15 to 30 minutes. It picks the broadcast that starts
 *   next (not one selected earlier), and acts only when that one starts within WINDOW_AHEAD_MS.
 *   It corrects that broadcast's caption settings, selects it, sets language fi and offset 0,
 *   switches sound captions on, then reads back. Nothing upcoming is a normal result (ok).
 *   It does nothing while a broadcast is live, so a live one is never disturbed.
 */
import type { BroadcastSummary } from "../types.js";
import type { BroadcastSettings, LiveBroadcastResource } from "../youtube/types.js";

export const CAPTION_TARGET = {
  enableClosedCaptions: true,
  closedCaptionsType: "closedCaptionsHttpPost",
  latencyPreference: "normal",
  broadcastStreamDelayMs: 30000,
} as const;

/** Act on the next broadcast only when it starts within this time. */
export const WINDOW_AHEAD_MS = 90 * 60_000;
/** A broadcast that should have started this long ago but is still not live still counts. */
export const LOOKBEHIND_MS = 3 * 3_600_000;

/** Lifecycle states in which settings may still change. */
const EDITABLE_STATES = new Set(["created", "ready", "testing"]);

export interface CaptionDiff {
  settings: BroadcastSettings;
  fields: string[];
}

/** The caption settings that differ from the target. Empty `fields` means nothing to write. */
export function captionDiff(item: LiveBroadcastResource): CaptionDiff {
  const cd = (item.contentDetails ?? {}) as Record<string, unknown> & {
    monitorStream?: { broadcastStreamDelayMs?: number };
  };
  const settings: BroadcastSettings = {};
  const fields: string[] = [];
  if (cd.enableClosedCaptions !== CAPTION_TARGET.enableClosedCaptions) {
    settings.enableClosedCaptions = CAPTION_TARGET.enableClosedCaptions;
    fields.push("enableClosedCaptions");
  }
  if (cd.closedCaptionsType !== CAPTION_TARGET.closedCaptionsType) {
    settings.closedCaptionsType = CAPTION_TARGET.closedCaptionsType;
    fields.push("closedCaptionsType");
  }
  if (cd.latencyPreference !== CAPTION_TARGET.latencyPreference) {
    settings.latencyPreference = CAPTION_TARGET.latencyPreference;
    fields.push("latencyPreference");
  }
  if (cd.monitorStream?.broadcastStreamDelayMs !== CAPTION_TARGET.broadcastStreamDelayMs) {
    settings.broadcastStreamDelayMs = CAPTION_TARGET.broadcastStreamDelayMs;
    fields.push("broadcastStreamDelayMs");
  }
  return { settings, fields };
}

export interface UpcomingCaptionResult {
  id: string;
  title: string;
  scheduledStartTime?: string;
  action: "updated" | "unchanged" | "skipped" | "failed";
  fields: string[];
  reason?: string;
}

export interface CorrectDeps {
  listUpcoming: () => Promise<LiveBroadcastResource[]>;
  update: (id: string, settings: BroadcastSettings) => Promise<unknown>;
}

/**
 * Corrects every upcoming broadcast. One refused broadcast (e.g. YouTube refuses a change in the
 * testing state) does not stop the others: it is reported as "failed" and the rest carry on.
 */
/**
 * An upcoming broadcast whose scheduled start is this far in the past is stale (a test, or a
 * forgotten one YouTube still lists as upcoming). It is skipped, not failed. 6 h covers a service
 * that starts late, and matches the auto-select window.
 */
export const STALE_AFTER_MS = 6 * 3_600_000;

export interface CorrectOptions {
  now?: number;
  staleAfterMs?: number;
}

export async function correctUpcomingCaptions(deps: CorrectDeps, options: CorrectOptions = {}): Promise<UpcomingCaptionResult[]> {
  const items = await deps.listUpcoming();
  const now = options.now ?? Date.now();
  const staleAfterMs = options.staleAfterMs ?? STALE_AFTER_MS;
  const results: UpcomingCaptionResult[] = [];
  for (const item of items) {
    const base = { id: item.id, title: item.snippet.title, scheduledStartTime: item.snippet.scheduledStartTime };
    const state = item.status.lifeCycleStatus ?? "";
    if (!EDITABLE_STATES.has(state)) {
      results.push({ ...base, action: "skipped", fields: [], reason: `lifeCycleStatus ${state} is not editable` });
      continue;
    }
    if (!item.snippet.scheduledStartTime) {
      results.push({ ...base, action: "skipped", fields: [], reason: "no scheduled start time" });
      continue;
    }
    if (Date.parse(item.snippet.scheduledStartTime) < now - staleAfterMs) {
      results.push({ ...base, action: "skipped", fields: [], reason: `scheduled start is more than ${Math.round(staleAfterMs / 3_600_000)} h in the past (stale)` });
      continue;
    }
    const { settings, fields } = captionDiff(item);
    if (fields.length === 0) {
      results.push({ ...base, action: "unchanged", fields });
      continue;
    }
    try {
      await deps.update(item.id, settings);
      results.push({ ...base, action: "updated", fields });
    } catch (err: unknown) {
      results.push({ ...base, action: "failed", fields, reason: errorText(err) });
    }
  }
  return results;
}

export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Upcoming broadcasts that may still need work, earliest start first. */
export function pickNext(items: LiveBroadcastResource[], now: number): LiveBroadcastResource | null {
  const candidates = items
    .filter((i) => EDITABLE_STATES.has(i.status.lifeCycleStatus) && i.snippet.scheduledStartTime)
    .filter((i) => Date.parse(i.snippet.scheduledStartTime!) >= now - LOOKBEHIND_MS)
    .sort((a, b) => Date.parse(a.snippet.scheduledStartTime!) - Date.parse(b.snippet.scheduledStartTime!));
  return candidates[0] ?? null;
}

export interface PrepareDeps {
  /** Broadcasts currently live (lifeCycle live). */
  listLive: () => Promise<BroadcastSummary[]>;
  /** Upcoming broadcasts as YouTube returns them (raw). */
  listUpcoming: () => Promise<LiveBroadcastResource[]>;
  /** The selected broadcast id, or null. */
  selectedId: () => string | null;
  /** Selects one broadcast by id. */
  select: (id: string) => Promise<unknown>;
  update: (id: string, settings: BroadcastSettings) => Promise<unknown>;
  /** The video's defaultLanguage as YouTube has it now (undefined when not set). */
  getLanguage: (broadcastId: string) => Promise<string | undefined>;
  setLanguage: (language: string, broadcastId: string) => Promise<unknown>;
  setOffset: (offsetMs: number) => void;
  setSounds: (enabled: boolean) => void;
  readBack: (id: string) => Promise<LiveBroadcastResource | null>;
  offsetMs: () => number;
  soundsEnabled: () => boolean;
  now: () => number;
}

export interface PrepareResult {
  ok: boolean;
  action: "prepared" | "not_due" | "nothing_upcoming" | "skipped_live" | "failed";
  broadcastId?: string;
  title?: string;
  startsAt?: string;
  corrected?: string[];
  checks?: Record<string, boolean>;
  reason?: string;
}

export async function prepareNextBroadcast(deps: PrepareDeps, language = "fi"): Promise<PrepareResult> {
  const live = await deps.listLive();
  if (live.length > 0) {
    return { ok: true, action: "skipped_live", broadcastId: live[0]!.id, title: live[0]!.title, reason: "a broadcast is live; nothing was changed" };
  }

  const next = pickNext(await deps.listUpcoming(), deps.now());
  if (!next) return { ok: true, action: "nothing_upcoming" };

  const base = { broadcastId: next.id, title: next.snippet.title, startsAt: next.snippet.scheduledStartTime };
  const startsInMs = Date.parse(next.snippet.scheduledStartTime!) - deps.now();
  if (startsInMs > WINDOW_AHEAD_MS) return { ok: true, action: "not_due", ...base };

  const { settings, fields } = captionDiff(next);
  if (fields.length > 0) {
    try {
      await deps.update(next.id, settings);
    } catch (err: unknown) {
      return { ok: false, action: "failed", ...base, reason: `caption update refused: ${errorText(err)}` };
    }
  }

  if (deps.selectedId() !== next.id) {
    try {
      await deps.select(next.id);
    } catch (err: unknown) {
      return { ok: false, action: "failed", ...base, reason: `select failed: ${errorText(err)}` };
    }
  }

  // Write the language only when it differs, so a prepared broadcast is not edited again and again.
  try {
    if ((await deps.getLanguage(next.id)) !== language) {
      await deps.setLanguage(language, next.id);
    }
  } catch (err: unknown) {
    return { ok: false, action: "failed", ...base, reason: `language failed: ${errorText(err)}` };
  }
  deps.setOffset(0);
  deps.setSounds(true);

  const raw = await deps.readBack(next.id);
  const checks: Record<string, boolean> = {
    captionsOk: raw !== null && captionDiff(raw).fields.length === 0,
    selectedOk: deps.selectedId() === next.id,
    offsetZero: deps.offsetMs() === 0,
    soundsOn: deps.soundsEnabled() === true,
  };
  const failed = Object.entries(checks).filter(([, v]) => !v).map(([k]) => k);
  return {
    ok: failed.length === 0,
    action: failed.length === 0 ? "prepared" : "failed",
    ...base,
    corrected: fields,
    checks,
    reason: failed.length === 0 ? undefined : `read-back failed: ${failed.join(", ")}`,
  };
}
