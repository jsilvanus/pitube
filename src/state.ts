/**
 * Small crash-safe state file. It remembers the active broadcast and the caption sequence number so a
 * restart during a service continues the sequence instead of starting at 0 (YouTube ignores or
 * rejects captions whose sequence goes backwards). It also keeps the runtime caption settings
 * (offset, music caption), which survive broadcast changes. It never holds the stream key.
 */

import fs from "node:fs";
import path from "node:path";
import type { CaptionSettings } from "./captions/settings.js";

export interface PersistedState {
  broadcastId: string | null;
  /** Next caption sequence number to use for broadcastId. */
  sequence: number;
  updatedAt: number;
}

interface FileShape extends Partial<PersistedState> {
  settings?: Partial<CaptionSettings>;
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
    return out;
  }

  save(state: Omit<PersistedState, "updatedAt">, now: number = Date.now()): void {
    const settings = this.readRaw()?.settings;
    this.writeRaw({ ...state, ...(settings ? { settings } : {}) }, now);
  }

  saveSettings(settings: CaptionSettings, now: number = Date.now()): void {
    const prev = this.readRaw() ?? {};
    this.writeRaw({ ...prev, settings }, now);
  }

  /** Forgets the broadcast and its sequence; keeps the runtime caption settings. */
  clear(): void {
    if (!this.file) return;
    const settings = this.readRaw()?.settings;
    if (!settings) {
      try {
        fs.rmSync(this.file, { force: true });
      } catch {
        // ignore
      }
      return;
    }
    this.writeRaw({ settings });
  }
}
