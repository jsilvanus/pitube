#!/usr/bin/env node
/**
 * pitube CLI.
 *   pitube auth youtube          steps and URL for the one-time YouTube consent
 *   pitube help                  list the commands
 *   pitube <operation> [path params] [--key value] [--json '{...}'] [--file image]
 * Operations are generated from openapi/openapi.json at run time (one command per operationId).
 * Env: PITUBE_URL (default http://127.0.0.1:<PITUBE_PORT or 3500>), PITUBE_API_KEY.
 */

import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.js";
import { YouTubeAuth } from "./youtube/auth.js";
import { CAPTION_FORMATS, downloadCaptions, type CaptionFormat } from "./captions/download.js";
import { uploadCaptions } from "./captions/upload.js";

interface Param { name: string; in: string }
export interface Operation {
  method: string;
  path: string;
  operationId: string;
  summary?: string;
  parameters?: Param[];
  requestBody?: { content?: Record<string, { schema?: { properties?: Record<string, { type?: string }> } }> };
  responses?: Record<string, { content?: Record<string, unknown> }>;
}

export function loadOperations(file = new URL("../openapi/openapi.json", import.meta.url)): Operation[] {
  const spec = JSON.parse(readFileSync(file, "utf8")) as { paths: Record<string, Record<string, Omit<Operation, "method" | "path">>> };
  const out: Operation[] = [];
  for (const [path, item] of Object.entries(spec.paths)) {
    for (const [method, op] of Object.entries(item)) out.push({ method, path, ...op });
  }
  return out;
}

export function buildRequest(op: Operation, args: string[], env: NodeJS.ProcessEnv = process.env) {
  const pathParams = (op.parameters ?? []).filter((p) => p.in === "path");
  const positional: string[] = [];
  const flags: Record<string, string | true> = {};
  let rawJson: string | null = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--json") rawJson = args[++i] ?? null;
    else if (a.startsWith("--")) {
      const next = args[i + 1];
      if (next === undefined || next.startsWith("--")) flags[a.slice(2)] = true;
      else { flags[a.slice(2)] = next; i++; }
    } else positional.push(a);
  }
  if (positional.length < pathParams.length) {
    throw new Error(`usage: pitube ${op.operationId} ${pathParams.map((p) => `<${p.name}>`).join(" ")} [--json '{...}']`);
  }
  let path = op.path;
  pathParams.forEach((p, i) => { path = path.replace(`{${p.name}}`, encodeURIComponent(positional[i]!)); });

  const query = new URLSearchParams();
  for (const p of (op.parameters ?? []).filter((q) => q.in === "query")) {
    const v = flags[p.name];
    if (v !== undefined) { query.set(p.name, String(v)); delete flags[p.name]; }
  }

  const headers: Record<string, string> = {};
  if (env.PITUBE_API_KEY) headers["Authorization"] = `Bearer ${env.PITUBE_API_KEY}`;

  const content = op.requestBody?.content ?? {};
  let body: string | Buffer | undefined;
  const imageType = Object.keys(content).find((t) => t.startsWith("image/"));
  if (imageType) {
    const file = flags["file"];
    if (typeof file !== "string") throw new Error(`usage: pitube ${op.operationId} --file <image>`);
    delete flags["file"];
    body = readFileSync(file);
    headers["Content-Type"] = /\.png$/i.test(file) ? "image/png" : /\.gif$/i.test(file) ? "image/gif" : "image/jpeg";
  } else if (op.requestBody) {
    const props = content["application/json"]?.schema?.properties ?? {};
    let obj: Record<string, unknown> = {};
    if (rawJson) obj = JSON.parse(rawJson) as Record<string, unknown>;
    else {
      for (const [k, v] of Object.entries(flags)) {
        const type = props[k]?.type;
        obj[k] = type === "boolean" ? v === true || v === "true" : type === "integer" ? Number(v) : v;
      }
    }
    body = JSON.stringify(obj);
    headers["Content-Type"] = "application/json";
  }

  const port = env.PITUBE_PORT || "3500";
  const base = (env.PITUBE_URL || `http://127.0.0.1:${port}`).replace(/\/$/, "");
  const qs = query.toString();
  return {
    url: `${base}${path}${qs ? `?${qs}` : ""}`,
    init: { method: op.method.toUpperCase(), headers, ...(body ? { body: body as unknown as RequestInit["body"] } : {}) } as RequestInit,
  };
}

/**
 * Short forms for the logging and caption settings:
 *   logging status | on [--ttl <min>] | off | timing [--since <ms>] [--limit <n>]
 *   captions offset [<ms>]   captions music [on|off] [--text t] [--minSeconds n] [--repeatSeconds n]
 * Returns the operation's argv (operationId first) or null when the command is not a shortcut.
 */
