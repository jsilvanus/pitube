/**
 * Copies the caption archive files to S3 through pistorage (PUT /api/v1/objects/<key>).
 * Keys: pitube/captions/<session>.jsonl and .vtt (pistorage adds its own prefix). pistorage keeps the
 * write in its spool when S3 is down, so this uploader only has to retry on its timer.
 *
 * Local files stay the primary copy: this runs on a timer, never in the caption path, and a failed
 * upload is retried on the next tick (a file is re-sent only when its size or mtime changed).
 * The upload uses the pistorage API key from the Pi environment; it is never logged.
 */

import fs from "node:fs";
import type { CaptionArchive } from "./archive.js";

export interface CaptionArchiveUploaderOptions {
  archive: CaptionArchive;
  /** pistorage base URL, e.g. http://127.0.0.1:3700 */
  baseUrl: string;
  apiKey: string;
  intervalMs: number;
  onError?: (message: string) => void;
  /** Injected for tests. */
  fetchImpl?: typeof fetch;
}

interface Uploaded {
  size: number;
  mtimeMs: number;
}

const CONTENT_TYPES: Record<string, string> = {
  jsonl: "application/x-ndjson; charset=utf-8",
  vtt: "text/vtt; charset=utf-8",
};

export class CaptionArchiveUploader {
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly uploaded = new Map<string, Uploaded>();
  private running = false;
  private errorReported = false;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: CaptionArchiveUploaderOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  start(): void {
    if (this.timer) return;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), this.options.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One pass: copy every changed archive file. Never throws. */
  async tick(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    let sent = 0;
    try {
      for (const base of this.options.archive.sessionBases()) {
        for (const ext of Object.keys(CONTENT_TYPES)) {
          const file = `${base}.${ext}`;
          if (await this.uploadIfChanged(file, ext)) sent++;
        }
      }
    } finally {
      this.running = false;
    }
    return sent;
  }

  private async uploadIfChanged(file: string, ext: string): Promise<boolean> {
    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(file);
    } catch {
      return false; // not written yet
    }
    const prev = this.uploaded.get(file);
    if (prev && prev.size === stat.size && prev.mtimeMs === stat.mtimeMs) return false;
    try {
      const body = await fs.promises.readFile(file);
      const key = `pitube/captions/${file.split(/[\\/]/).pop()}`;
      const response = await this.fetchImpl(`${this.options.baseUrl}/api/v1/objects/${encodeURI(key)}`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${this.options.apiKey}`,
          "content-type": CONTENT_TYPES[ext]!,
          "content-length": String(body.length),
        },
        body,
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) throw new Error(`pistorage answered ${response.status}`);
      this.uploaded.set(file, { size: stat.size, mtimeMs: stat.mtimeMs });
      this.errorReported = false;
      return true;
    } catch (err: unknown) {
      if (!this.errorReported) {
        this.errorReported = true;
        const message = err instanceof Error ? err.message : String(err);
        this.options.onError?.(`caption archive S3 copy failed, retrying on the next tick: ${message}`);
      }
      return false;
    }
  }
}
