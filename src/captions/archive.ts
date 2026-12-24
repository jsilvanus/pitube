/**
 * Caption archive: keeps every caption that pitube sends to YouTube, per caption session (one live
 * sender = one broadcast run). Two files per session in PITUBE_CAPTION_ARCHIVE_DIR:
 *
 *   <session>.jsonl  as sent. One JSON line per POST attempt: the exact body string (YouTube's format:
 *                    timestamp line, then the caption text), the caption sequence, the stamp, the status,
 *                    and the kind (speech, sound, music). The first line is the session header.
 *   <session>.vtt    WebVTT view of the successfully sent captions. Zero is the estimated video start:
 *                    YouTube's actualStartTime when known, otherwise pitube's own go-live time (the
 *                    header says which one was used). Sound captions have the id "sound-<seq>" and
 *                    their [bracketed] text, so they are easy to find.
 *
 * Saving never delays or breaks sending: writes run one after another on a background queue, and
 * any error is reported once as a warning without the caption text. Files hold real speech, so they
 * belong in the data folder on the Pi and never in git.
 */

import fs from "node:fs";
import path from "node:path";
import { summarizeTiming, type CaptionTiming } from "./timing.js";

export type VideoStartSource = "youtube" | "go-live";

export interface CaptionSessionInfo {
  broadcastId: string | null;
  /** Estimated video start (epoch ms): the zero of the WebVTT file. */
  videoStartMs: number;
  videoStartSource: VideoStartSource;
}

export interface CaptionArchiveEntry {
  /** speech | sound | music */
  kind: string;
  /** True for sound-tag and music captions ("[Urut]", "[Musiikkia]"). */
  sound: boolean;
  tag?: string;
  text: string;
  ytSeq: number;
  /** Timestamp line of the POST body (UTC, no Z). */
  bodyTimestamp: string | null;
  /** The exact POST body: bodyTimestamp, newline, text, newline. */
  body: string | null;
  stampMs: number;
  offsetMs: number;
  delayMs: number;
  ok: boolean;
  statusCode: number | null;
  error?: string;
  postSentAt: number | null;
  postAnsweredAt: number | null;
  gatewaySeq?: number;
  auditorSeq?: number | null;
  /** Sound captions: ms from when the sound was recognised to when its POST was sent. */
  lagMs?: number;
  startedAt?: number;
  endedAt?: number;
  /** Per-caption timing block (speech captions; see timing.ts). */
  timing?: CaptionTiming;
}

export interface CaptionArchiveOptions {
  /** Folder for the files. Null disables the archive. */
  dir: string | null;
  /** Called with a short message when a write fails (never with caption text). */
  onError?: (message: string) => void;
}

interface Cue {
  id: string;
  startMs: number;
  endMs: number;
  text: string;
}

interface ActiveSession {
  file: string;
  info: CaptionSessionInfo;
}

/** Cue length estimate for the WebVTT view (YouTube shows the text as it is sent). */
export function cueDurationMs(text: string): number {
  return Math.min(6000, Math.max(2000, text.length * 70));
}