export function shortcutArgs(argv: string[]): string[] | null {
  const [a, b, ...rest] = argv;
  if (a === "logging") {
    if (b === "status" || b === undefined) return ["logging-get"];
    if (b === "on") {
      const ttl = rest.indexOf("--ttl");
      return ["logging-set", "--timing", "true", ...(ttl >= 0 ? ["--ttlMinutes", rest[ttl + 1] ?? ""] : [])];
    }
    if (b === "off") return ["logging-set", "--timing", "false"];
    if (b === "timing") {
      const out = ["logging-timing"];
      for (let i = 0; i < rest.length; i += 2) {
        if (rest[i] === "--since") out.push("--since", rest[i + 1] ?? "");
        if (rest[i] === "--limit") out.push("--limit", rest[i + 1] ?? "");
      }
      return out;
    }
    return null;
  }
  if (a === "captions" && b === "offset") {
    return rest[0] === undefined ? ["captions-offset-get"] : ["captions-offset-set", "--offsetMs", rest[0]];
  }
  if (a === "captions" && b === "music") {
    if (rest[0] === undefined) return ["captions-music-get"];
    if (rest[0] !== "on" && rest[0] !== "off") return null;
    const out = ["captions-music-set", "--enabled", rest[0] === "on" ? "true" : "false"];
    for (let i = 1; i < rest.length; i += 2) {
      const key = rest[i];
      if (key === "--text" || key === "--minSeconds" || key === "--repeatSeconds") out.push(key, rest[i + 1] ?? "");
    }
    return out;
  }
  return null;
}

/**
 * pitube captions-download <videoId> [--trackId <id>] [--format sbv|srt|vtt] [--out <file>]
 * Lists the caption tracks (printed without text) and writes each one to a file (mode 600).
 * Uses the YouTube credentials from the environment; it does not talk to the running pitube.
 */
export async function captionsDownloadCommand(args: string[]): Promise<number> {
  const videoId = args[0];
  if (!videoId || videoId.startsWith("--")) {
    console.error("usage: pitube captions-download <videoId> [--trackId <id>] [--format sbv|srt|vtt] [--out <file>]");
    return 2;
  }
  const flag = (name: string): string | undefined => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const format = (flag("format") ?? "sbv") as CaptionFormat;
  if (!CAPTION_FORMATS.includes(format)) {
    console.error(`--format must be one of ${CAPTION_FORMATS.join(", ")}`);
    return 2;
  }
  const config = loadConfig();
  if (!config.youtubeClientId || !config.youtubeClientSecret || !config.youtubeRefreshToken) {
    console.error("YOUTUBE_CLIENT_ID, YOUTUBE_CLIENT_SECRET and YOUTUBE_REFRESH_TOKEN must be set in the environment");
    return 1;
  }
  const auth = new YouTubeAuth({
    clientId: config.youtubeClientId,
    clientSecret: config.youtubeClientSecret,
    refreshToken: config.youtubeRefreshToken,
  });
  const outFile = flag("out") ?? `captions-${videoId}.${format}`;
  const result = await downloadCaptions({ videoId, auth, trackId: flag("trackId"), format, outFile });
  console.log(JSON.stringify({ videoId, tracks: result.tracks, downloaded: result.downloaded }, null, 2));
  return 0;
}

/**
 * pitube captions-upload <videoId> [--language fi] [--name <text>] [--session <file>]... [--offsetMs <n>]
 *                        [--dry-run] [--draft] [--replace] [--dir <folder>]
 * Uploads the archived captions of a video (every session of that broadcast, or the --session files)
 * as one caption track. Runs here with the YouTube credentials from the environment, like
 * captions-download; the running pitube is not needed. Nothing is uploaded automatically.
 */
