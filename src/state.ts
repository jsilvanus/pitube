/**
 * Small crash-safe state file. It remembers the active broadcast and the caption sequence number so a
 * restart during a service continues the sequence instead of starting at 0 (YouTube ignores or
 * rejects captions whose sequence goes backwards). It also keeps the runtime caption settings
 * (offset, music caption, sound-tag captions), which survive broadcast changes and restarts. It never holds the stream key.
 */

import fs from "node:fs";
import path from "node:path";
import type { CaptionSettings } from "./captions/settings.js";
import type { QuotaState } from "./youtube/quota.js";

export interface PersistedState {
  broadcastId: string | null;
  /** Next caption sequence number to use for broadcastId. */
  sequence: number;
  updatedAt: number;
}

interface FileShape extends Partial<PersistedState> {
  settings?: Partial<CaptionSettings>;
  /** Estimated YouTube quota counts for the current Pacific day. */
  quota?: QuotaState;
}

export class StateStore {
  constructor(private readonly file: string | null) {}

  private readRaw(): FileShape | null {
    if (!this.file) return null;
    try {
      return JSON.parse(fs.readFileSync(this.file, "utf8")) as FileShape;
    } catch {
      return null;
    }
  }

  private writeRaw(content: FileShape, now: number = Date.now()): void {
    if (!this.file) return;
    try {
      fs.mkdirSync(path.dirname(path.resolve(this.file)), { recursive: true });
      const temp = `${this.file}.tmp-${process.pid}`;
      fs.writeFileSync(temp, JSON.stringify({ ...content, updatedAt: now }), { mode: 0o600 });
      fs.renameSync(temp, this.file);
    } catch {
      // A state write failure must never stop captions.
    }
  }

  load(): PersistedState | null {
    const raw = this.readRaw();
    if (!raw || typeof raw.sequence !== "number" || !Number.isFinite(raw.sequence) || raw.sequence < 0) return null;
    return {
      broadcastId: typeof raw.broadcastId === "string" ? raw.broadcastId : null,
      sequence: Math.floor(raw.sequence),
      updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : 0,
    };
  }

  /** Saved runtime caption settings (only the fields that are present and valid). */
  loadSettings(): Partial<CaptionSettings> | null {
    const raw = this.readRaw();
    const s = raw?.settings;
    if (!s || typeof s !== "object") return null;
    const out: Partial<CaptionSettings> = {};
    if (typeof s.offsetMs === "number" && Number.isInteger(s.offsetMs)) out.offsetMs = s.offsetMs;
    if (s.music && typeof s.music === "object") out.music = s.music;
    if (s.sounds && typeof s.sounds === "object" && typeof (s.sounds as { enabled?: unknown }).enabled === "boolean") {
      out.sounds = { enabled: (s.sounds as { enabled: boolean }).enabled };
    }
    return out;
  }

  /** Saved quota counts, or null when there are none or the file is invalid. */
  loadQuota(): QuotaState | null {
    const q = this.readRaw()?.quota;
    if (!q || typeof q !== "object" || typeof q.day !== "string" || !q.endpoints || typeof q.endpoints !== "object") return null;
    return { day: q.day, endpoints: q.endpoints };
  }

  saveQuota(quota: QuotaState, now: number = Date.now()): void {
    const prev = this.readRaw() ?? {};
    this.writeRaw({ ...prev, quota }, now);
  }

  save(state: Omit<PersistedState, "updatedAt">, now: number = Date.now()): void {
    const raw = this.readRaw();
    this.writeRaw({ ...state, ...(raw?.settings ? { settings: raw.settings } : {}), ...(raw?.quota ? { quota: raw.quota } : {}) }, now);
  }

  saveSettings(settings: CaptionSettings, now: number = Date.now()): void {
    const prev = this.readRaw() ?? {};
    this.writeRaw({ ...prev, settings }, now);
  }

  /** Forgets the broadcast and its sequence; keeps the runtime caption settings and quota counts. */
  clear(): void {
    if (!this.file) return;
    const raw = this.readRaw();
    const kept: FileShape = {
      ...(raw?.settings ? { settings: raw.settings } : {}),
      ...(raw?.quota ? { quota: raw.quota } : {}),
    };
    if (Object.keys(kept).length === 0) {
      try {
        fs.rmSync(this.file, { force: true });
      } catch {
        // ignore
      }
      return;
    }
    this.writeRaw(kept);
  }
}
