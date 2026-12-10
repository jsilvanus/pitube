/**
 * Runtime caption settings: a shifted caption stamp and the optional music caption.
 * Changed through the API, kept in the state file, applied to the next caption without a restart.
 */

export const OFFSET_LIMIT_MS = 60_000;

export interface MusicCaptionSettings {
  enabled: boolean;
  text: string;
  minSeconds: number;
  /** 0 = send once per music passage; otherwise repeat every N seconds while the music lasts. */
  repeatSeconds: number;
}

/** Sound-classifier tags ("[Taputusta]" etc.) from pigateway's sound.tag events. Off until switched on. */
export interface SoundTagCaptionSettings {
  enabled: boolean;
}

export interface CaptionSettings {
  offsetMs: number;
  music: MusicCaptionSettings;
  sounds: SoundTagCaptionSettings;
}

export function validateSoundTagPatch(
  body: Partial<Record<keyof SoundTagCaptionSettings, unknown>>,
  current: SoundTagCaptionSettings
): Validation<SoundTagCaptionSettings> {
  if (body.enabled === undefined) return { ok: true, value: { ...current } };
  if (typeof body.enabled !== "boolean") return { ok: false, error: "enabled must be true or false" };
  return { ok: true, value: { enabled: body.enabled } };
}

export function defaultCaptionSettings(): CaptionSettings {
  return {
    offsetMs: 0,
    music: { enabled: true, text: "[Musiikkia]", minSeconds: 5, repeatSeconds: 0 },
    sounds: { enabled: false },
  };
}

export type Validation<T> = { ok: true; value: T } | { ok: false; error: string };

export function validateOffsetMs(value: unknown): Validation<number> {
  if (typeof value !== "number" || !Number.isInteger(value) || Math.abs(value) > OFFSET_LIMIT_MS) {
    return { ok: false, error: `offsetMs must be an integer between -${OFFSET_LIMIT_MS} and ${OFFSET_LIMIT_MS}` };
  }
  return { ok: true, value };
}

/** Validates a partial music update against the current settings. */
export function validateMusicPatch(
  body: Partial<Record<keyof MusicCaptionSettings, unknown>>,
  current: MusicCaptionSettings
): Validation<MusicCaptionSettings> {
  const next: MusicCaptionSettings = { ...current };
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== "boolean") return { ok: false, error: "enabled must be true or false" };
    next.enabled = body.enabled;
  }
  if (body.text !== undefined) {
    if (typeof body.text !== "string" || body.text.trim().length < 1 || body.text.length > 40) {
      return { ok: false, error: "text must be 1 to 40 characters" };
    }
    next.text = body.text.trim();
  }
  if (body.minSeconds !== undefined) {
    if (typeof body.minSeconds !== "number" || !Number.isInteger(body.minSeconds) || body.minSeconds < 1 || body.minSeconds > 60) {
      return { ok: false, error: "minSeconds must be an integer from 1 to 60" };
    }
    next.minSeconds = body.minSeconds;
  }
  if (body.repeatSeconds !== undefined) {
    const r = body.repeatSeconds;
    if (typeof r !== "number" || !Number.isInteger(r) || (r !== 0 && (r < 15 || r > 300))) {
      return { ok: false, error: "repeatSeconds must be 0 (never) or an integer from 15 to 300" };
    }
    next.repeatSeconds = r;
  }
  return { ok: true, value: next };
}

/** Holds the live settings and hands every change to `persist`. */
export class CaptionSettingsHolder {
  private current: CaptionSettings;

  constructor(
    initial: CaptionSettings = defaultCaptionSettings(),
    private readonly persist: (settings: CaptionSettings) => void = () => {}
  ) {
    this.current = { ...initial, sounds: { ...defaultCaptionSettings().sounds, ...(initial.sounds ?? {}) } };
  }

  get(): CaptionSettings {
    return { offsetMs: this.current.offsetMs, music: { ...this.current.music }, sounds: { ...this.current.sounds } };
  }

  setOffset(offsetMs: number): CaptionSettings {
    this.current = { ...this.current, offsetMs };
    this.persist(this.get());
    return this.get();
  }

  setMusic(music: MusicCaptionSettings): CaptionSettings {
    this.current = { ...this.current, music: { ...music } };
    this.persist(this.get());
    return this.get();
  }

  setSounds(sounds: SoundTagCaptionSettings): CaptionSettings {
    this.current = { ...this.current, sounds: { ...sounds } };
    this.persist(this.get());
    return this.get();
  }
}
