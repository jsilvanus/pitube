/**
 * Uploads a finished caption archive to a YouTube video as one caption track (captions.insert, or
 * captions.update with `replace`). Runs only when someone calls it (API or CLI); nothing is sent
 * automatically.
 *
 * Timing. Each archived run (<session>.vtt) has a zero: the estimated video start. Its header says
 * the source. Video time is measured from YouTube's actualStartTime, so every run is shifted by
 * (zero - actualStartTime). With source "youtube" that shift is 0; with "go-live" it is the gap
 * between pitube's go-live and YouTube's start. The actualStartTime is read from the video on every
 * upload (liveBroadcasts.list). The optional offsetMs is added on top; its default is 0.
 * Unproven: whether YouTube's 30 s broadcast delay moves the recorded video against captions.
 *
 * Quota (standard unit costs): liveBroadcasts.list 1, captions.list 50, captions.insert 400,
 * captions.update 450. A dry run does the reads only.
 *
 * Scope: captions.insert/update/list need youtube.force-ssl. Tokens from before that scope was added
 * answer 403 insufficientPermissions; the caller then gets a message asking for a new sign-in.
 */

import fs from "node:fs";
import path from "node:path";
import type { YouTubeAuth } from "../youtube/auth.js";
import type { QuotaCounter } from "../youtube/quota.js";

const API_BASE = "https://youtube.googleapis.com/youtube/v3";
const UPLOAD_BASE = "https://www.googleapis.com/upload/youtube/v3";
export const DEFAULT_CAPTION_LANGUAGE = "fi";
export const CAPTION_UPLOAD_OFFSET_LIMIT_MS = 60_000;
export const NEEDS_SIGN_IN_MESSAGE =
  "YouTube refused the caption upload: pitube's sign-in lacks the youtube.force-ssl scope. " +
  "Sign in again once (pitube auth youtube, then open /auth/youtube from a tunnel) and restart pitube.";

export interface ParsedCue {
  id: string;
  startMs: number;
  endMs: number;
  text: string;
}

export interface ParsedVtt {
  broadcastId: string | null;
  zeroMs: number | null;
  zeroSource: "youtube" | "go-live" | null;
  cues: ParsedCue[];
}

const TIME_RE = /^(\d{2}):(\d{2}):(\d{2})\.(\d{3})$/;

export function parseVttTime(value: string): number | null {
  const m = TIME_RE.exec(value.trim());
  if (!m) return null;
  return ((Number(m[1]) * 60 + Number(m[2])) * 60 + Number(m[3])) * 1000 + Number(m[4]);
}