export async function captionsUploadCommand(args: string[]): Promise<number> {
  const videoId = args[0];
  if (!videoId || videoId.startsWith("--")) {
    console.error("usage: pitube captions-upload <videoId> [--language fi] [--name t] [--session f]... [--offsetMs n] [--dry-run] [--draft] [--replace] [--dir d]");
    return 2;
  }
  const flag = (name: string): string | undefined => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const has = (name: string): boolean => args.includes(`--${name}`);
  const sessions: string[] = [];
  args.forEach((a, i) => { if (a === "--session" && args[i + 1]) sessions.push(args[i + 1]!); });
  const offsetRaw = flag("offsetMs");
  const offsetMs = offsetRaw === undefined ? 0 : Number(offsetRaw);
  if (!Number.isInteger(offsetMs)) {
    console.error("--offsetMs must be an integer (milliseconds)");
    return 2;
  }
  const config = loadConfig();
  const dir = flag("dir") ?? config.captionArchiveDir;
  if (!dir) {
    console.error("the caption archive is disabled (PITUBE_CAPTION_ARCHIVE=0) and no --dir was given");
    return 2;
  }
  if (!config.youtubeClientId || !config.youtubeClientSecret || !config.youtubeRefreshToken) {
    console.error("YOUTUBE_CLIENT_ID, YOUTUBE_CLIENT_SECRET and YOUTUBE_REFRESH_TOKEN must be set in the environment");
    return 1;
  }
  const auth = new YouTubeAuth({
    clientId: config.youtubeClientId,
    clientSecret: config.youtubeClientSecret,
    refreshToken: config.youtubeRefreshToken,
  });
  try {
    const result = await uploadCaptions({
      videoId,
      dir,
      language: flag("language") ?? "fi",
      name: flag("name") ?? "",
      isDraft: has("draft"),
      dryRun: has("dry-run"),
      replace: has("replace"),
      offsetMs,
      sessions: sessions.length > 0 ? sessions : undefined,
      auth,
    });
    console.log(JSON.stringify(result, null, 2));
    return 0;
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

async function main(argv: string[]): Promise<number> {
  const [name, ...rest] = argv;

  if (name === "auth" && rest[0] === "youtube") {
    const config = loadConfig();
    const base = `http://localhost:${config.port}`;
    const missing = [
      !config.youtubeClientId && "YOUTUBE_CLIENT_ID",
      !config.youtubeClientSecret && "YOUTUBE_CLIENT_SECRET",
    ].filter(Boolean);
    console.log("YouTube consent (one time, gives YOUTUBE_REFRESH_TOKEN)\n");
    if (missing.length > 0) console.log(`Set ${missing.join(" and ")} in pitube's environment first, then restart pitube.\n`);
    console.log(`1. In Google Cloud (APIs & Services > Credentials > your OAuth client) add this authorised redirect URI:\n   ${config.oauthRedirectUri}`);
    console.log(`2. On your own computer open a tunnel to the Pi (pitube must be running there):\n   ssh -L ${config.port}:localhost:${config.port} pi@kirkonpi.local`);
    console.log(`3. Open this URL in the browser on that computer and approve:\n   ${base}/auth/youtube`);
    console.log(`4. The token is saved to ${config.envFile} (mode 600), never printed. Restart pitube afterwards.`);
    return missing.length > 0 ? 1 : 0;
  }

  if (name === "captions-download") return captionsDownloadCommand(rest);
  if (name === "captions-upload") return captionsUploadCommand(rest);

  const ops = loadOperations();
  if (!name || name === "help" || name === "--help") {
    console.log("pitube <command>\n");
    console.log(`  ${"auth youtube".padEnd(24)} One-time YouTube consent steps`);
    console.log(`  ${"captions-download".padEnd(24)} Download a video's caption tracks to a file (read-only)`);
    console.log(`  ${"captions-upload".padEnd(24)} Upload the archived captions of a video as a caption track (dry-run, draft, replace)`);
    for (const op of ops) console.log(`  ${op.operationId.padEnd(24)} ${op.summary ?? ""}`);
    return 0;
  }
  const shortcut = shortcutArgs(argv);
  const [opId, ...opArgs] = shortcut ?? [name, ...rest];
  const op = ops.find((o) => o.operationId === opId);
  if (!op) { console.error(`unknown command: ${name} (try: pitube help)`); return 2; }

  const { url, init } = buildRequest(op, shortcut ? opArgs : rest);
  const res = await fetch(url, init);
  if (op.responses?.["200"]?.content?.["text/event-stream"] && res.body) {
    const decoder = new TextDecoder();
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) process.stdout.write(decoder.decode(chunk));
    return 0;
  }
  const text = await res.text();
  try { console.log(JSON.stringify(JSON.parse(text), null, 2)); } catch { console.log(text); }
  return res.ok ? 0 : 1;
}

/**
 * True when this module is the script that was run. Compares real paths so that a symlink
 * such as ~/.local/bin/pitube -> dist/cli.js still starts the CLI (a plain URL comparison did not).
 */
export function isMainModule(argv1: string | undefined, moduleUrl: string): boolean {
  if (!argv1) return false;
  try {
    return realpathSync(argv1) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}

if (isMainModule(process.argv[1], import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err: unknown) => { console.error(err instanceof Error ? err.message : String(err)); process.exit(1); }
  );
}