/** hh:mm:ss.mmm for WebVTT; negative times are clamped to 0. */
export function vttTime(ms: number): string {
  const total = Math.max(0, Math.round(ms));
  const h = Math.floor(total / 3_600_000);
  const m = Math.floor((total % 3_600_000) / 60_000);
  const s = Math.floor((total % 60_000) / 1000);
  const msPart = total % 1000;
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${pad(h)}:${pad(m)}:${pad(s)}.${pad(msPart, 3)}`;
}

function safeName(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 60) || "none";
}

export class CaptionArchive {
  private readonly dir: string | null;
  private readonly onError?: (message: string) => void;
  private active: ActiveSession | null = null;
  /** Base paths of every session started in this process (oldest first). */
  private readonly sessions: string[] = [];
  private queue: Promise<void> = Promise.resolve();
  private errorReported = false;
  /** Timing rows of the current session, for its summary file. */
  private timingRows: CaptionTiming[] = [];

  constructor(options: CaptionArchiveOptions) {
    this.dir = options.dir;
    this.onError = options.onError;
  }

  get enabled(): boolean {
    return this.dir !== null;
  }

  /** The folder the files are written to (null when the archive is off). */
  get folder(): string | null {
    return this.dir;
  }

  /** Path of the current session's files (null when none). Useful for logs and status. */
  currentFiles(): { jsonl: string; vtt: string } | null {
    if (!this.active) return null;
    return { jsonl: `${this.active.file}.jsonl`, vtt: `${this.active.file}.vtt` };
  }

  /** Base paths (without extension) of every session of this process, for the S3 copy. */
  sessionBases(): string[] {
    return [...this.sessions];
  }

  /** Starts a new session: a new pair of files with a header. */
  startSession(info: CaptionSessionInfo, now: number = Date.now()): void {
    if (!this.dir) return;
    const stamp = new Date(now).toISOString().replace(/[:.]/g, "-");
    const file = path.join(this.dir, `${stamp}_${safeName(info.broadcastId ?? "none")}`);
    this.active = { file, info };
    this.timingRows = [];
    this.sessions.push(file);
    const header = {
      type: "session",
      broadcastId: info.broadcastId,
      startedAt: new Date(now).toISOString(),
      videoStart: new Date(info.videoStartMs).toISOString(),
      videoStartSource: info.videoStartSource,
    };
    const vttHeader =
      `WEBVTT\n\nNOTE broadcast ${info.broadcastId ?? "none"}; zero = video start ` +
      `${new Date(info.videoStartMs).toISOString()} (source: ${info.videoStartSource})\n\n`;
    this.enqueue(async () => {
      await fs.promises.mkdir(this.dir!, { recursive: true });
      await fs.promises.appendFile(`${file}.jsonl`, `${JSON.stringify(header)}\n`);
      await fs.promises.writeFile(`${file}.vtt`, vttHeader);
    });
  }

  /** Saves one send attempt. Never throws. */
  record(entry: CaptionArchiveEntry): void {
    const active = this.active;
    if (!this.dir || !active) return;
    const line = `${JSON.stringify({ type: "caption", at: new Date().toISOString(), ...entry })}\n`;
    if (entry.timing) this.recordTiming(entry.timing);
    const cue: Cue | null =
      entry.ok && entry.body !== null
        ? {
            id: `${entry.sound ? "sound" : entry.kind}-${entry.ytSeq}`,
            startMs: entry.stampMs - active.info.videoStartMs,
            endMs: entry.stampMs - active.info.videoStartMs + cueDurationMs(entry.text),
            text: entry.text,
          }
        : null;
    const vttCue = cue
      ? `${cue.id}\n${vttTime(cue.startMs)} --> ${vttTime(cue.endMs)}\n${cue.text.replace(/\r?\n/g, " ")}\n\n`
      : null;
    const file = active.file;
    this.enqueue(async () => {
      await fs.promises.appendFile(`${file}.jsonl`, line);
      if (vttCue) await fs.promises.appendFile(`${file}.vtt`, vttCue);
    });
  }

  /** Adds one caption's timing to the session summary (<session>.timing.json, rewritten each time). */
  recordTiming(timing: CaptionTiming): void {
    const active = this.active;
    if (!this.dir || !active) return;
    this.timingRows.push(timing);
    const summary = { type: "timing-summary", at: new Date().toISOString(), ...summarizeTiming(this.timingRows) };
    const body = `${JSON.stringify(summary, null, 2)}\n`;
    this.enqueue(async () => {
      await fs.promises.writeFile(`${active.file}.timing.json`, body);
    });
  }

  /** Waits until the queued writes are done (tests and shutdown). */
  async flush(): Promise<void> {
    await this.queue;
  }

  private enqueue(task: () => Promise<void>): void {
    this.queue = this.queue.then(task).catch((err: unknown) => {
      if (this.errorReported) return;
      this.errorReported = true;
      const message = err instanceof Error ? err.message : String(err);
      this.onError?.(`caption archive write failed (further errors silenced): ${message}`);
    });
  }
}