/** vttTime from archive.ts, mirrored here so this module stands alone. */
export function formatVttTime(ms: number): string {
  const total = Math.max(0, Math.round(ms));
  const h = Math.floor(total / 3_600_000);
  const m = Math.floor((total % 3_600_000) / 60_000);
  const s = Math.floor((total % 60_000) / 1000);
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${pad(h)}:${pad(m)}:${pad(s)}.${pad(total % 1000, 3)}`;
}

/** Reads a WebVTT file written by the caption archive. */
export function parseArchiveVtt(text: string): ParsedVtt {
  const out: ParsedVtt = { broadcastId: null, zeroMs: null, zeroSource: null, cues: [] };
  const header = /NOTE broadcast (\S+); zero = video start (\S+) \(source: (youtube|go-live)\)/.exec(text);
  if (header) {
    out.broadcastId = header[1] === "none" ? null : header[1]!;
    out.zeroMs = Date.parse(header[2]!);
    out.zeroSource = header[3] as "youtube" | "go-live";
    if (!Number.isFinite(out.zeroMs)) out.zeroMs = null;
  }
  const blocks = text.split(/\r?\n\r?\n/);
  for (const block of blocks) {
    const lines = block.split(/\r?\n/).filter((l) => l.length > 0);
    const arrowIndex = lines.findIndex((l) => l.includes("-->"));
    if (arrowIndex < 0) continue;
    const [a, b] = lines[arrowIndex]!.split("-->").map((s) => s.trim());
    const startMs = parseVttTime(a!);
    const endMs = parseVttTime(b!.split(/\s+/)[0]!);
    if (startMs === null || endMs === null) continue;
    const id = arrowIndex > 0 ? lines[0]! : `cue-${out.cues.length + 1}`;
    const cueText = lines.slice(arrowIndex + 1).join(" ").trim();
    if (!cueText) continue;
    out.cues.push({ id, startMs, endMs, text: cueText });
  }
  return out;
}

export interface SessionInput {
  name: string;
  parsed: ParsedVtt;
}

export interface MergedCaptions {
  vtt: string;
  cues: ParsedCue[];
  shifts: { session: string; zeroMs: number; zeroSource: string; shiftMs: number; cues: number }[];
  dropped: number;
}

/**
 * Places every session's cues on the video timeline and merges them into one WebVTT text.
 * shift = zero - actualStart + offsetMs. Cues that end before the video starts are dropped; a cue
 * that starts before it is clamped to 0.
 */
export function mergeSessions(sessions: SessionInput[], actualStartMs: number, offsetMs = 0): MergedCaptions {
  const cues: ParsedCue[] = [];
  const shifts: MergedCaptions["shifts"] = [];
  let dropped = 0;
  for (const s of sessions) {
    if (s.parsed.zeroMs === null || s.parsed.zeroSource === null) throw new Error(`${s.name}: no zero time in the file header`);
    const shiftMs = s.parsed.zeroMs - actualStartMs + offsetMs;
    let kept = 0;
    for (const cue of s.parsed.cues) {
      const startMs = cue.startMs + shiftMs;
      const endMs = cue.endMs + shiftMs;
      if (endMs <= 0) { dropped += 1; continue; }
      cues.push({ id: cue.id, startMs: Math.max(0, startMs), endMs, text: cue.text });
      kept += 1;
    }
    shifts.push({ session: s.name, zeroMs: s.parsed.zeroMs, zeroSource: s.parsed.zeroSource, shiftMs, cues: kept });
  }
  cues.sort((x, y) => x.startMs - y.startMs || x.endMs - y.endMs);
  const body = cues
    .map((c, i) => `${c.id || `cue-${i + 1}`}\n${formatVttTime(c.startMs)} --> ${formatVttTime(c.endMs)}\n${c.text.replace(/\r?\n/g, " ")}\n`)
    .join("\n");
  return { vtt: `WEBVTT\n\n${body}`, cues, shifts, dropped };
}

/** Sessions in the archive folder whose header names the broadcast (or all of them when none given). */
export function findSessionFiles(dir: string, broadcastId: string | null, only?: string[]): SessionInput[] {
  if (!fs.existsSync(dir)) return [];
  const names = fs.readdirSync(dir).filter((f) => f.endsWith(".vtt")).sort();
  const sessions: SessionInput[] = [];
  for (const file of names) {
    const stem = file.slice(0, -4);
    if (only && only.length > 0 && !only.includes(stem)) continue;
    const parsed = parseArchiveVtt(fs.readFileSync(path.join(dir, file), "utf8"));
    if (!only && broadcastId && parsed.broadcastId !== broadcastId) continue;
    sessions.push({ name: stem, parsed });
  }
  return sessions;
}

export interface CaptionTrackRef {
  id: string;
  language: string | null;
  trackKind: string | null;
  name: string | null;
  isDraft: boolean | null;
}

export interface UploadOptions {
  videoId: string;
  dir: string;
  language?: string;
  name?: string;
  isDraft?: boolean;
  dryRun?: boolean;
  replace?: boolean;
  offsetMs?: number;
  /** Session file names (without extension) to use. Default: every session of this video. */
  sessions?: string[];
  auth: Pick<YouTubeAuth, "getAccessToken">;
  quota?: Pick<QuotaCounter, "record">;
  fetchFn?: typeof fetch;
}

export interface UploadResult {
  dryRun: boolean;
  videoId: string;
  language: string;
  name: string;
  isDraft: boolean;
  actualStart: string;
  sessions: MergedCaptions["shifts"];
  cues: number;
  droppedCues: number;
  bytes: number;
  existingTracks: CaptionTrackRef[];
  action: "none" | "insert" | "update";
  trackId?: string;
  quotaUnits: number;
}

const UNITS = { liveBroadcasts: 1, captionsList: 50, captionsInsert: 400, captionsUpdate: 450 } as const;

function trackRef(item: { id?: string; snippet?: Record<string, unknown> }): CaptionTrackRef {
  const s = item.snippet ?? {};
  return {
    id: String(item.id ?? ""),
    language: typeof s.language === "string" ? s.language : null,
    trackKind: typeof s.trackKind === "string" ? s.trackKind : null,
    name: typeof s.name === "string" ? s.name : null,
    isDraft: typeof s.isDraft === "boolean" ? s.isDraft : null,
  };
}

async function apiError(res: Response, what: string): Promise<Error> {
  const body = await res.text().catch(() => "");
  if (res.status === 403 && /insufficientPermissions/.test(body)) return new Error(NEEDS_SIGN_IN_MESSAGE);
  const reason = /"reason"\s*:\s*"([^"]+)"/.exec(body)?.[1];
  return new Error(`${what} failed: HTTP ${res.status}${reason ? ` (${reason})` : ""}`);
}

export function multipartBody(metadata: unknown, vtt: string, boundary: string): string {
  return [
    `--${boundary}`,
    "Content-Type: application/json; charset=UTF-8",
    "",
    JSON.stringify(metadata),
    `--${boundary}`,
    "Content-Type: text/vtt",
    "",
    vtt,
    `--${boundary}--`,
    "",
  ].join("\r\n");
}

export async function uploadCaptions(options: UploadOptions): Promise<UploadResult> {
  const fetchFn = options.fetchFn ?? fetch;
  const language = options.language ?? DEFAULT_CAPTION_LANGUAGE;
  const name = options.name ?? "";
  const isDraft = options.isDraft ?? false;
  const offsetMs = options.offsetMs ?? 0;
  if (!options.videoId) throw new Error("videoId is required");
  if (!/^[A-Za-z0-9_-]+$/.test(options.videoId)) throw new Error("videoId has characters YouTube does not use");
  if (!Number.isInteger(offsetMs) || Math.abs(offsetMs) > CAPTION_UPLOAD_OFFSET_LIMIT_MS) {
    throw new Error(`offsetMs must be an integer between -${CAPTION_UPLOAD_OFFSET_LIMIT_MS} and ${CAPTION_UPLOAD_OFFSET_LIMIT_MS}`);
  }

  const sessions = findSessionFiles(options.dir, options.videoId, options.sessions);
  if (sessions.length === 0) throw new Error(`no caption session files for ${options.videoId} in ${options.dir}`);

  const token = await options.auth.getAccessToken();
  const auth = { Authorization: `Bearer ${token}` };
  let quotaUnits = 0;
  const count = (path: string, method: string, units: number) => {
    options.quota?.record(path, method);
    quotaUnits += units;
  };

  // 1. YouTube's actual start of the video (the zero of the captions)
  const bRes = await fetchFn(`${API_BASE}/liveBroadcasts?part=liveStreamingDetails&id=${encodeURIComponent(options.videoId)}`, { headers: auth });
  count("/liveBroadcasts", "GET", UNITS.liveBroadcasts);
  if (!bRes.ok) throw await apiError(bRes, "liveBroadcasts.list");
  const bBody = (await bRes.json()) as { items?: { liveStreamingDetails?: { actualStartTime?: string } }[] };
  const actualStartIso = bBody.items?.[0]?.liveStreamingDetails?.actualStartTime;
  const actualStartMs = actualStartIso ? Date.parse(actualStartIso) : NaN;
  if (!Number.isFinite(actualStartMs)) {
    throw new Error(`YouTube has no actualStartTime for ${options.videoId}; the video must have gone live`);
  }

  const merged = mergeSessions(sessions, actualStartMs, offsetMs);

  // 2. Existing tracks in this language (reads only)
  const lRes = await fetchFn(`${API_BASE}/captions?part=snippet&videoId=${encodeURIComponent(options.videoId)}`, { headers: auth });
  count("/captions", "GET", UNITS.captionsList);
  if (!lRes.ok) throw await apiError(lRes, "captions.list");
  const lBody = (await lRes.json()) as { items?: unknown[] };
  const tracks = (lBody.items ?? []).map((i) => trackRef(i as Parameters<typeof trackRef>[0]));
  const same = tracks.find((t) => t.language === language && t.trackKind !== "asr");

  let action: UploadResult["action"];
  if (!same) action = "insert";
  else if (options.replace) action = "update";
  else throw new Error(`a ${language} caption track already exists (${same.id}); pass replace to update it`);

  const result: UploadResult = {
    dryRun: options.dryRun === true,
    videoId: options.videoId,
    language,
    name,
    isDraft,
    actualStart: new Date(actualStartMs).toISOString(),
    sessions: merged.shifts,
    cues: merged.cues.length,
    droppedCues: merged.dropped,
    bytes: Buffer.byteLength(merged.vtt),
    existingTracks: tracks,
    action: options.dryRun ? "none" : action,
    trackId: same?.id,
    quotaUnits: 0,
  };
  if (options.dryRun) {
    result.quotaUnits = quotaUnits + (action === "insert" ? UNITS.captionsInsert : UNITS.captionsUpdate);
    result.action = action;
    return result;
  }

  // 3. The write
  const boundary = `pitube${Date.now().toString(36)}`;
  const contentType = `multipart/related; boundary=${boundary}`;
  const snippet = { language, name, isDraft };
  let res: Response;
  if (action === "insert") {
    res = await fetchFn(`${UPLOAD_BASE}/captions?uploadType=multipart&part=snippet`, {
      method: "POST",
      headers: { ...auth, "Content-Type": contentType },
      body: multipartBody({ snippet: { videoId: options.videoId, ...snippet } }, merged.vtt, boundary),
    });
    count("/captions", "POST", UNITS.captionsInsert);
    if (!res.ok) throw await apiError(res, "captions.insert");
    const created = trackRef((await res.json()) as Parameters<typeof trackRef>[0]);
    result.trackId = created.id;
  } else {
    const updateUrl = `${UPLOAD_BASE}/captions/${encodeURIComponent(same!.id)}?uploadType=multipart&part=snippet`;
    res = await fetchFn(updateUrl, {
      method: "PUT",
      headers: { ...auth, "Content-Type": contentType },
      body: multipartBody({ id: same!.id, snippet }, merged.vtt, boundary),
    });
    count("/captions", "PUT", UNITS.captionsUpdate);
    if (!res.ok) throw await apiError(res, "captions.update");
  }
  result.quotaUnits = quotaUnits;
  return result;
}
