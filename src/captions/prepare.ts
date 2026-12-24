/**
 * Caption readiness for upcoming broadcasts. Both functions are idempotent and take their
 * YouTube and pitube actions as dependencies, so they can be tested without the network.
 *
 * correctUpcomingCaptions: for every upcoming (not yet live) broadcast, sets only the caption
 *   settings that differ: closed captions on, HTTP POST, normal latency, 30 s delay.
 *   Title, description, times, privacy, thumbnail, stream binding and auto start/stop stay as they are.
 *   Live, testing-finished and complete broadcasts are never touched.
 *
 * prepareNextBroadcast: selects the next broadcast (auto, within 6 h) unless the selected one is
 *   still upcoming, sets language fi and offset 0, switches sound captions on, then reads back.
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
  action: "updated" | "unchanged" | "skipped";
  fields: string[];
  reason?: string;
}

export interface CorrectDeps {
  listUpcoming: () => Promise<LiveBroadcastResource[]>;
  update: (id: string, settings: BroadcastSettings) => Promise<unknown>;
}

export async function correctUpcomingCaptions(deps: CorrectDeps): Promise<UpcomingCaptionResult[]> {
  const items = await deps.listUpcoming();
  const results: UpcomingCaptionResult[] = [];
  for (const item of items) {
    const base = { id: item.id, title: item.snippet.title, scheduledStartTime: item.snippet.scheduledStartTime };
    const state = item.status.lifeCycleStatus ?? "";
    if (!EDITABLE_STATES.has(state)) {
      results.push({ ...base, action: "skipped", fields: [], reason: `lifeCycleStatus ${state} is not editable` });
      continue;
    }
    const { settings, fields } = captionDiff(item);
    if (fields.length === 0) {
      results.push({ ...base, action: "unchanged", fields });
      continue;
    }
    await deps.update(item.id, settings);
    results.push({ ...base, action: "updated", fields });
  }
  return results;
}

export interface PrepareDeps {
  /** Broadcasts currently live or starting (lifeCycle live). */
  listLive: () => Promise<BroadcastSummary[]>;
  /** The selected broadcast id, or null. */
  selectedId: () => string | null;
  /** Selects the next upcoming broadcast (auto, within 6 h). Throws when there is none. */
  selectAuto: () => Promise<BroadcastSummary>;
  setLanguage: (language: string, broadcastId: string) => Promise<unknown>;
  setOffset: (offsetMs: number) => void;
  setSounds: (enabled: boolean) => void;
  /** Reads back the broadcast's caption settings from YouTube. */
  readBack: (id: string) => Promise<LiveBroadcastResource | null>;
  /** Current pitube runtime values, read back after the writes. */
  offsetMs: () => number;
  soundsEnabled: () => boolean;
}

export interface PrepareResult {
  ok: boolean;
  action: "prepared" | "kept" | "skipped_live" | "failed";
  broadcastId?: string;
  title?: string;
  checks: Record<string, boolean>;
  reason?: string;
}

export async function prepareNextBroadcast(deps: PrepareDeps, language = "fi"): Promise<PrepareResult> {
  const live = await deps.listLive();
  if (live.length > 0) {
    return { ok: true, action: "skipped_live", broadcastId: live[0]!.id, title: live[0]!.title, checks: {}, reason: "a broadcast is live; nothing was changed" };
  }

  let target: BroadcastSummary | null = null;
  const current = deps.selectedId();
  if (current) {
    const raw = await deps.readBack(current);
    if (raw && EDITABLE_STATES.has(raw.status.lifeCycleStatus)) {
      target = { id: raw.id, title: raw.snippet.title, privacy: raw.status.privacyStatus, status: "ready", embedUrl: "" } as BroadcastSummary;
    }
  }
  if (!target) {
    try {
      target = await deps.selectAuto();
    } catch (err: unknown) {
      return { ok: false, action: "failed", checks: {}, reason: err instanceof Error ? err.message : String(err) };
    }
  }

  await deps.setLanguage(language, target.id);
  deps.setOffset(0);
  deps.setSounds(true);

  const raw = await deps.readBack(target.id);
  const checks: Record<string, boolean> = {
    captionsOk: raw !== null && captionDiff(raw).fields.length === 0,
    offsetZero: deps.offsetMs() === 0,
    soundsOn: deps.soundsEnabled() === true,
  };
  const ok = Object.values(checks).every(Boolean);
  const failed = Object.entries(checks).filter(([, v]) => !v).map(([k]) => k);
  return {
    ok,
    action: ok ? "prepared" : "failed",
    broadcastId: target.id,
    title: target.title,
    checks,
    reason: ok ? undefined : `read-back failed: ${failed.join(", ")}`,
  };
}
