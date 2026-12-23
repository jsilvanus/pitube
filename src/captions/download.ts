/**
 * Downloads a video's caption tracks from YouTube (captions.list + captions.download).
 * Read-only on YouTube and on pitube: nothing is posted, nothing is changed, and no caption text
 * is logged. The downloaded file is written with mode 600 and only the caller decides where.
 *
 * Quota (standard unit costs): captions.list 50, captions.download 200.
 * captions.download needs the youtube.force-ssl (or youtubepartner) scope; the scope pitube asks
 * for at consent (youtube) may not be enough, and YouTube then answers 403 insufficientPermissions.
 */

import fs from "node:fs";
import path from "node:path";
import type { YouTubeAuth } from "../youtube/auth.js";

const API_BASE = "https://youtube.googleapis.com/youtube/v3";

/** Caption formats YouTube's captions.download accepts (tfmt). sbv keeps start and end per cue. */
export const CAPTION_FORMATS = ["sbv", "srt", "vtt"] as const;
export type CaptionFormat = (typeof CAPTION_FORMATS)[number];

export interface CaptionTrackSummary {
  id: string;
  language: string | null;
  trackKind: string | null;
  status: string | null;
  isDraft: boolean | null;
  lastUpdated: string | null;
  name: string | null;
}

/** Keeps only the fields that are safe to print: no caption text is in the list response anyway. */
export function parseCaptionTracks(body: unknown): CaptionTrackSummary[] {
  const items = (body as { items?: unknown[] } | null)?.items;
  if (!Array.isArray(items)) return [];
  return items.map((item) => {
    const i = item as { id?: string; snippet?: Record<string, unknown> };
    const s = i.snippet ?? {};
    return {
      id: String(i.id ?? ""),
      language: typeof s.language === "string" ? s.language : null,
      trackKind: typeof s.trackKind === "string" ? s.trackKind : null,
      status: typeof s.status === "string" ? s.status : null,
      isDraft: typeof s.isDraft === "boolean" ? s.isDraft : null,
      lastUpdated: typeof s.lastUpdated === "string" ? s.lastUpdated : null,
      name: typeof s.name === "string" ? s.name : null,
    };
  });
}

export function captionsListUrl(videoId: string): string {
  const q = new URLSearchParams({ part: "snippet", videoId });
  return `${API_BASE}/captions?${q.toString()}`;
}

export function captionsDownloadUrl(trackId: string, format: CaptionFormat): string {
  const q = new URLSearchParams({ tfmt: format });
  return `${API_BASE}/captions/${encodeURIComponent(trackId)}?${q.toString()}`;
}

export interface DownloadOptions {
  videoId: string;
  auth: Pick<YouTubeAuth, "getAccessToken">;
  /** Track to download; default: every track listed (each goes to its own file). */
  trackId?: string;
  format?: CaptionFormat;
  /** Output path. With several tracks the track id is added before the extension. */
  outFile: string;
  fetchFn?: typeof fetch;
}

export interface DownloadResult {
  tracks: CaptionTrackSummary[];
  downloaded: { trackId: string; file: string; bytes: number; cues: number }[];
}

/** Count of SBV/SRT/VTT timing lines, so the caller can check the file without reading its text. */
export function countCues(text: string): number {
  return text.split(/\r?\n/).filter((line) => /^\d{1,2}:\d{2}:\d{2}[.,]\d{3}\s*,\s*\d{1,2}:\d{2}:\d{2}[.,]\d{3}/.test(line) || /-->/.test(line)).length;
}

function outPathFor(outFile: string, trackId: string, multi: boolean): string {
  if (!multi) return outFile;
  const ext = path.extname(outFile);
  const base = ext ? outFile.slice(0, -ext.length) : outFile;
  return `${base}.${trackId}${ext}`;
}

async function call(fetchFn: typeof fetch, url: string, token: string): Promise<Response> {
  return fetchFn(url, { headers: { Authorization: `Bearer ${token}` } });
}

export async function downloadCaptions(options: DownloadOptions): Promise<DownloadResult> {
  const fetchFn = options.fetchFn ?? fetch;
  const format = options.format ?? "sbv";
  const token = await options.auth.getAccessToken();

  const listRes = await call(fetchFn, captionsListUrl(options.videoId), token);
  if (!listRes.ok) throw new Error(`captions.list failed: HTTP ${listRes.status} ${await safeText(listRes)}`);
  const tracks = parseCaptionTracks(await listRes.json());

  const chosen = options.trackId ? tracks.filter((t) => t.id === options.trackId) : tracks;
  if (chosen.length === 0) throw new Error(options.trackId ? `no caption track ${options.trackId} on this video` : "no caption tracks on this video");

  const downloaded: DownloadResult["downloaded"] = [];
  for (const track of chosen) {
    const res = await call(fetchFn, captionsDownloadUrl(track.id, format), token);
    if (!res.ok) {
      const detail = await safeText(res);
      throw new Error(`captions.download failed for track ${track.id}: HTTP ${res.status} ${detail}`);
    }
    const text = await res.text();
    const file = outPathFor(options.outFile, track.id, chosen.length > 1);
    fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    fs.writeFileSync(file, text, { mode: 0o600 });
    fs.chmodSync(file, 0o600);
    downloaded.push({ trackId: track.id, file, bytes: Buffer.byteLength(text), cues: countCues(text) });
  }
  return { tracks, downloaded };
}

async function safeText(res: Response): Promise<string> {
  try {
    // Error bodies are JSON with a reason; keep the short reason, drop anything long.
    const body = await res.text();
    const reason = /"reason"\s*:\s*"([^"]+)"/.exec(body)?.[1];
    return reason ? `(${reason})` : "";
  } catch {
    return "";
  }
}
