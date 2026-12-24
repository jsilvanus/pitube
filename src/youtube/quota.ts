/**
 * Estimated YouTube Data API quota. Every call pitube sends through YouTubeClient is counted per
 * endpoint and priced with the standard unit costs below. The counters reset at midnight Pacific
 * Time, as YouTube's quota does. This is an estimate: YouTube's own accounting is authoritative.
 */

/** Daily quota units granted to a YouTube Data API project by default. */
export const YOUTUBE_DAILY_QUOTA_LIMIT = 10000;

/** The timezone YouTube resets its daily quota in. */
export const YOUTUBE_QUOTA_TIMEZONE = "America/Los_Angeles";

/**
 * Standard quota cost per call, keyed by "resource.method" (see endpointName).
 * Values follow the YouTube Data API quota table as known when this was written.
 * Unverified against the live docs: thumbnails.set (50) and liveBroadcasts.transition (50).
 * Calls with no entry here are counted but priced at 0, and listed as unpriced in the metrics.
 */
export const UNIT_COSTS: Readonly<Record<string, number>> = {
  // liveBroadcasts: list is a cheap read; insert/update/bind/transition change state and cost 50
  "liveBroadcasts.list": 1,
  "liveBroadcasts.insert": 50,
  "liveBroadcasts.update": 50,
  "liveBroadcasts.bind": 50,
  "liveBroadcasts.transition": 50,
  // liveStreams: list is a cheap read; insert costs 50
  "liveStreams.list": 1,
  "liveStreams.insert": 50,
  // videos: list is a cheap read; update (used for the video language) costs 50
  "videos.list": 1,
  "videos.update": 50,
  // thumbnails.set is the upload of a video thumbnail
  "thumbnails.set": 50,
  // captions: list 50, insert 400, update 450 (caption uploads, see captions/upload.ts)
  "captions.list": 50,
  "captions.insert": 400,
  "captions.update": 450,
};

/**
 * Name an API call as "resource.action", from its path (query string ignored) and HTTP method.
 * A sub-path names the action directly (/liveBroadcasts/bind is "liveBroadcasts.bind"). Otherwise
 * GET is list, POST is insert and PUT or PATCH is update.
 */
export function endpointName(path: string, method: string = "GET"): string {
  const segments = path.split("?")[0]!.replace(/^\/+/, "").split("/").filter(Boolean);
  const resource = segments[0] ?? "unknown";
  const sub = segments[1];
  if (sub) return `${resource}.${sub}`;
  const m = method.toUpperCase();
  const action = m === "GET" ? "list" : m === "POST" ? "insert" : m === "PUT" || m === "PATCH" ? "update" : m.toLowerCase();
  return `${resource}.${action}`;
}

/** The calendar date (YYYY-MM-DD) in Pacific Time at the given epoch milliseconds. */
export function pacificDay(epochMs: number): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: YOUTUBE_QUOTA_TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(epochMs));
}

export interface QuotaEndpointCount {
  calls: number;
  units: number;
}

/** Persisted shape: the day being counted and the counts for that day. */
export interface QuotaState {
  day: string;
  endpoints: Record<string, QuotaEndpointCount>;
}

export interface QuotaEndpointMetric extends QuotaEndpointCount {
  /** Standard unit cost per call, or null when the endpoint has no entry in UNIT_COSTS. */
  unitCost: number | null;
}

export interface QuotaMetrics {
  day: string;
  timezone: string;
  dailyLimit: number;
  totalCalls: number;
  totalUnits: number;
  remainingUnits: number;
  endpoints: Record<string, QuotaEndpointMetric>;
  /** Endpoints that were called but have no unit cost, so their units are not counted. */
  unpricedEndpoints: string[];
  /** Estimate only: the figures come from pitube's own call counts. */
  estimate: true;
}

export interface QuotaCounterOptions {
  /** Counts saved before a restart. Ignored when they belong to an earlier Pacific day. */
  initial?: QuotaState | null;
  /** Called after each counted call, with the state to save. */
  onChange?: (state: QuotaState) => void;
  now?: () => number;
  dailyLimit?: number;
}

export class QuotaCounter {
  private state: QuotaState;
  private readonly now: () => number;
  private readonly onChange?: (state: QuotaState) => void;
  private readonly dailyLimit: number;

  constructor(options: QuotaCounterOptions = {}) {
    this.now = options.now ?? Date.now;
    this.onChange = options.onChange;
    this.dailyLimit = options.dailyLimit ?? YOUTUBE_DAILY_QUOTA_LIMIT;
    const today = pacificDay(this.now());
    const initial = options.initial;
    this.state = initial && initial.day === today ? { day: initial.day, endpoints: { ...initial.endpoints } } : { day: today, endpoints: {} };
  }

  /** Count one API call. Call it once per request that reached YouTube. */
  record(path: string, method: string = "GET"): void {
    this.rollover();
    const name = endpointName(path, method);
    const cost = UNIT_COSTS[name] ?? 0;
    const prev = this.state.endpoints[name] ?? { calls: 0, units: 0 };
    this.state.endpoints[name] = { calls: prev.calls + 1, units: prev.units + cost };
    this.onChange?.(this.snapshotState());
  }

  /** Counts for the current Pacific day. */
  metrics(): QuotaMetrics {
    this.rollover();
    const endpoints: Record<string, QuotaEndpointMetric> = {};
    const unpriced: string[] = [];
    let totalCalls = 0;
    let totalUnits = 0;
    for (const [name, count] of Object.entries(this.state.endpoints)) {
      const unitCost = UNIT_COSTS[name] ?? null;
      if (unitCost === null) unpriced.push(name);
      endpoints[name] = { calls: count.calls, units: count.units, unitCost };
      totalCalls += count.calls;
      totalUnits += count.units;
    }
    return {
      day: this.state.day,
      timezone: YOUTUBE_QUOTA_TIMEZONE,
      dailyLimit: this.dailyLimit,
      totalCalls,
      totalUnits,
      remainingUnits: Math.max(0, this.dailyLimit - totalUnits),
      endpoints,
      unpricedEndpoints: unpriced.sort(),
      estimate: true,
    };
  }

  private rollover(): void {
    const today = pacificDay(this.now());
    if (this.state.day !== today) {
      this.state = { day: today, endpoints: {} };
    }
  }

  private snapshotState(): QuotaState {
    return { day: this.state.day, endpoints: { ...this.state.endpoints } };
  }
}
