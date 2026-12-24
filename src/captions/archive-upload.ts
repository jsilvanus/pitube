/**
 * Copies the caption archive files to S3 through pistorage (PUT /api/v1/objects/<key>).
 * Keys: pitube/captions/<file> (pistorage adds its own prefix). pistorage keeps a write in its spool
 * while S3 is down, so this uploader only has to retry on its timer.
 *
 * Every run looks at the whole archive folder, not only the files of this process: files from earlier
 * runs, a restart, or a time when pistorage or its key was missing are copied too. A file is sent when
 * pistorage does not have it or has a different size (checked with HEAD). The file of the live run is
 * sent again when it has grown. Every FULL_CHECK_EVERY runs the remote copies are checked again.
 *
 * Local files stay the primary copy: this runs on a timer, never in the caption path. The API key is
 * never logged or put in the status.
 */

import fs from "node:fs";
import path from "node:path";
import type { CaptionArchive } from "./archive.js";

export const FULL_CHECK_EVERY = 10;
const CONTENT_TYPES: Record<string, string> = {
  ".jsonl": "application/x-ndjson; charset=utf-8",
  ".vtt": "text/vtt; charset=utf-8",
};

export interface CaptionArchiveUploaderOptions {
  archive: CaptionArchive;
  /** pistorage base URL, e.g. http://127.0.0.1:3700 */
  baseUrl: string;
  apiKey: string;
  intervalMs: number;
  onError?: (message: string) => void;
  now?: () => number;
  /** Injected for tests. */
  fetchImpl?: typeof fetch;
}

export interface CaptionCopyStatus {
  /** on: copying; failing: the last run had errors; off: not copying (see reason). */
  state: "on" | "failing" | "off";
  reason: string | null;
  lastRunAt: string | null;
  lastOkAt: string | null;
  lastError: string | null;
  /** Files pistorage was sent since this process started. */
  copiedFiles: number;
}

/** Status when the copy is not running, and why. The reason names the setting, never a secret. */
export function captionCopyOff(reason: string): CaptionCopyStatus {
  return { state: "off", reason, lastRunAt: null, lastOkAt: null, lastError: null, copiedFiles: 0 };
}

export class CaptionArchiveUploader {
  private timer: ReturnType<typeof setInterval> | null = null;
  /** Sizes pistorage is known to hold for each file name (from our PUTs or HEAD checks). */
  private readonly remote = new Map<string, number>();
  private running = false;
  private runs = 0;
  private failing = false;
  private lastRunAt: number | null = null;
  private lastOkAt: number | null = null;
  private lastError: string | null = null;
  private copiedFiles = 0;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;

  constructor(private readonly options: CaptionArchiveUploaderOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? Date.now;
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

  status(): CaptionCopyStatus {
    const iso = (t: number | null) => (t === null ? null : new Date(t).toISOString());
    return {
      state: this.failing ? "failing" : "on",
      reason: this.failing ? this.lastError : null,
      lastRunAt: iso(this.lastRunAt),
      lastOkAt: iso(this.lastOkAt),
      lastError: this.lastError,
      copiedFiles: this.copiedFiles,
    };
  }

  /** One pass over the archive folder. Returns the number of files sent. Never throws. */
  async tick(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    this.runs++;
    this.lastRunAt = this.now();
    let sent = 0;
    let errors = 0;
    try {
      if (this.runs % FULL_CHECK_EVERY === 0) this.remote.clear(); // check pistorage again, in case it lost files
      const folder = this.options.archive.folder;
      if (!folder) return 0;
      const names = await this.listArchive(folder);
      for (const name of names) {
        try {
          if (await this.copyIfNeeded(path.join(folder, name), name)) sent++;
        } catch (err: unknown) {
          errors++;
          this.lastError = `copy of ${name} failed: ${this.describe(err)}`;
        }
      }
      if (errors === 0) {
        this.lastOkAt = this.now();
        this.lastError = null;
        this.copiedFiles += sent;
        if (this.failing) this.failing = false;
      } else {
        if (!this.failing) this.options.onError?.(`caption archive copy to pistorage is failing: ${this.lastError}`);
        this.failing = true;
      }
    } catch (err: unknown) {
      this.failing = true;
      this.lastError = `archive folder not readable: ${this.describe(err)}`;
      this.options.onError?.(`caption archive copy failed: ${this.lastError}`);
    } finally {
      this.running = false;
    }
    return sent;
  }

  private async listArchive(folder: string): Promise<string[]> {
    let entries: string[];
    try {
      entries = await fs.promises.readdir(folder);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return []; // nothing archived yet
      throw err;
    }
    return entries.filter((name) => CONTENT_TYPES[path.extname(name)] !== undefined).sort();
  }

  /** Sends the file unless pistorage already has one of the same size. True when a PUT was made. */
  private async copyIfNeeded(file: string, name: string): Promise<boolean> {
    const size = (await fs.promises.stat(file)).size;
    const known = this.remote.get(name);
    if (known === size) return false;
    if (known === undefined && (await this.remoteSize(name)) === size) {
      this.remote.set(name, size);
      return false;
    }
    const body = await fs.promises.readFile(file);
    const response = await this.fetchImpl(this.objectUrl(name), {
      method: "PUT",
      headers: {
        authorization: `Bearer ${this.options.apiKey}`,
        "content-type": CONTENT_TYPES[path.extname(name)]!,
        "content-length": String(body.length),
      },
      body,
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`pistorage answered HTTP ${response.status}`);
    this.remote.set(name, body.length);
    return true;
  }

  /** Size pistorage holds for the file, or -1 when it does not have it. */
  private async remoteSize(name: string): Promise<number> {
    const response = await this.fetchImpl(this.objectUrl(name), {
      method: "HEAD",
      headers: { authorization: `Bearer ${this.options.apiKey}` },
      signal: AbortSignal.timeout(30_000),
    });
    if (response.status === 404) return -1;
    if (!response.ok) throw new Error(`pistorage answered HTTP ${response.status} to HEAD`);
    const length = Number(response.headers.get("content-length"));
    return Number.isFinite(length) ? length : -1;
  }

  private objectUrl(name: string): string {
    return `${this.options.baseUrl}/api/v1/objects/${encodeURI(`pitube/captions/${name}`)}`;
  }

  private describe(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
  }
}
