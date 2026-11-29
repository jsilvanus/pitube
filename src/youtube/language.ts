/**
 * Language settings of a YouTube video (broadcast). YouTube stores the language of the
 * video's metadata (snippet.defaultLanguage) and of its audio (snippet.defaultAudioLanguage)
 * as BCP-47 tags such as "fi" or "sv-FI".
 */

/** Used when PITUBE_BROADCAST_LANGUAGE is unset: the church services are in Finnish. */
export const DEFAULT_BROADCAST_LANGUAGE = "fi";

const LANGUAGE_TAG = /^[a-z]{2,3}(-[a-z0-9]{1,8})*$/i;

export function isLanguageTag(value: unknown): value is string {
  return typeof value === "string" && value.length <= 35 && LANGUAGE_TAG.test(value);
}

/**
 * Reads PITUBE_BROADCAST_LANGUAGE. Unset gives the Finnish default, an empty value disables the
 * setting on creation, an invalid tag falls back to the default (a bad env value must not stop the service).
 */
export function broadcastLanguageFromEnv(value: string | undefined): string | null {
  if (value === undefined) return DEFAULT_BROADCAST_LANGUAGE;
  const trimmed = value.trim();
  if (trimmed === "") return null;
  return isLanguageTag(trimmed) ? trimmed : DEFAULT_BROADCAST_LANGUAGE;
}
